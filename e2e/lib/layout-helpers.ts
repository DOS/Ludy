// SPDX-License-Identifier: AGPL-3.0-only
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';

// The landmark and heading rules of axe (best-practice): one <main>, all content inside a landmark, landmarks told apart,
// one h1, and no heading that skips a level.
export const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

// An app's folded "Thêm" group (lean nav F2, #4792) holds screens too (Hàng hóa, Sổ sách): unfold it so the walk sees them.
export async function unfoldMore(sidebar: Locator): Promise<void> {
  const more = sidebar.getByRole('button', { name: 'Thêm', exact: true });
  if ((await more.count()) === 0) return;
  try {
    if (!(await more.isVisible({ timeout: 1000 }))) return;
    if ((await more.getAttribute('aria-expanded', { timeout: 2000 })) === 'false') {
      await more.click();
    }
  } catch {
    return;
  }
}

// Waits until Model B1 default rail preset seeding finishes for the active org so crawlers never
// snapshot links before the rail settles (#13691).
export async function waitForAppRailB1Preset(page: Page): Promise<void> {
  const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
  await expect(appRail.getByTestId('rail-app-link-ai')).toBeVisible();
  const slug = new URL(page.url()).pathname.split('/').filter(Boolean)[0] ?? '';
  if (!slug) return;
  const presetKey = `ludy-app-rail-b1-preset:${encodeURIComponent(slug)}`;
  await expect
    .poll(() => page.evaluate((key) => window.localStorage.getItem(key), presetKey), {
      timeout: 10_000,
    })
    .toBe('1');
}

// Collects every installed app entry path across BOTH the left AppRail AND the Apps & AI Hub
// (/$slug/apps) so crawlers cover unpinned Business Domain Suites (CRM, Marketing, HRM, eSign,
// Analytics) as well as daily Collaboration apps (#13691).
export async function collectAllAppEntryPaths(page: Page): Promise<string[]> {
  const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
  await waitForAppRailB1Preset(page);

  const entryPaths = new Set<string>();
  const railHrefs = await appRail
    .getByRole('link')
    .evaluateAll((anchors) =>
      anchors
        .filter((a) => (a as HTMLAnchorElement).origin === location.origin)
        .map((a) => (a as HTMLAnchorElement).pathname),
    );
  expect(railHrefs.length).toBeGreaterThan(1);
  for (const href of railHrefs) entryPaths.add(href);

  const slug = new URL(page.url()).pathname.split('/').filter(Boolean)[0] ?? '';
  const originUrl = new URL(page.url()).origin;
  const appsHubPath = `/${encodeURIComponent(slug)}/apps`;
  await page.goto(`${originUrl}${appsHubPath}`);
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('apps-hub-search')).toBeVisible();

  const hubLinks = await page
    .locator('[data-testid^="apps-hub-open-"]')
    .evaluateAll((anchors) =>
      anchors
        .map((a) => ({
          testId: a.getAttribute('data-testid') ?? '',
          href: a instanceof HTMLAnchorElement && a.origin === location.origin ? a.pathname : '',
        }))
        .filter((entry) => entry.href.length > 0),
    );
  expect(hubLinks.length).toBeGreaterThan(0);
  const visitedSuiteTestIds = new Set(hubLinks.map((entry) => entry.testId));
  // Assert all default-enabled Business Domain Suites are discovered from Apps & AI Hub;
  // optional suites like Analytics are still crawled automatically whenever enabled in the org.
  for (const suiteTestId of [
    'apps-hub-open-crm',
    'apps-hub-open-marketing',
    'apps-hub-open-hr',
    'apps-hub-open-sign',
  ]) {
    expect(visitedSuiteTestIds.has(suiteTestId), `Apps Hub should expose ${suiteTestId}`).toBe(true);
  }
  for (const entry of hubLinks) entryPaths.add(entry.href);

  return [...entryPaths];
}

// The paths of every app's menu, gathered at desktop width where the sidebar shows: the app's own screens only, since
// the sidebar also links out (the support address).
export async function appScreens(page: Page): Promise<string[]> {
  const topBar = page.getByRole('banner');
  const sidebar = page.getByRole('complementary');
  const originUrl = new URL(page.url()).origin;
  const entryPaths = await collectAllAppEntryPaths(page);
  const links = new Set<string>();
  for (const entryPath of entryPaths) {
    await page.goto(`${originUrl}${entryPath}`);
    await page.waitForLoadState('networkidle');
    const urlPath = new URL(page.url()).pathname;
    if (
      urlPath.endsWith('/overview') ||
      urlPath.endsWith('/messenger') ||
      urlPath.endsWith('/vy') ||
      urlPath.endsWith('/notifications') ||
      urlPath.endsWith('/mail') ||
      urlPath.endsWith('/calendar') ||
      urlPath.endsWith('/meetings') ||
      urlPath.endsWith('/notes') ||
      urlPath.endsWith('/analytics')
    ) {
      links.add(urlPath);
      continue;
    }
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
  const problems: string[] = [];
  for (const theme of ['light', 'dark'] as const) {
    // The theme the app reads at load (lib/theme.ts), from this browser only.
    await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
    for (const path of paths) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
      const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, view: document.documentElement.clientWidth }));
      if (widths.page > widths.view) problems.push(`${theme} ${path}: scrolls sideways (${widths.page}px in ${widths.view}px)`);
      const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      for (const v of scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')) {
        problems.push(`${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
      }
      // Landmarks and heading order (DESIGN.md §7, #1593): axe files these under best-practice, not WCAG, so they are
      // asked for by id, and any violation counts whatever its impact.
      const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
      for (const v of structure.violations) problems.push(`${theme} ${path}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
    }
  }
  return problems;
}
