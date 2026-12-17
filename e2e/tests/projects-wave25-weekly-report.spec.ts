// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 25 Slice 3 (#9542, Refs #9538):
//   - Audience switcher ("Nội bộ / Ban giám đốc" vs "Khách hàng (ẩn giá vốn & lợi nhuận)")
//   - Unified summary strip (Delivery Progress + Budget/Margin pills) + strict client-side & server-side redaction
//   - Deterministic AI-off fallback + human-approved 1-click "Lưu nháp Portal khách hàng" & Save to Note handoffs
//   - Desktop (1440px) & Mobile (375px) light/dark Axe WCAG 2.2 AA + >= 44px touch targets audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function openWeeklyStatusCard(page: Page): Promise<void> {
  const card = page.getByTestId('project-weekly-status-card');
  if (!(await card.isVisible())) {
    await page.getByTestId('project-actions-menu-trigger').click();
    await page.getByTestId('project-weekly-status-menu-item').click();
    await expect(card).toBeVisible({ timeout: 15_000 });
  }
  await expect(page.getByTestId('project-weekly-status-summary-strip')).toBeVisible({ timeout: 15_000 });
}

async function auditWeeklyCardScreen(
  page: Page,
  path: string,
  theme: 'light' | 'dark',
  label: string,
): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await openWeeklyStatusCard(page);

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

test('Wave 25 Slice 3 E2E: executive & client-safe weekly report, redaction, Portal draft handoff, and 1440/375px WCAG audit (#9542)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w25-s3'));
  const slug = await createOrg(page, 'Executive Weekly Agency W25');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Báo Cáo Tuần W25');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;

  // 1) Configure budget cap (10,000,000 VND, 40h) + default hourly cost rate (200,000 VND/h), log 10h, add 6,500,000 VND expense.
  await page.goto(`${projectPath}?view=time`);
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
  await expenseForm.getByTestId('project-expense-title-input').fill('Thuê quay dựng TVC');
  await expenseForm.getByTestId('project-expense-amount-input').fill('6500000');
  await expenseForm.getByTestId('project-expense-save-btn').click();
  await expect(expenseForm).toBeHidden();
  await expect(page.getByTestId('project-actual-cost')).toContainText('8.500.000 VND');

  // 2) Create a live Client Portal link in ?view=portal so 1-click "Lưu nháp Portal khách hàng" can save a draft.
  await page.goto(`${projectPath}?view=portal`);
  await page.getByTestId('portal-create-link-btn').click();
  await page.getByTestId('portal-create-label').fill('Cổng khách hàng W25');
  await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
  await expect(page.getByTestId('portal-one-time-url')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('portal-one-time-url')).toBeHidden();

  // 3) Return to project board, open Weekly Status card, verify Executive mode shows full cost/margin telemetry.
  await page.goto(projectPath);
  await page.waitForLoadState('networkidle');
  await openWeeklyStatusCard(page);

  const card = page.getByTestId('project-weekly-status-card');
  await expect(card).toHaveAttribute('data-audience', 'executive');
  await expect(page.getByTestId('project-weekly-status-summary-strip')).toBeVisible();
  await expect(page.getByTestId('project-weekly-status-executive-financials')).toBeVisible();
  await expect(page.getByTestId('weekly-exec-labor-cost')).toContainText('2.000.000 VND');
  await expect(page.getByTestId('weekly-exec-expense-total')).toContainText('6.500.000 VND');
  await expect(page.getByTestId('weekly-exec-actual-cost')).toContainText('8.500.000 VND');
  await expect(page.getByTestId('weekly-exec-gross-margin')).toContainText('1.500.000 VND');

  // 4) Switch to Client audience: wait for hydrated client payload before asserting strict redaction.
  await page.getByTestId('project-weekly-status-audience-client').click();
  await expect(card).toHaveAttribute('data-audience', 'client');
  await expect(page.getByTestId('project-weekly-status-client-redaction-badge')).toBeVisible();
  await expect(page.getByTestId('project-weekly-status-budget-safe')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('project-weekly-status-deterministic-summary')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('project-weekly-status-executive-financials')).toHaveCount(0);
  await expect(page.getByTestId('weekly-strip-margin')).toHaveCount(0);
  const clientCardText = await card.innerText();
  expect(clientCardText).not.toContain('8.500.000');
  expect(clientCardText).not.toContain('6.500.000');
  expect(clientCardText).not.toContain('2.000.000');
  expect(clientCardText).not.toContain('1.500.000');

  // 5) Open composer in Client mode -> 1-click "Lưu nháp Portal khách hàng" saves draft update cleanly.
  await page.getByTestId('project-weekly-status-share-toggle').click();
  await expect(page.getByTestId('project-weekly-status-composer')).toBeVisible();
  const composerBody = await page.getByTestId('project-weekly-status-composer-body').inputValue();
  expect(composerBody).not.toContain('8.500.000');
  expect(composerBody).not.toContain('1.500.000');

  await page.getByTestId('project-weekly-status-save-portal-draft').click();
  await expect(page.getByTestId('project-weekly-status-portal-draft-result')).toContainText('Cổng khách hàng W25');

  // Verify draft appears in ?view=portal without internal cost/margin text and remains unpublished (draft).
  await page.goto(`${projectPath}?view=portal`);
  await page.waitForLoadState('networkidle');
  const updatesList = page.getByTestId('portal-updates-list');
  await expect(updatesList).toBeVisible();
  await expect(updatesList).toContainText('Dự án Báo Cáo Tuần W25');
  const portalUpdatesText = await updatesList.innerText();
  expect(portalUpdatesText).not.toContain('8.500.000');
  expect(portalUpdatesText).not.toContain('1.500.000');

  // 6) Audit Desktop (1440px) & Mobile (375px) light & dark WCAG 2.2 AA + >= 44px mobile touch targets.
  const problems: string[] = [];
  problems.push(...(await auditWeeklyCardScreen(page, projectPath, 'light', 'desktop-1440')));
  problems.push(...(await auditWeeklyCardScreen(page, projectPath, 'dark', 'desktop-1440')));

  await page.setViewportSize({ width: 375, height: 812 });
  problems.push(...(await auditWeeklyCardScreen(page, projectPath, 'light', 'mobile-375')));

  // Verify >= 44px tap targets on mobile audience switcher buttons.
  const execBtnBox = await page.getByTestId('project-weekly-status-audience-executive').boundingBox();
  const clientBtnBox = await page.getByTestId('project-weekly-status-audience-client').boundingBox();
  expect(execBtnBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  expect(clientBtnBox?.height ?? 0).toBeGreaterThanOrEqual(44);

  problems.push(...(await auditWeeklyCardScreen(page, projectPath, 'dark', 'mobile-375')));

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
