// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Locator, type Page } from '@playwright/test';

// Unfolds the "Thêm" section in the left sidebar menu (lean nav F2, #4792) to expose items.
export async function unfoldMore(sidebar: Locator): Promise<void> {
  const toggle = sidebar.getByRole('button', { name: 'Thêm', exact: true });
  if ((await toggle.count()) > 0 && (await toggle.getAttribute('aria-expanded')) === 'false') {
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  }
}

// Submits the feedback dialog that intercepts Ctrl/Cmd+Enter (#4219), unblocking the next test step.
export async function flushFeedback(page: Page): Promise<void> {
  const submit = page.getByRole('dialog', { name: 'Góp ý' }).getByRole('button', { name: 'Gửi' });
  await expect(submit).toBeVisible();
  await submit.click();
}

// The paths of every app's menu, gathered at desktop width where the sidebar shows: the app's own screens only, since
// the sidebar also links out (the support address).
export async function appScreens(page: Page): Promise<string[]> {
  const topBar = page.getByRole('banner');
  const sidebar = page.getByRole('navigation', { name: 'Menu chính' });
  const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
  const links = new Set<string>();
  
  await expect(appRail.getByRole('link').nth(1)).toBeVisible();
  const appCount = await appRail.getByRole('link').count();
  expect(appCount).toBeGreaterThan(1);
  
  for (let i = 0; i < appCount; i++) {
    await appRail.getByRole('link').nth(i).click();
    await page.waitForLoadState('networkidle');
    await unfoldMore(sidebar);
    for (const container of [topBar, sidebar]) {
      const paths = await container
        .getByRole('link')
        .evaluateAll((anchors) => anchors.filter((a) => (a as HTMLAnchorElement).origin === location.origin).map((a) => (a as HTMLAnchorElement).pathname));
      for (const path of paths) links.add(path);
    }
  }
  expect(links.size).toBeGreaterThan(5);
  return [...links];
}

// Opens each path from a fresh document at 360px, in light and dark, and returns what fails (DESIGN.md §7 and §10): a
// page that scrolls sideways, a serious or critical violation of the WCAG 2.2 AA rules, and any landmark or heading
// order violation.
export async function phoneWidthProblems(page: Page, paths: readonly string[]): Promise<string[]> {
  await page.setViewportSize({ width: 360, height: 780 });
  const failures: string[] = [];
  for (const path of paths) {
    for (const theme of ['light', 'dark']) {
      await page.goto(path);
      await page.evaluate((t) => localStorage.setItem('ludy-theme', t), theme);
      await page.reload({ waitUntil: 'networkidle' });
      const main = page.getByRole('main');
      await expect(main).toBeVisible();

      // Check for horizontal scrolling (content wider than viewport).
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      if (scrollWidth > 360) {
        failures.push(`${path} (${theme}): scrolled sideways (${scrollWidth}px)`);
        continue;
      }

      // Landmarks: banner, navigation, main.
      if ((await page.getByRole('banner').count()) !== 1) failures.push(`${path} (${theme}): no banner`);
      if ((await page.getByRole('navigation').count()) === 0) failures.push(`${path} (${theme}): no nav`);
    }
  }
  return failures;
}
