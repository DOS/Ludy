// SPDX-License-Identifier: AGPL-3.0-only
// Regression guard for #14471: Calendar (Day/Week/Month) and sibling full-bleed self-scrolling
// workspaces must not spawn a competing outer vertical scrollbar or horizontal overflow on desktop.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signUp } from '../lib/session.ts';

const DESKTOP_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1180, height: 800 },
  { width: 1024, height: 768 },
] as const;

test('self-scrolling full-bleed workspaces keep a single vertical scrollbar without horizontal overflow (#14471)', async ({ page }) => {
  await signUp(page, newEmail('scroll-check'));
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

    // Calendar Week / Day / Month views
    await page.goto(`/${slug}/calendar`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('calendar-page')).toBeVisible();
    await expect(page.locator('[data-app-shell-scroller]')).toHaveCSS('overflow-y', 'hidden');
    await checkOverflow(`calendar week ${vp.width}x${vp.height}`);

    await page.getByTestId('calendar-view-day').click();
    await expect(page.getByTestId('calendar-day-grid')).toBeVisible();
    await checkOverflow(`calendar day ${vp.width}x${vp.height}`);

    await page.getByTestId('calendar-view-month').click();
    await expect(page.getByTestId('calendar-month-grid')).toBeVisible();
    await checkOverflow(`calendar month ${vp.width}x${vp.height}`);

    // Self-scrolling full-bleed sibling routes
    for (const route of ['vy', 'messenger', 'mail'] as const) {
      await page.goto(`/${slug}/${route}`);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('[data-app-shell-scroller]')).toHaveCSS('overflow-y', 'hidden');
      await checkOverflow(`${route} ${vp.width}x${vp.height}`);
    }
  }

  // Mobile 375x812: Calendar keeps zero horizontal overflow.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/${slug}/calendar`);
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('calendar-page')).toBeVisible();
  const mobileOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(mobileOverflow.scrollWidth).toBeLessThanOrEqual(mobileOverflow.clientWidth + 1);
});
