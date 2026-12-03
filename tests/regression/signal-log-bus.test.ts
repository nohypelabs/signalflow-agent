/**
 * Historical bug class: the in-app signal log could not show engine progress
 * (only static/simulated text), duplicated history, or grew unbounded.
 *
 * Commits covered: 092 (surface generate-signal progress through the log bus),
 * 013/014/039 (generation pipeline stages are logged; bus is the UI contract),
 * 113 (log feed mirrors the live decision stream).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type BusModule = typeof import('@/lib/signal-log-bus');

afterEach(() => {
  vi.useRealTimers();
});

async function loadBus(): Promise<BusModule> {
  vi.resetModules();
  return import('@/lib/signal-log-bus');
}

describe('signal log bus (commit 092)', () => {
  it('emits typed events with an HH:MM:SS timestamp', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T09:14:32'));
    const { logRecalc, logError, logData, logSignal, logWarning, signalLogBus } = await loadBus();
    logData('📊', 'tape updated');
    logRecalc('🔄', 'engine recalculating');
    logSignal('✅', 'score updated');
    logWarning('⚠️', 'thesis below threshold');
    logError('❌', 'feed timeout');
    const history = signalLogBus.getHistory();
    expect(history.map((e) => e.type)).toEqual(['DATA', 'RECALC', 'SIGNAL', 'WARNING', 'ERROR']);
    expect(history.map((e) => e.msg)).toEqual([
      'tape updated',
      'engine recalculating',
      'score updated',
      'thesis below threshold',
      'feed timeout',
    ]);
    for (const event of history) {
      expect(event.ts).toMatch(/^\d{2}:\d{2}:\d{2}$/);
      expect(event.ts).toBe('09:14:32');
    }
  });

  it('caps history at 100 entries and trims the oldest ones', async () => {
    const { logData, signalLogBus } = await loadBus();
    for (let i = 0; i < 150; i++) logData('▪', `entry-${i}`);
    const history = signalLogBus.getHistory();
    expect(history).toHaveLength(100);
    expect(history[0].msg).toBe('entry-50');
    expect(history[99].msg).toBe('entry-149');
  });

  it('replays recent history to new subscribers and then streams live events', async () => {
    const { logData, signalLogBus } = await loadBus();
    logData('▪', 'before-subscribe');
    const seen: string[] = [];
    const unsubscribe = signalLogBus.subscribe((event) => seen.push(event.msg));
    expect(seen).toEqual(['before-subscribe']);
    logData('▪', 'after-subscribe');
    expect(seen).toEqual(['before-subscribe', 'after-subscribe']);
    unsubscribe();
    logData('▪', 'after-unsubscribe');
    expect(seen).toEqual(['before-subscribe', 'after-subscribe']);
  });

  it('isolates a throwing listener from the others', async () => {
    const { logData, signalLogBus } = await loadBus();
    const healthy: string[] = [];
    signalLogBus.subscribe(() => {
      throw new Error('listener bug');
    });
    signalLogBus.subscribe((event) => healthy.push(event.msg));
    expect(() => logData('▪', 'resilient')).not.toThrow();
    expect(healthy).toEqual(['resilient']);
    expect(signalLogBus.getHistory().at(-1)?.msg).toBe('resilient');
  });

  it('getHistory returns a copy (callers cannot mutate bus state)', async () => {
    const { logData, signalLogBus } = await loadBus();
    logData('▪', 'original');
    const snapshot = signalLogBus.getHistory();
    snapshot.push({ ts: '00:00:00', type: 'DATA', emoji: '', msg: 'injected' });
    expect(signalLogBus.getHistory()).toHaveLength(1);
  });
});
