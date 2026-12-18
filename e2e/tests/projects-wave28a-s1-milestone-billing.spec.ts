// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 28A Slice 1 (#9732, Refs #9731):
//   - Optional billable amount, currency, and due date in Milestone create dialog (zero clutter when blank)
//   - Standalone manual billing status updates (invoiced -> partially_collected) with invoice reference
//   - Manager-only Milestone Cash-Loop summary inside ProjectBudgetCard per currency
//   - Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA audit with zero console/page errors.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1680, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId('project-milestone-cash-loop')).toBeVisible({ timeout: 15_000 });

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label} ${theme} ${path}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label} ${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(
      `${label} ${theme} ${path}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

test('Wave 28A Slice 1 E2E: billable milestone creation, standalone collection update, Cash-Loop card & 360px WCAG audit (#9732)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w28a-s1'));
  const slug = await createOrg(page, 'CashLoop Agency W28A');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Thu Tiền Cột Mốc W28A');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const timeUrl = `${projectPath}?view=time`;

  // 1) Open Milestones dialog via More menu and create a billable milestone (25,000,000 VND) + a plain non-billable milestone
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('project-milestones-button')).toBeVisible();
  await page.getByTestId('project-milestones-button').click();
  const msDialog = page.getByTestId('project-milestones-dialog');
  await waitOpacitySettled(msDialog);

  await msDialog.getByTestId('project-milestone-name-input').fill('Giai đoạn 1: Thiết kế');
  await msDialog.getByTestId('project-milestone-billable-input').fill('25000000');
  await msDialog.getByTestId('project-milestone-create-submit').click();

  const billableRow = msDialog.locator('li', { hasText: 'Giai đoạn 1: Thiết kế' });
  await expect(billableRow).toBeVisible({ timeout: 15_000 });
  await expect(billableRow).toContainText('25.000.000 VND');
  await expect(billableRow).toContainText('Chưa nghiệm thu');

  await msDialog.getByTestId('project-milestone-name-input').fill('Kiểm thử nội bộ');
  await msDialog.getByTestId('project-milestone-create-submit').click();
  const plainRow = msDialog.locator('li', { hasText: 'Kiểm thử nội bộ' });
  await expect(plainRow).toBeVisible({ timeout: 15_000 });
  await expect(plainRow).not.toContainText('Cập nhật thu tiền');

  // 2) Update billing status on billable milestone to partially_collected (billed 25M, collected 10M, ref HD-2026-001)
  await billableRow.getByRole('button', { name: 'Cập nhật thu tiền' }).click();
  const billingDialog = page.getByTestId('milestone-billing-dialog');
  await waitOpacitySettled(billingDialog);
  await billingDialog.getByTestId('milestone-billing-status-select').selectOption('partially_collected');
  await billingDialog.getByTestId('milestone-billing-invoice-ref-input').fill('HD-2026-001');
  await billingDialog.getByTestId('milestone-billing-billed-input').fill('25000000');
  await billingDialog.getByTestId('milestone-billing-collected-input').fill('10000000');
  await billingDialog.getByTestId('milestone-billing-save-btn').click();
  await expect(billingDialog).toBeHidden({ timeout: 15_000 });

  await expect(billableRow).toContainText('Đã thu một phần', { timeout: 15_000 });
  await expect(billableRow).toContainText('HD-2026-001');

  // Close Milestones dialog
  await msDialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(msDialog).toBeHidden();

  // 3) Navigate to Time & Budget tab and verify standalone Milestone Cash-Loop summary (no project budget needed)
  await page.goto(timeUrl);
  await expect(page.getByTestId('project-time-tab')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('project-milestone-cash-loop')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('project-cash-loop-planned-VND')).toContainText('25.000.000 VND');
  await expect(page.getByTestId('project-cash-loop-billed-VND')).toContainText('25.000.000 VND');
  await expect(page.getByTestId('project-cash-loop-collected-VND')).toContainText('10.000.000 VND');
  await expect(page.getByTestId('project-cash-loop-gap-VND')).toContainText('15.000.000 VND');

  // 4) Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA audit
  const issues: string[] = [];
  issues.push(...(await auditScreen(page, timeUrl, 'light', 'desktop-time')));
  issues.push(...(await auditScreen(page, timeUrl, 'dark', 'desktop-time')));

  await page.setViewportSize({ width: 360, height: 800 });
  issues.push(...(await auditScreen(page, timeUrl, 'light', 'mobile-time')));
  issues.push(...(await auditScreen(page, timeUrl, 'dark', 'mobile-time')));

  expect(issues).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
