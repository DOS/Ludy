// SPDX-License-Identifier: AGPL-3.0-only
// Regression guard for #14471: Calendar (Day/Week/Month) and sibling full-bleed self-scrolling
// workspaces must not spawn a competing outer vertical scrollbar or horizontal overflow on desktop,
// and must reserve scroll-padding-bottom when the floating Vy dock overlays the pane (WCAG 2.4.11).
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const DESKTOP_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1180, height: 800 },
  { width: 1024, height: 768 },
] as const;

test('self-scrolling full-bleed workspaces keep a single vertical scrollbar without horizontal overflow (#14471)', async ({ page }) => {
  await page.route('**/api/rpc/ai/meter', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        json: {
          aiOn: true,
          state: 'ok',
          percent: 12,
          scope: 'org',
          resetAt: '2027-01-01T00:00:00.000Z',
        },
      }),
    });
  });

  await signInNewUser(page, newEmail('scroll-check'));
  const slug = await createOrg(page, 'Lich Single Scrollbar');

  const checkOverflow = async (label: string) => {
    const outer = await page.locator('[data-app-shell-scroller]').evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(
      outer.scrollHeight,
      `${label}: outer shell scroller overflow (${outer.scrollHeight} > ${outer.clientHeight})`,
    ).toBeLessThanOrEqual(outer.clientHeight + 1);

    const horizontal = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(
      horizontal.scrollWidth,
      `${label}: horizontal overflow (${horizontal.scrollWidth} > ${horizontal.clientWidth})`,
    ).toBeLessThanOrEqual(horizontal.clientWidth + 1);
  };

  for (const vp of DESKTOP_VIEWPORTS) {
    await page.setViewportSize(vp);

    // Calendar Week / Day / Month views with floating overlay Vy dock active
    await page.goto(`/${slug}/calendar`);
    await expect(page.getByTestId('calendar-week-grid')).toBeVisible();
    await expect(page.locator('[data-app-shell-scroller]')).toHaveCSS('overflow-y', 'hidden');
    await expect(page.getByTestId('vy-floating-dock')).toBeVisible();
    await expect(page.locator('[data-vy-dock-mode="overlay"]')).toBeVisible();
    await checkOverflow(`calendar week ${vp.width}x${vp.height}`);

    // Confirm Calendar Week inner grid actually scrolls vertically, reserves scroll-padding-bottom,
    // and keeps the Sunday column flush with no internal right-edge clipping sliver.
    const weekMetrics = await page.getByTestId('calendar-week-grid').evaluate((gridEl) => {
      const scrollEl = gridEl.querySelector('.overflow-y-auto') as HTMLElement | null;
      const headerRow = gridEl.querySelector('[data-testid="calendar-sticky-header"] > div') as HTMLElement | null;
      const dayCols = gridEl.querySelector('[data-testid="calendar-day-columns"]') as HTMLElement | null;
      const lastHeaderCol = headerRow?.lastElementChild?.lastElementChild as HTMLElement | null;
      if (!scrollEl) return null;
      const scrollRect = scrollEl.getBoundingClientRect();
      const lastRect = lastHeaderCol?.getBoundingClientRect() ?? null;
      return {
        scrollHeight: scrollEl.scrollHeight,
        clientHeight: scrollEl.clientHeight,
        scrollWidth: scrollEl.scrollWidth,
        clientWidth: scrollEl.clientWidth,
        scrollPaddingBottom: Number.parseFloat(getComputedStyle(scrollEl).scrollPaddingBottom || '0'),
        lastRight: lastRect?.right ?? 0,
        scrollRight: scrollRect.right,
        dayColsWidth: dayCols?.getBoundingClientRect().width ?? 0,
      };
    });
    expect(weekMetrics).not.toBeNull();
    expect(weekMetrics!.scrollHeight).toBeGreaterThan(weekMetrics!.clientHeight);
    expect(weekMetrics!.scrollWidth).toBeLessThanOrEqual(weekMetrics!.clientWidth + 1);
    expect(weekMetrics!.scrollPaddingBottom).toBeGreaterThanOrEqual(64);
    expect(weekMetrics!.dayColsWidth).toBeGreaterThan(0);
    expect(weekMetrics!.lastRight).toBeLessThanOrEqual(weekMetrics!.scrollRight + 1);

    await page.getByTestId('calendar-view-day').click();
    await expect(page.getByTestId('calendar-day-grid')).toBeVisible();
    await checkOverflow(`calendar day ${vp.width}x${vp.height}`);

    await page.getByTestId('calendar-view-month').click();
    await expect(page.getByTestId('calendar-month-grid')).toBeVisible();
    await checkOverflow(`calendar month ${vp.width}x${vp.height}`);

    // Vy and Messenger hide the Vy dock automatically
    await page.goto(`/${slug}/vy`);
    await expect(page.getByTestId('vy-workspace-page')).toBeVisible();
    await expect(page.locator('[data-app-shell-scroller]')).toHaveCSS('overflow-y', 'hidden');
    await checkOverflow(`vy ${vp.width}x${vp.height}`);

    await page.goto(`/${slug}/messenger`);
    await expect(page.getByTestId('messenger-page')).toBeVisible();
    await expect(page.locator('[data-app-shell-scroller]')).toHaveCSS('overflow-y', 'hidden');
    await checkOverflow(`messenger ${vp.width}x${vp.height}`);

    // Mail keeps the floating overlay Vy dock active with zero outer overflow
    await page.goto(`/${slug}/mail`);
    await expect(page.locator('[data-testid="mail-route-shell"], [data-testid="mail-empty-onboarding"]').first()).toBeVisible();
    await expect(page.locator('[data-app-shell-scroller]')).toHaveCSS('overflow-y', 'hidden');
    await expect(page.getByTestId('vy-floating-dock')).toBeVisible();
    await expect(page.locator('[data-vy-dock-mode="overlay"]')).toBeVisible();
    await checkOverflow(`mail ${vp.width}x${vp.height}`);
  }

  // Mobile 375x812: Calendar keeps zero horizontal overflow.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/${slug}/calendar`);
  await expect(page.getByTestId('calendar-page')).toBeVisible();
  const mobileOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(mobileOverflow.scrollWidth).toBeLessThanOrEqual(mobileOverflow.clientWidth + 1);
});
