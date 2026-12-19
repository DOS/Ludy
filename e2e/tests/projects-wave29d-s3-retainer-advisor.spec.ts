// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 29D Slice 3 (#9793, Refs #9790):
//   - Manager configures a monthly Retainer project (40h cap, 15,000,000 VND, renewal in 5 days) and logs 34h billable (85% burn -> warning_80)
//   - On-demand @Vy Retainer Advisor opens from ProjectRetainerPanel and renders deterministic brief, KPI strip & project metrics
//   - Portfolio view displays manager-only retainer burn & renewal chips and launches @Vy Retainer Advisor across the portfolio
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

function vnDatePlusDays(deltaDays: number): string {
  const vnNow = new Date(Date.now() + 7 * 60 * 60 * 1000 + deltaDays * 86_400_000);
  const y = String(vnNow.getUTCFullYear()).padStart(4, '0');
  const m = String(vnNow.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vnNow.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function auditPortfolio(page: Page, path: string, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId('projects-portfolio-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('portfolio-retainer-advisor-vy-trigger')).toBeVisible({ timeout: 15_000 });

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

test('Wave 29D Slice 3 E2E: Portfolio retainer chips, @Vy Retainer Advisor dialog & 360px WCAG audit (#9793)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w29d-s3'));
  const slug = await createOrg(page, 'RetainerAdvisor Studio W29D');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Gói Định Kỳ W29D S3');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const projectId = projectPath.split('/').pop()!;
  const timeUrl = `${projectPath}?view=time`;
  const portfolioUrl = `/${slug}/projects?view=portfolio`;

  // 1) Configure project as monthly Retainer (40h cap, 15,000,000 VND, renewal in 5 days)
  await page.goto(timeUrl);
  await expect(page.getByTestId('project-time-tab')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('project-budget-configure-btn').click();
  const budgetEditor = page.getByTestId('project-budget-editor');
  await expect(budgetEditor).toBeVisible();
  await budgetEditor.getByLabel('Hình thức tính phí').selectOption('retainer');
  await budgetEditor.getByTestId('project-budget-amount-input').fill('15000000');
  await budgetEditor.getByTestId('project-budget-hours-input').fill('40');
  await budgetEditor.getByTestId('project-budget-save-btn').click();

  await expect(page.getByTestId('project-retainer-panel')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('retainer-edit-config-btn').click();
  const drawer = page.getByTestId('retainer-config-drawer');
  await waitOpacitySettled(drawer);
  await drawer.getByTestId('retainer-cadence-select').selectOption('monthly');
  await drawer.getByTestId('retainer-hours-cap-input').fill('40');
  await drawer.getByTestId('retainer-fee-amount-input').fill('15000000');
  await drawer.getByTestId('retainer-rollover-mode-select').selectOption('carry_unused');
  await drawer.getByTestId('retainer-rollover-cap-input').fill('10');
  await drawer.getByTestId('retainer-renewal-on-input').fill(vnDatePlusDays(5));
  await drawer.getByTestId('retainer-config-save-btn').click();
  await expect(drawer).toBeHidden({ timeout: 15_000 });

  // Log 34h (2040 min) billable -> 85% burn (warning_80) + 5d urgent renewal
  await page.getByTestId('project-time-log-toggle').click();
  const timeForm = page.getByTestId('project-time-entry-form');
  await expect(timeForm).toBeVisible();
  await timeForm.getByLabel('Thời lượng (phút, 1 đến 14.400)').fill('2040');
  const billableCheckbox = timeForm.getByRole('checkbox', { name: 'Giờ tính phí cho khách hàng' });
  await billableCheckbox.check();
  await timeForm.getByRole('button', { name: 'Lưu lượt giờ' }).click();
  await expect(timeForm).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId('retainer-burn-status-badge')).toContainText('80%+');

  // 2) Open @Vy Retainer Advisor directly from ProjectRetainerPanel
  await page.getByTestId('retainer-panel-vy-advisor-btn').click();
  const panelAdvisorDialog = page.getByTestId('retainer-advisor-dialog');
  await waitOpacitySettled(panelAdvisorDialog);
  await expect(panelAdvisorDialog.getByTestId('retainer-advisor-scroll-region')).toBeVisible({ timeout: 15_000 });
  await expect(panelAdvisorDialog.getByTestId('retainer-advisor-kpi-active')).toContainText('1');
  await expect(panelAdvisorDialog.getByTestId('retainer-advisor-kpi-warning')).toContainText('1');
  await expect(panelAdvisorDialog.getByTestId('retainer-advisor-kpi-renewal')).toContainText('1');
  await expect(panelAdvisorDialog.getByTestId(`retainer-advisor-project-${projectId}`)).toBeVisible();
  await expect(panelAdvisorDialog.getByTestId(`retainer-advisor-fee-${projectId}`)).toContainText('15.000.000 VND');

  const panelDialogWcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  expect(panelDialogWcag.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

  await panelAdvisorDialog.getByTestId('retainer-advisor-close-btn').click();
  await expect(panelAdvisorDialog).toBeHidden();

  // 3) Navigate to Portfolio view and verify manager-only retainer chips + @Vy Retainer Advisor dialog
  await page.goto(portfolioUrl);
  await expect(page.getByTestId('projects-portfolio-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId(`portfolio-retainer-row-${projectId}`)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId(`portfolio-retainer-burn-chip-${projectId}`)).toContainText('85');
  await expect(page.getByTestId(`portfolio-retainer-renewal-chip-${projectId}`)).toContainText('5');

  await page.getByTestId('portfolio-retainer-advisor-vy-trigger').click();
  const portfolioAdvisorDialog = page.getByTestId('retainer-advisor-dialog');
  await waitOpacitySettled(portfolioAdvisorDialog);
  await expect(portfolioAdvisorDialog.getByTestId('retainer-advisor-scroll-region')).toBeVisible({ timeout: 15_000 });
  await expect(portfolioAdvisorDialog.getByTestId(`retainer-advisor-project-${projectId}`)).toBeVisible();
  await expect(portfolioAdvisorDialog.getByTestId(`retainer-advisor-project-link-${projectId}`)).toBeVisible();

  const portfolioDialogWcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  expect(portfolioDialogWcag.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

  await portfolioAdvisorDialog.getByTestId('retainer-advisor-close-btn').click();
  await expect(portfolioAdvisorDialog).toBeHidden();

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
