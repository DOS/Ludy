// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 29D Slice 1 (#9791, Refs #9790):
//   - Configure a project as Retainer and open the lazy Retainer Config drawer
//   - Set monthly cadence, 40h cap, 15,000,000 VND recurring fee, carry_unused rollover (cap 10h), and urgent renewal date
//   - Log 34h billable (85% burn -> warning_80) and verify current cycle burn meter + Wave 17B rollover card compatibility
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

function vnDatePlusDays(deltaDays: number): string {
  const vnNow = new Date(Date.now() + 7 * 60 * 60 * 1000 + deltaDays * 86_400_000);
  const y = String(vnNow.getUTCFullYear()).padStart(4, '0');
  const m = String(vnNow.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vnNow.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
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

test('Wave 29D Slice 1 E2E: retainer config drawer, current cycle burn meter, renewal countdown & 360px WCAG audit (#9791)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w29d-s1'));
  const slug = await createOrg(page, 'Retainer Engine W29D');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Gói Định Kỳ W29D');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const timeUrl = `${projectPath}?view=time`;

  // 1) Open Time tab and switch project to retainer billing mode
  await page.goto(timeUrl);
  await expect(page.getByTestId('project-time-tab')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('project-budget-configure-btn').click();
  const budgetEditor = page.getByTestId('project-budget-editor');
  await expect(budgetEditor).toBeVisible();
  await budgetEditor.getByLabel('Hình thức tính phí').selectOption('retainer');
  await budgetEditor.getByTestId('project-budget-amount-input').fill('15000000');
  await budgetEditor.getByTestId('project-budget-hours-input').fill('40');
  await budgetEditor.getByTestId('project-budget-save-btn').click();

  // Both Wave 29D ProjectRetainerPanel and Wave 17B ProjectRetainerRolloverCard render cleanly
  await expect(page.getByTestId('project-retainer-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('project-retainer-rollover-card')).toBeVisible({ timeout: 15_000 });

  // 2) Open lazy Retainer Config drawer and save monthly retainer settings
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

  await expect(page.getByTestId('retainer-cadence-badge')).toContainText('Theo tháng');
  await expect(page.getByTestId('retainer-fee-badge')).toContainText('15.000.000 VND');
  await expect(page.getByTestId('retainer-renewal-badge')).toContainText('5 ngày');

  // 3) Log 34h (2040 min) billable -> 85% burn -> warning_80
  await page.getByTestId('project-time-log-toggle').click();
  const timeForm = page.getByTestId('project-time-entry-form');
  await expect(timeForm).toBeVisible();
  await timeForm.getByLabel('Thời lượng (phút, 1 đến 14.400)').fill('2040');
  const billableCheckbox = timeForm.getByRole('checkbox', { name: 'Giờ tính phí cho khách hàng' });
  await billableCheckbox.check();
  await timeForm.getByRole('button', { name: 'Lưu lượt giờ' }).click();
  await expect(timeForm).toBeHidden({ timeout: 15_000 });

  await expect(page.getByTestId('retainer-burn-ratio')).toContainText('34 / 40');
  await expect(page.getByTestId('retainer-burn-status-badge')).toContainText('80%+');

  // 4) Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA audit
  const issues: string[] = [];
  issues.push(...(await auditScreen(page, timeUrl, 'light', 'desktop-retainer')));
  issues.push(...(await auditScreen(page, timeUrl, 'dark', 'desktop-retainer')));

  await page.setViewportSize({ width: 360, height: 800 });
  issues.push(...(await auditScreen(page, timeUrl, 'light', 'mobile-retainer')));
  issues.push(...(await auditScreen(page, timeUrl, 'dark', 'mobile-retainer')));

  expect(issues).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
