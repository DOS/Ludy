// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end Playwright suite for Sprint Delivery Analytics tab, formula-safe CSV export,
// accessible semantic tables, AI-off parity, light/dark themes, and 360px mobile WCAG 2.2 AA (#6487).
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openApp } from '../lib/app-nav.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditAnalyticsScreen(page: Page, path: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${theme} ${path}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${theme} ${path}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('Delivery Analytics tab renders metrics, formula-safe CSV export, AI-off fallback, and passes 360px light/dark WCAG audit (#6487)', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInNewUser(page, newEmail('del-analytics'));
  const slug = await createOrg(page, 'Công ty Analytics Mẫu');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects$`));

  await page.getByTestId('new-project-button').click();
  const dialog = page.getByTestId('create-project-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Tên dự án').fill('=SUM(A1) Giao hàng');
  await dialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectUrl = new URL(page.url()).pathname;

  await test.step('add tasks to project so deterministic distribution and analytics load', async () => {
    await expect(page.getByTestId('project-empty-onboarding')).toBeVisible();
    await page.getByTestId('empty-onboarding-add-task').click();
    const addDialog = page.getByTestId('project-header-add-task-dialog');
    await addDialog.getByTestId('project-header-add-task-title').fill('Việc 1 - Giao hàng');
    await addDialog.getByTestId('project-header-add-task-submit').click();
    await expect(addDialog).toBeHidden();

    await expect(page.getByTestId('project-board')).toBeVisible();
    await page.getByTestId('quick-add-todo').click();
    const form = page.getByTestId('quick-add-form-todo');
    await expect(form).toBeVisible();
    await form.getByLabel('Tên việc').fill('Việc 2 - Kiểm thử');
    await form.getByRole('button', { name: 'Thêm', exact: true }).click();
    await expect(form).toBeHidden();
    await expect(page.getByTestId('project-task-card')).toHaveCount(2);
  });

  await test.step('switch to Analytics tab via More menu, verify cards/tables, and download formula-safe CSV', async () => {
    const moreTrigger = page.getByTestId('project-tabs-more-trigger');
    await moreTrigger.click();
    const analyticsTab = page.getByTestId('view-toggle-analytics');
    await expect(analyticsTab).toBeVisible();
    await analyticsTab.click();
    await expect(moreTrigger).toHaveAttribute('data-active-tab', 'analytics');
    const panel = page.getByTestId('project-delivery-analytics-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('analytics-kpi-grid')).toBeVisible();
    await expect(panel.getByTestId('analytics-scope-creep-card')).toBeVisible();
    await expect(panel.getByTestId('analytics-distribution-grid')).toBeVisible();

    await panel.getByTestId('analytics-toggle-tables-btn').click();
    await expect(panel.getByTestId('analytics-distribution-table')).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await panel.getByTestId('analytics-export-csv-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^ludy-delivery-analytics-.*\.csv$/);
    const filePath = await download.path();
    expect(filePath).not.toBeNull();
    if (filePath) {
      const content = readFileSync(filePath, 'utf8');
      expect(content.startsWith('\uFEFF')).toBe(true);
      expect(content).toContain("'=SUM(A1) Giao hàng");
    }

    const vyBtn = panel.getByTestId('analytics-vy-insights-btn');
    await expect(vyBtn).toBeVisible();
    await expect(vyBtn).toHaveAttribute('aria-disabled', 'true');
    await expect(vyBtn).toHaveAttribute('data-ai-blocked', 'off');
    await vyBtn.click({ force: true });
    await expect(panel.getByTestId('analytics-kpi-grid')).toBeVisible();
  });

  await test.step('360px mobile viewport passes light and dark WCAG 2.2 AA audit on Analytics tab', async () => {
    await page.setViewportSize({ width: 360, height: 780 });
    const problems: string[] = [];
    for (const theme of ['light', 'dark'] as const) {
      problems.push(...(await auditAnalyticsScreen(page, `${projectUrl}?view=analytics`, theme)));
      await expect(page.getByTestId('project-delivery-analytics-panel')).toBeVisible();
    }
    expect(problems).toEqual([]);
  });
});
