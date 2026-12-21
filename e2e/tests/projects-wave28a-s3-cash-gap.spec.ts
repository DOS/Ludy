// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 28A Slice 3 (#9734, Refs #9731):
//   - Manager creates billable VND + USD milestones (with partial collection & completed ready_for_acceptance)
//   - Portfolio view displays manager-only per-currency Cash-Loop summary strip (VND & USD separated) and row indicator
//   - On-demand @Vy Cash-Gap Advisor dialog renders deterministic brief, per-currency KPIs, and direct project links
//   - Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA + landmark audit with zero console/page errors.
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

async function auditPortfolio(page: Page, path: string, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId('portfolio-cash-loop-strip')).toBeVisible({ timeout: 15_000 });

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

test('Wave 28A Slice 3 E2E: Portfolio per-currency Cash-Loop strip, @Vy Cash-Gap Advisor dialog & 360px WCAG audit (#9734)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w28a-s3'));
  const slug = await createOrg(page, 'CashGap Studio W28A');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Dòng Tiền Cột Mốc W28A');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const projectId = projectPath.split('/').pop()!;
  const portfolioUrl = `/${slug}/projects?view=portfolio`;

  // 1) Create two billable milestones in different currencies (VND partially collected + USD ready_for_acceptance)
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('project-milestones-button')).toBeVisible();
  await page.getByTestId('project-milestones-button').click();
  const msDialog = page.getByTestId('project-milestones-dialog');
  await waitOpacitySettled(msDialog);

  await msDialog.getByTestId('project-milestone-name-input').fill('Đợt 1: Nghiệm thu VND');
  await msDialog.getByTestId('project-milestone-billable-input').fill('25000000');
  await msDialog.getByTestId('project-milestone-create-submit').click();

  const vndRow = msDialog.locator('li', { hasText: 'Đợt 1: Nghiệm thu VND' });
  await expect(vndRow).toBeVisible({ timeout: 15_000 });
  await vndRow.getByRole('button', { name: 'Cập nhật thu tiền' }).click();
  const billingDialog = page.getByTestId('milestone-billing-dialog');
  await waitOpacitySettled(billingDialog);
  await billingDialog.getByTestId('milestone-billing-status-select').selectOption('partially_collected');
  await billingDialog.getByTestId('milestone-billing-invoice-ref-input').fill('HD-W28A-01');
  await billingDialog.getByTestId('milestone-billing-billed-input').fill('25000000');
  await billingDialog.getByTestId('milestone-billing-collected-input').fill('10000000');
  await billingDialog.getByTestId('milestone-billing-save-btn').click();
  await expect(billingDialog).toBeHidden({ timeout: 15_000 });

  await msDialog.getByTestId('project-milestone-name-input').fill('Đợt 2: Offshore USD');
  await msDialog.getByTestId('project-milestone-billable-input').fill('1500');
  await msDialog.getByTestId('project-milestone-currency-select').selectOption('USD');
  await msDialog.getByTestId('project-milestone-create-submit').click();

  const usdRow = msDialog.locator('li', { hasText: 'Đợt 2: Offshore USD' });
  await expect(usdRow).toBeVisible({ timeout: 15_000 });
  await usdRow.getByRole('button', { name: 'Cập nhật thu tiền' }).click();
  await waitOpacitySettled(billingDialog);
  await billingDialog.getByTestId('milestone-billing-status-select').selectOption('ready_for_acceptance');
  await billingDialog.getByTestId('milestone-billing-save-btn').click();
  await expect(billingDialog).toBeHidden({ timeout: 15_000 });

  await msDialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(msDialog).toBeHidden();

  // 2) Navigate to Portfolio view and verify per-currency Cash-Loop strip + row indicator
  await page.goto(portfolioUrl);
  await expect(page.getByTestId('projects-portfolio-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('portfolio-cash-loop-strip')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('portfolio-cash-loop-gap-VND')).toContainText('15.000.000 VND');
  await expect(page.getByTestId('portfolio-cash-loop-pending-USD')).toContainText('1.500 USD');
  await expect(page.getByTestId(`portfolio-cash-loop-row-${projectId}`)).toBeVisible();

  // 3) Open @Vy Cash-Gap Advisor dialog and verify deterministic brief + currencies + WCAG on open dialog
  await page.getByTestId('portfolio-cash-gap-vy-trigger').click();
  const cashGapDialog = page.getByTestId('cash-gap-brief-dialog');
  await waitOpacitySettled(cashGapDialog);
  await expect(cashGapDialog.getByTestId('cash-gap-brief-scroll-region')).toBeVisible({ timeout: 15_000 });
  await expect(cashGapDialog.getByTestId('cash-gap-brief-currency-VND')).toBeVisible();
  await expect(cashGapDialog.getByTestId('cash-gap-brief-currency-USD')).toBeVisible();
  await expect(cashGapDialog.getByTestId('cash-gap-brief-bullets')).toBeVisible();

  const dialogWcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const dialogViolations = dialogWcag.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(dialogViolations).toEqual([]);

  await cashGapDialog.getByTestId('cash-gap-brief-close-btn').click();
  await expect(cashGapDialog).toBeHidden();

  // 4) Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA audit on Portfolio
  const issues: string[] = [];
  issues.push(...(await auditPortfolio(page, portfolioUrl, 'light', 'desktop-portfolio')));
  issues.push(...(await auditPortfolio(page, portfolioUrl, 'dark', 'desktop-portfolio')));

  await page.setViewportSize({ width: 360, height: 800 });
  issues.push(...(await auditPortfolio(page, portfolioUrl, 'light', 'mobile-portfolio')));
  issues.push(...(await auditPortfolio(page, portfolioUrl, 'dark', 'mobile-portfolio')));

  expect(issues).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
