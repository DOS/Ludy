// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 17B (#8348, Epic #8338):
//   - Optional Monthly Retainer budget setup & decimal.js burn card
//   - Billable & non-billable time logging, monthly retainer rollover table
//   - @Vy Budget & Scope-Creep Risk Brief modal (3-bullet summary, scope-creep signals, editable suggestion, Copy status)
//   - 1-click unbilled time -> Finance draft sales invoice handoff (human review, zero auto-posting)
//   - Desktop & 360px mobile light/dark WCAG 2.2 AA & horizontal overflow audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark', label: string): Promise<string[]> {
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
    problems.push(`${label} ${theme} ${path}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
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

test('Wave 17B end-to-end: retainer budget, billable burn, rollover card, @Vy risk brief, Finance handoff, and 360px WCAG audit (#8348)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w17b'));
  const slug = await createOrg(page, 'Retainer Wave17B Co');

  // 1) Navigate to Projects and create a new project
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Retainer 17B');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const timeUrl = `${projectPath}?view=time`;

  // 2) Open Time tab and configure Monthly Retainer budget (10,000,000 VND / 10h)
  await page.goto(timeUrl);
  await expect(page.getByTestId('project-time-tab')).toBeVisible();
  await page.getByTestId('project-budget-configure-btn').click();
  const budgetEditor = page.getByTestId('project-budget-editor');
  await expect(budgetEditor).toBeVisible();
  await budgetEditor.getByLabel('Hình thức tính phí').selectOption('retainer');
  await budgetEditor.getByTestId('project-budget-amount-input').fill('10000000');
  await budgetEditor.getByTestId('project-budget-hours-input').fill('10');
  await budgetEditor.getByTestId('project-budget-save-btn').click();

  await expect(page.getByTestId('project-budget-card')).toBeVisible();
  await expect(page.getByTestId('project-budget-billing-mode')).toContainText('Định kỳ tháng');
  await expect(page.getByTestId('project-retainer-rollover-card')).toBeVisible();

  // 3) Log 9h billable (90% burn -> warning_80) and 6h non-billable (40% non-billable -> scope-creep signal)
  await page.getByTestId('project-time-log-toggle').click();
  const timeForm = page.getByTestId('project-time-entry-form');
  await expect(timeForm).toBeVisible();
  await timeForm.getByLabel('Thời lượng (phút, 1 đến 14.400)').fill('540');
  const billableCheckbox = timeForm.getByRole('checkbox', { name: 'Giờ tính phí cho khách hàng' });
  await billableCheckbox.check();
  await expect(billableCheckbox).toBeChecked();
  await timeForm.getByLabel('Đơn giá giờ (VND/giờ)').fill('1000000');
  await expect(timeForm.getByTestId('project-time-preview-amount')).toContainText('9.000.000');
  await timeForm.getByRole('button', { name: 'Lưu lượt giờ' }).click();
  await expect(timeForm).toBeHidden();

  await expect(page.getByTestId('project-budget-burn-pct')).toContainText('90');
  await expect(page.getByTestId('project-budget-status-badge')).toContainText('80%');

  await page.getByTestId('project-time-log-toggle').click();
  const nonBillableForm = page.getByTestId('project-time-entry-form');
  await expect(nonBillableForm).toBeVisible();
  await nonBillableForm.getByLabel('Thời lượng (phút, 1 đến 14.400)').fill('360');
  await expect(nonBillableForm.getByRole('checkbox', { name: 'Giờ tính phí cho khách hàng' })).not.toBeChecked();
  await nonBillableForm.getByRole('button', { name: 'Lưu lượt giờ' }).click();
  await expect(nonBillableForm).toBeHidden();

  // 4) Open @Vy Budget & Scope-Creep Risk Brief modal, verify metrics, 3 bullets, scope-creep alert, and copy action
  await page.getByTestId('project-budget-vy-brief-btn').click();
  const briefDialog = page.getByTestId('project-budget-health-brief-dialog');
  await expect(briefDialog).toBeVisible();
  await expect(briefDialog.getByTestId('vy-budget-risk-badge')).toBeVisible();
  await expect(briefDialog.getByTestId('vy-budget-source-badge')).toBeVisible();
  await expect(briefDialog.getByTestId('vy-budget-scope-creep-alert')).toBeVisible();
  await expect(briefDialog.getByTestId('vy-budget-summary-bullets').locator('li')).toHaveCount(3);
  await expect(briefDialog.getByTestId('vy-budget-suggestion-textarea')).toBeVisible();

  await briefDialog.getByTestId('vy-budget-copy-btn').click();
  await expect(briefDialog.getByTestId('vy-budget-copy-status')).not.toHaveText('');
  await briefDialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(briefDialog).toBeHidden();

  // 5) Submit & approve logged week time, then create a Finance draft invoice via the Wave 33D dialog
  const timesheetCard = page.getByTestId('project-weekly-timesheet-card');
  await expect(timesheetCard).toBeVisible();
  await timesheetCard.getByTestId('timesheet-batch-submit-btn').click();
  const batchApproveBtn = timesheetCard.getByTestId('timesheet-batch-approve-btn');
  await expect(batchApproveBtn).toBeVisible();
  await batchApproveBtn.click();
  await expect(timesheetCard.getByTestId('timesheet-open-finance-draft-btn')).toBeVisible();

  await page.getByTestId('project-time-create-invoice-draft').click();
  const financeDialog = page.getByTestId('project-time-finance-invoice-dialog');
  await expect(financeDialog).toBeVisible();
  await expect(financeDialog.getByTestId('finance-preview-subtotal')).toContainText('9.000.000');
  await financeDialog.getByTestId('finance-draft-submit-btn').click();
  await expect(financeDialog.getByTestId('finance-dialog-receipt')).toBeVisible();
  await financeDialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(financeDialog).toBeHidden();

  // 6) Return to ?view=time and run Desktop + 360px mobile light/dark WCAG 2.2 AA & overflow audits
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, timeUrl, 'light', 'desktop')));
  problems.push(...(await auditScreen(page, timeUrl, 'dark', 'desktop')));

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, timeUrl, 'light', 'mobile-360')));
  problems.push(...(await auditScreen(page, timeUrl, 'dark', 'mobile-360')));

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
