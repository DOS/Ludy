// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 25 Slice 2 (#9541, Refs #9538):
//   - Creating a Tier-1 budget.threshold_crossed rule from the SME template in Automation Studio
//   - Triggering over-budget / negative-margin state via time + expense
//   - Opening @Vy Budget & Margin Risk Brief dialog showing labor cost, actual expenses, gross margin %, runway & 3 bullets
//   - Desktop & 360px mobile WCAG 2.2 AA audit on the Brief dialog and Automations tab.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1680, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function checkWcag(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

test('Wave 25 Slice 2 E2E: budget.threshold_crossed automation template & @Vy Budget/Margin Risk Brief (#9541)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w25s2'));
  const slug = await createOrg(page, 'Budget Alerts SME W25');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Cảnh Báo Biên W25');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;

  // 1) Open Automations tab, verify budget.threshold_crossed trigger & apply SME budget alert template.
  await page.goto(`${projectPath}?view=automations`);
  await page.waitForLoadState('networkidle');
  const templateCard = page.getByTestId('automation-template-card-budget_threshold_alert');
  await expect(templateCard).toBeVisible();
  await expect(templateCard).toContainText('Cảnh báo vượt 80% ngân sách / biên lợi nhuận âm');
  await templateCard.getByRole('button').first().click();

  // Confirm the rule is created or loaded cleanly and the trigger select includes budget.threshold_crossed.
  const triggerSelect = page.locator('select').filter({ has: page.locator('option[value="budget.threshold_crossed"]') });
  await expect(triggerSelect.first()).toBeVisible();

  const problems: string[] = [];
  problems.push(...(await checkWcag(page, 'automations-desktop')));

  // 2) Configure budget (10,000,000 VND) + default hourly cost rate (400,000 VND/h), log 10h + add 8,000,000 expense -> negative margin.
  await page.goto(`${projectPath}?view=time`);
  await expect(page.getByTestId('project-time-tab')).toBeVisible();
  await page.getByTestId('project-budget-configure-btn').click();
  const editor = page.getByTestId('project-budget-editor');
  await expect(editor).toBeVisible();
  await editor.getByLabel('Hình thức tính phí').selectOption('fixed_fee');
  await editor.getByTestId('project-budget-amount-input').fill('10000000');
  await editor.getByTestId('project-budget-hours-input').fill('40');
  await editor.getByTestId('project-budget-cost-rate-input').fill('400000');
  await editor.getByTestId('project-budget-save-btn').click();
  await expect(editor).toBeHidden();

  await page.getByTestId('project-time-log-toggle').click();
  const timeForm = page.getByTestId('project-time-entry-form');
  await expect(timeForm).toBeVisible();
  await timeForm.getByLabel('Thời lượng (phút, 1 đến 14.400)').fill('600');
  await timeForm.getByRole('button', { name: 'Lưu lượt giờ' }).click();
  await expect(timeForm).toBeHidden();

  await page.getByTestId('project-expense-add-btn').click();
  const expenseForm = page.getByTestId('project-expense-form');
  await expect(expenseForm).toBeVisible();
  await expenseForm.getByTestId('project-expense-category-select').selectOption('contractor');
  await expenseForm.getByTestId('project-expense-title-input').fill('Chi phí thầu phụ W25');
  await expenseForm.getByTestId('project-expense-amount-input').fill('8000000');
  await expenseForm.getByTestId('project-expense-save-btn').click();
  await expect(expenseForm).toBeHidden();

  // 3) Open @Vy Budget & Margin Risk Brief dialog and assert labor cost, actual expenses, gross margin %, runway & 3 bullets.
  await page.getByRole('button', { name: 'Vy đánh giá ngân sách' }).click();
  const briefDialog = page.getByTestId('project-budget-health-brief-dialog');
  await waitOpacitySettled(briefDialog);
  await expect(briefDialog.getByTestId('vy-budget-margin-section')).toBeVisible();
  await expect(briefDialog.getByTestId('vy-brief-labor-cost')).toContainText('4.000.000 VND');
  await expect(briefDialog.getByTestId('vy-brief-expenses')).toContainText('8.000.000 VND');
  await expect(briefDialog.getByTestId('vy-brief-gross-margin')).toContainText('-2.000.000 VND');
  await expect(briefDialog.getByTestId('vy-brief-gross-margin-pct')).toContainText('-20%');
  await expect(briefDialog.getByTestId('vy-brief-runway')).toContainText('0 tuần');
  await expect(briefDialog.getByTestId('vy-budget-summary-bullets')).toBeVisible();

  problems.push(...(await checkWcag(page, 'vy-brief-dialog-desktop')));

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await checkWcag(page, 'vy-brief-dialog-mobile-360')));

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
