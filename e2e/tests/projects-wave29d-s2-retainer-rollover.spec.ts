// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 29D Slice 2 (#9792, Refs #9790):
//   - Configure a retainer project (monthly cadence, 40h cap, 15,000,000 VND fee)
//   - Open manual "Tạo kỳ mới" rollover preview dialog and materialize the current cycle milestone
//   - Verify cycle history row appears and click "Nghiệm thu & Thu tiền" to open Wave 28A <MilestoneBillingDrawer />
//   - Verify subtle period badge renders on the retainer milestone in the milestones strip
//   - Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA & horizontal overflow audit with zero console/page errors.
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

function currentVnPeriodKey(): string {
  const vnNow = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const y = String(vnNow.getUTCFullYear()).padStart(4, '0');
  const m = String(vnNow.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId('project-retainer-panel')).toBeVisible({ timeout: 15_000 });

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

test('Wave 29D Slice 2 E2E: manual retainer rollover preview, Wave 28A drawer handoff, period badge & WCAG audit (#9792)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w29d-s2'));
  const slug = await createOrg(page, 'Retainer Rollover W29D');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Chuyển Kỳ Định Kỳ W29D');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const timeUrl = `${projectPath}?view=time`;
  const periodKey = currentVnPeriodKey();

  // 1) Configure project budget mode as retainer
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

  // 2) Configure monthly cadence, 40h cap, 15,000,000 VND recurring fee
  await page.getByTestId('retainer-edit-config-btn').click();
  const configDrawer = page.getByTestId('retainer-config-drawer');
  await waitOpacitySettled(configDrawer);
  await configDrawer.getByTestId('retainer-cadence-select').selectOption('monthly');
  await configDrawer.getByTestId('retainer-hours-cap-input').fill('40');
  await configDrawer.getByTestId('retainer-fee-amount-input').fill('15000000');
  await configDrawer.getByTestId('retainer-config-save-btn').click();
  await expect(configDrawer).toBeHidden({ timeout: 15_000 });

  // 3) Open manual "Tạo kỳ mới" rollover preview dialog and create the current cycle milestone
  await page.getByTestId('retainer-rollover-open-btn').click();
  const rolloverDialog = page.getByTestId('retainer-rollover-dialog');
  await waitOpacitySettled(rolloverDialog);
  await expect(rolloverDialog.getByTestId('retainer-rollover-preview-period')).toContainText(periodKey);
  await expect(rolloverDialog.getByTestId('retainer-rollover-preview-fee')).toContainText('15.000.000 VND');
  await rolloverDialog.getByTestId('retainer-rollover-confirm-btn').click();
  await expect(rolloverDialog).toBeHidden({ timeout: 15_000 });

  await expect(page.getByTestId('retainer-rollover-feedback')).toContainText(periodKey);
  await expect(page.getByTestId(`retainer-cycle-row-${periodKey}`)).toBeVisible({ timeout: 15_000 });

  // 4) Click "Nghiệm thu & Thu tiền" on the cycle row -> opens Wave 28A <MilestoneBillingDrawer /> directly
  await page.getByTestId(`retainer-cycle-billing-open-btn-${periodKey}`).click();
  const billingDrawer = page.getByTestId('milestone-billing-drawer');
  await waitOpacitySettled(billingDrawer);
  await expect(billingDrawer).toContainText(periodKey);
  await page.keyboard.press('Escape');
  await expect(billingDrawer).toBeHidden({ timeout: 15_000 });

  // 5) Navigate back to board view, open the milestones strip via more-tabs menu, verify period badge, and Axe-audit
  await page.goto(projectPath);
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('project-milestones-strip-toggle')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('project-milestones-strip-toggle').click();
  await expect(page.getByTestId('project-milestones-strip')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('project-milestones-strip')).toContainText(periodKey);
  const stripAxe = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const stripViolations = stripAxe.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical');
  expect(stripViolations).toEqual([]);

  // 6) Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA audit
  const issues: string[] = [];
  issues.push(...(await auditScreen(page, timeUrl, 'light', 'desktop-retainer-s2')));
  issues.push(...(await auditScreen(page, timeUrl, 'dark', 'desktop-retainer-s2')));

  await page.setViewportSize({ width: 360, height: 800 });
  issues.push(...(await auditScreen(page, timeUrl, 'light', 'mobile-retainer-s2')));
  issues.push(...(await auditScreen(page, timeUrl, 'dark', 'mobile-retainer-s2')));

  expect(issues).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
