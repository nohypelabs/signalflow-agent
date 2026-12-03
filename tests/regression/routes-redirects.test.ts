/**
 * Historical bug class: bare domain showed the dashboard footer/content before the
 * welcome experience (and the /welcome onboarding flow could be bypassed), and the
 * typo route `welcomw` 404'd.
 *
 * Commits covered: 037 (welcome dashboard routing), 061 (prevent footer flash on
 * bare domain + smooth /welcome motion).
 */
import { describe, expect, it, vi } from 'vitest';

const { redirectMock } = vi.hoisted(() => ({ redirectMock: vi.fn() }));

vi.mock('next/navigation', () => ({ redirect: redirectMock }));

import RootPage from '@/app/page';
import DashboardIndexPage from '@/app/(dashboard)/page';

describe('routing: bare domain always enters the welcome experience (commits 037/061)', () => {
  it('root page redirects to /welcome instead of rendering the dashboard shell', () => {
    redirectMock.mockClear();
    RootPage();
    expect(redirectMock).toHaveBeenCalledTimes(1);
    expect(redirectMock).toHaveBeenCalledWith('/welcome');
  });

  it('dashboard route-group index redirects to /dashboard', () => {
    redirectMock.mockClear();
    DashboardIndexPage();
    expect(redirectMock).toHaveBeenCalledTimes(1);
    expect(redirectMock).toHaveBeenCalledWith('/dashboard');
  });
});
