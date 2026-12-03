/**
 * Historical bug class: AI enrichment crashed or returned "no usable content"
 * when providers answered with SSE chunks / reasoning-only responses, hung forever
 * on slow providers, leaked the provider URL through user config, or surfaced raw
 * provider errors to the client.
 *
 * Commits covered: 013 (AI connection: provider fallbacks, graceful errors),
 * 014 (MiMo reasoning model — SSE/`reasoning_content` parsing, 60s timeout,
 * error-code mapping), 077 (analyze path uses the fused engine; prompt wiring),
 * 079 (Dora prompt: never mention Hyperliquid + provider allowlist).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chat,
  chatPlain,
  type ChatMessage,
} from '@/lib/deepseek';
import { mapAIError } from '@/lib/ai/providerErrors';
import { getAllowedProvider, PROVIDER_MAP } from '@/lib/ai-providers';
import { buildSystemPrompt } from '@/lib/ai/signal-chat';
import { jsonResponse } from './helpers';

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'analyze BTC' }];

const savedEnv: Record<string, string | undefined> = {};

function restoreEnv(key: string): void {
  const value = savedEnv[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  savedEnv.MIMO_API_KEY = process.env.MIMO_API_KEY;
  savedEnv.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
  delete process.env.MIMO_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
});

afterEach(() => {
  restoreEnv('MIMO_API_KEY');
  restoreEnv('DEEPSEEK_API_KEY');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function successfulChat(content = '{"action":"LONG"}'): Response {
  return jsonResponse({
    id: 'x',
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

describe('chat(): provider/key resolution and payload shape (commits 013/014/079)', () => {
  it('fails with an actionable message when no key is configured', async () => {
    await expect(chat(MESSAGES)).rejects.toThrow(/No AI API key/);
    expect(mapAIError(new Error('No AI API key configured')).code).toBe('not_configured');
  });

  it('prefers the MiMo server key, disables thinking, and does not request json_object', async () => {
    process.env.MIMO_API_KEY = 'mimo-test-key';
    const fetchMock = vi.fn(async () => successfulChat());
    vi.stubGlobal('fetch', fetchMock);
    await expect(chat(MESSAGES)).resolves.toContain('LONG');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('xiaomimimo.com');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.enable_thinking).toBe(false);
    expect(body.stream).toBe(false);
    expect(body.response_format).toBeUndefined();
    expect(String((init.headers as Record<string, string>).Authorization)).toBe('Bearer mimo-test-key');
  });

  it('uses DeepSeek json_object mode for the DeepSeek fallback provider', async () => {
    process.env.DEEPSEEK_API_KEY = 'ds-test-key';
    const fetchMock = vi.fn(async () => successfulChat());
    vi.stubGlobal('fetch', fetchMock);
    await chat(MESSAGES);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('api.deepseek.com');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.model).toBe('deepseek-chat');
  });

  it('honours a user-selected allowlisted provider and never trusts a raw URL', async () => {
    const fetchMock = vi.fn(async () => successfulChat());
    vi.stubGlobal('fetch', fetchMock);
    await chat(MESSAGES, { provider: { id: 'openai', apiKey: 'sk-user' } });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');

    // Unknown provider id is ignored (allowlist failure) — falls back to env
    // provider instead of fetching an attacker-supplied base URL.
    process.env.DEEPSEEK_API_KEY = 'ds-fallback';
    await chat(MESSAGES, { provider: { id: 'evil' as never, apiKey: 'injected' } });
    const [url2, init2] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url2).toContain('api.deepseek.com');
    expect(JSON.parse(String(init2.body)).model).toBe('deepseek-chat');
  });

  it('maps AI error messages to stable, user-safe codes', () => {
    expect(mapAIError(new Error('AI 401: bad key'))).toMatchObject({ code: 'invalid_key', retryable: false });
    expect(mapAIError(new Error('AI 402: no balance'))).toMatchObject({ code: 'insufficient_balance', retryable: false });
    expect(mapAIError(new Error('AI 429: slow down'))).toMatchObject({ code: 'rate_limited', retryable: true });
    expect(mapAIError(new Error('AI 503: down'))).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(mapAIError(new Error('AI network error: fetch failed'))).toMatchObject({ code: 'failed_to_reach', retryable: true });
    expect(mapAIError(new Error('weird internal thing'))).toMatchObject({ code: 'unknown', retryable: true });
    expect(mapAIError('plain string error').code).toBe('unknown');
  });

  it('limits user-facing messages to a short excerpt (no full secret leak)', () => {
    const long = new Error(`AI 401: ${'sk-secret-'.repeat(50)}`);
    const mapped = mapAIError(long);
    expect(mapped.message.length).toBeLessThan(200);
  });
});

describe('chat(): response body parsing (commit 014)', () => {
  it('parses a regular JSON completion', async () => {
    process.env.DEEPSEEK_API_KEY = 'k';
    vi.stubGlobal('fetch', vi.fn(async () => successfulChat('{"ok":true}')));
    await expect(chat(MESSAGES)).resolves.toBe('{"ok":true}');
  });

  it('parses SSE `data:` chunks when the provider streams anyway', async () => {
    process.env.DEEPSEEK_API_KEY = 'k';
    const sse = [
      'data: {"choices":[{"delta":{"content":"{\\"a\\":"}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"1}"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })),
    );
    await expect(chat(MESSAGES)).resolves.toBe('{"a":1}');
  });

  it('falls back to reasoning_content when content is empty (MiMo reasoning model)', async () => {
    process.env.MIMO_API_KEY = 'k';
    const reasoning = 'I weighed the factors and I think the setup leans long because momentum is aligned. '.repeat(2);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          choices: [{ message: { role: 'assistant', content: '', reasoning_content: reasoning }, finish_reason: 'length' }],
        }),
      ),
    );
    const out = await chat(MESSAGES);
    expect(out).toContain('leans long');
  });

  it('rejects empty provider responses with a diagnosable error', async () => {
    process.env.DEEPSEEK_API_KEY = 'k';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })));
    await expect(chat(MESSAGES)).rejects.toThrow(/empty response/);
  });

  it('turns non-2xx provider responses into "AI <status>" errors', async () => {
    process.env.DEEPSEEK_API_KEY = 'k';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad key', { status: 401 })),
    );
    await expect(chat(MESSAGES)).rejects.toThrow('AI 401: bad key');
  });

  it('aborts a hung provider after 60s', async () => {
    process.env.DEEPSEEK_API_KEY = 'k';
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('This operation was aborted', 'AbortError'));
            });
          }),
      ),
    );
    const pending = chat(MESSAGES);
    const assertion = expect(pending).rejects.toThrow(/timed out after 60s/);
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });

  it('chatPlain never sends response_format (freeform chat)', async () => {
    process.env.DEEPSEEK_API_KEY = 'k';
    const fetchMock = vi.fn(async () => successfulChat('hello'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(chatPlain(MESSAGES)).resolves.toBe('hello');
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.response_format).toBeUndefined();
  });
});

describe('provider registry allowlist (commit 079 security)', () => {
  it('exposes only known providers with https base URLs', () => {
    for (const [id, provider] of Object.entries(PROVIDER_MAP)) {
      expect(provider.id).toBe(id);
      expect(provider.baseUrl.startsWith('https://')).toBe(true);
    }
    expect(getAllowedProvider('openai')?.baseUrl).toBe('https://api.openai.com/v1');
    expect(getAllowedProvider('google')?.baseUrl).toContain('generativelanguage.googleapis.com');
    expect(getAllowedProvider('not-a-provider')).toBeUndefined();
    expect(getAllowedProvider('')).toBeUndefined();
  });
});

describe('signal chat system prompt: no Hyperliquid exposure (commit 079)', () => {
  function sampleSignal() {
    return {
      id: 's1',
      pair: 'BTC/USDC',
      action: 'LONG' as const,
      actionV2: 'LONG',
      confidence: 72,
      price: 68000,
      change24h: 1.25,
      reasoning: 'trend continuation',
      regime: 'TRENDING_UP',
      factors: [{ name: 'TREND', score: 78, weight: 0.35, detail: 'EMA stack', bullish: true }],
      confluence: 72,
      dimensions: { etfFlow: 60, sentiment: 55, macro: 50, momentum: 70, treasury: 52 },
      dimensionDetails: { momentum: { score: 70, detail: 'RSI 58' } },
      quality: { rawConfidence: 74, calibratedConfidence: 72, confidenceAdjustment: -2, minConfidence: 62, status: 'actionable', blockedReasons: [], lesson: { note: 'ok' } },
      setup: { type: 'trend_continuation', direction: 'long', label: 'Trend continuation', thesis: 'join trend', invalidation: 'trend break', evidence: [], confidenceBias: 7 },
    } as unknown as Parameters<typeof buildSystemPrompt>[0]['signal'];
  }

  it('injects live signal context and replaces the placeholder', () => {
    const prompt = buildSystemPrompt({
      signal: sampleSignal(),
      liveDims: {
        etfFlow: { score: 60, detail: 'ETF inflow' },
        sentiment: { score: 55, detail: 'news mixed' },
        macro: { score: 50, detail: 'no events' },
        momentum: { score: 70, detail: 'RSI 58' },
        treasury: { score: 52, detail: 'steady' },
      },
    });
    expect(prompt).not.toContain('{{CONTEXT}}');
    expect(prompt).toContain('BTC/USDC');
    expect(prompt).toContain('72%');
    expect(prompt).toContain('TREND');
  });

  it('explicitly forbids mentioning Hyperliquid and exposes no provider URL', () => {
    const prompt = buildSystemPrompt({ signal: sampleSignal(), liveDims: null });
    expect(prompt).toContain('NEVER mention Hyperliquid');
    expect(prompt).not.toContain('https://api.hyperliquid.xyz');
    expect(prompt).toContain('SoDEX');
  });

  it('handles a missing signal without leaking stale context', () => {
    const prompt = buildSystemPrompt({ signal: null, liveDims: null });
    expect(prompt).not.toContain('{{CONTEXT}}');
    expect(prompt).toContain('No active signal selected');
  });
});
