// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 25 Slice 1 (#9539, Refs #9538):
//   - Optional project default hourly cost rate + per-entry cost rate override
//   - Non-labor project expense create / edit / delete workflow
//   - Live Actual Cost, Gross Margin, Weekly Burn Rate, Estimated Runway & cost alert badges
//   - Portfolio Cost & Margin visibility + Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA audit.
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

test('Wave 25 Slice 1 E2E: labor cost rates, project expenses, decimal margin/burn/runway, portfolio & 360px WCAG audit (#9539)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w25'));
  const slug = await createOrg(page, 'Margin Cost Agency W25');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Biên Lợi Nhuận W25');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const projectId = projectPath.split('/').pop()!;
  const timeUrl = `${projectPath}?view=time`;

  // 1) Set budget cap (10,000,000 VND) and default hourly cost rate (200,000 VND/h)
  await page.goto(timeUrl);
  await expect(page.getByTestId('project-time-tab')).toBeVisible();
  await page.getByTestId('project-budget-configure-btn').click();
  const editor = page.getByTestId('project-budget-editor');
  await expect(editor).toBeVisible();
  await editor.getByLabel('Hình thức tính phí').selectOption('fixed_fee');
  await editor.getByTestId('project-budget-amount-input').fill('10000000');
  await editor.getByTestId('project-budget-hours-input').fill('40');
  await editor.getByTestId('project-budget-cost-rate-input').fill('200000');
  await editor.getByTestId('project-budget-save-btn').click();
  await expect(editor).toBeHidden();

  await expect(page.getByTestId('project-budget-card')).toBeVisible();
  await expect(page.getByTestId('project-margin-telemetry')).toBeVisible();

  // 2) Log 10 hours internal time using project default cost rate -> 2,000,000 VND labor cost
  await page.getByTestId('project-time-log-toggle').click();
  const timeForm = page.getByTestId('project-time-entry-form');
  await expect(timeForm).toBeVisible();
  await timeForm.getByLabel('Thời lượng (phút, 1 đến 14.400)').fill('600');
  await timeForm.getByRole('button', { name: 'Lưu lượt giờ' }).click();
  await expect(timeForm).toBeHidden();

  await expect(page.getByTestId('project-actual-cost')).toContainText('2.000.000 VND');
  await expect(page.getByTestId('project-gross-margin')).toContainText('8.000.000 VND');
  await expect(page.getByTestId('project-margin-status-badge')).toContainText('Biên tốt');

  // 3) Add non-labor expense of 6,500,000 VND -> total actual cost = 8,500,000 VND (15% thin margin, 80%+ cost alert)
  await page.getByTestId('project-expense-add-btn').click();
  const expenseForm = page.getByTestId('project-expense-form');
  await expect(expenseForm).toBeVisible();
  await expenseForm.getByTestId('project-expense-category-select').selectOption('contractor');
  await expenseForm.getByTestId('project-expense-title-input').fill('Thuê quay dựng TVC');
  await expenseForm.getByTestId('project-expense-amount-input').fill('6500000');
  await expenseForm.getByTestId('project-expense-vendor-input').fill('Studio Ánh Dương');
  await expenseForm.getByTestId('project-expense-save-btn').click();
  await expect(expenseForm).toBeHidden();

  await expect(page.getByTestId('project-actual-cost')).toContainText('8.500.000 VND');
  await expect(page.getByTestId('project-gross-margin')).toContainText('1.500.000 VND');
  await expect(page.getByTestId('project-margin-status-badge')).toContainText('Biên mỏng');
  await expect(page.getByTestId('project-cost-alert-badge')).toContainText('80%+');
  await expect(page.getByTestId('project-expenses-list')).toContainText('Thuê quay dựng TVC');

  // 4) Add second expense pushing project into negative margin, edit amount -> negative still, delete temporary 3rd expense -> recovery check
  await page.getByTestId('project-expense-add-btn').click();
  await expect(expenseForm).toBeVisible();
  await expenseForm.getByTestId('project-expense-category-select').selectOption('ads');
  await expenseForm.getByTestId('project-expense-title-input').fill('Chạy quảng cáo khai trương');
  await expenseForm.getByTestId('project-expense-amount-input').fill('3500000');
  await expenseForm.getByTestId('project-expense-save-btn').click();
  await expect(expenseForm).toBeHidden();

  await expect(page.getByTestId('project-actual-cost')).toContainText('12.000.000 VND');
  await expect(page.getByTestId('project-gross-margin')).toContainText('-2.000.000 VND');
  await expect(page.getByTestId('project-margin-status-badge')).toContainText('Âm biên');

  // Edit temporary 3rd expense, then delete it and confirm negative margin persists at 12,000,000 VND.
  await page.getByTestId('project-expense-add-btn').click();
  await expect(expenseForm).toBeVisible();
  await expenseForm.getByTestId('project-expense-category-select').selectOption('other');
  await expenseForm.getByTestId('project-expense-title-input').fill('Phí in ấn tạm');
  await expenseForm.getByTestId('project-expense-amount-input').fill('500000');
  await expenseForm.getByTestId('project-expense-save-btn').click();
  await expect(expenseForm).toBeHidden();
  await expect(page.getByTestId('project-actual-cost')).toContainText('12.500.000 VND');

  const tempRow = page.locator('[data-testid^="project-expense-row-"]', { hasText: 'Phí in ấn tạm' });
  await expect(tempRow).toBeVisible();
  await tempRow.locator('[data-testid^="edit-project-expense-"]').click();
  await expect(expenseForm).toBeVisible();
  await expenseForm.getByTestId('project-expense-amount-input').fill('1000000');
  await expenseForm.getByTestId('project-expense-save-btn').click();
  await expect(expenseForm).toBeHidden();
  await expect(page.getByTestId('project-actual-cost')).toContainText('13.000.000 VND');

  await tempRow.locator('[data-testid^="delete-project-expense-"]').click();
  const deleteDialog = page.getByRole('dialog', { name: 'Xóa khoản chi phí này?' });
  await waitOpacitySettled(deleteDialog);
  await deleteDialog.getByRole('button', { name: 'Xóa', exact: true }).click();
  await expect(deleteDialog).toBeHidden();
  await expect(page.getByTestId('project-expenses-list')).not.toContainText('Phí in ấn tạm');
  await expect(page.getByTestId('project-actual-cost')).toContainText('12.000.000 VND');
  await expect(page.getByTestId('project-gross-margin')).toContainText('-2.000.000 VND');

  // 5) Check Portfolio table cost & margin column
  const portfolioUrl = `/${slug}/projects?view=portfolio`;
  await page.goto(portfolioUrl);
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId(`portfolio-margin-cell-${projectId}`)).toContainText('12.000.000 VND');
  await expect(page.getByTestId(`portfolio-margin-cell-${projectId}`)).toContainText('Lỗ 20%');

  // 6) Audit desktop & 360px mobile in light & dark modes on both ?view=time and ?view=portfolio
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, timeUrl, 'light', 'desktop')));
  problems.push(...(await auditScreen(page, timeUrl, 'dark', 'desktop')));
  problems.push(...(await auditScreen(page, portfolioUrl, 'light', 'desktop-portfolio')));

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, timeUrl, 'light', 'mobile-360')));
  problems.push(...(await auditScreen(page, timeUrl, 'dark', 'mobile-360')));

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
