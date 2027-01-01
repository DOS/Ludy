// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 28A Slice 2 (#9733, Refs #9731):
//   - Open lazy-mounted MilestoneBillingDrawer on a billable milestone
//   - Verify 1-click "Lập biên bản nghiệm thu" button is visible for org project
//   - Request a human-approved invoice draft proposal (VAT 10%, invoice ref, createPaymentIntent)
//   - Approve the pending proposal -> creates Finance draft (Draft state) + payment collection intent + link to /$slug/sales-invoices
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

async function auditDrawerOpen(page: Page, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.evaluate((value) => {
    localStorage.setItem('ludy-theme', value);
    document.documentElement.classList.toggle('dark', value === 'dark');
  }, theme);
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label} ${theme}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .include('[data-testid="milestone-billing-drawer"]')
    .withTags(WCAG_TAGS)
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label} ${theme}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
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

test('Wave 28A Slice 2 E2E: Milestone Billing Drawer, human-approved Finance draft proposal, live badges & WCAG 2.2 AA audit (#9733)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w28a-s2'));
  const slug = await createOrg(page, 'Bridge CashLoop Agency');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Nghiệm Thu Cầu Nối W28A');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;
  const timeUrl = `${projectPath}?view=time`;

  // 1) Open Milestones dialog and create a billable VND milestone (25,000,000 VND)
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('project-milestones-button')).toBeVisible();
  await page.getByTestId('project-milestones-button').click();
  const msDialog = page.getByTestId('project-milestones-dialog');
  await waitOpacitySettled(msDialog);

  await msDialog.getByTestId('project-milestone-name-input').fill('Đợt 1: Bàn giao thiết kế');
  await msDialog.getByTestId('project-milestone-billable-input').fill('25000000');
  await msDialog.getByTestId('project-milestone-create-submit').click();

  const billableRow = msDialog.locator('li', { hasText: 'Đợt 1: Bàn giao thiết kế' });
  await expect(billableRow).toBeVisible({ timeout: 15_000 });

  // 2) Open lazy-mounted MilestoneBillingDrawer
  await billableRow.getByRole('button', { name: 'Nghiệm thu & Hóa đơn' }).click();
  const drawer = page.getByTestId('milestone-billing-drawer');
  await waitOpacitySettled(drawer);
  await expect(drawer.getByTestId('milestone-drawer-billable')).toContainText('25.000.000 VND');
  await expect(drawer.getByTestId('milestone-drawer-create-acceptance-btn')).toBeVisible();

  // 3) Request human-approved billing proposal (VAT 10%, invoice ref HD-W28A-S2, with payment collection intent)
  await drawer.getByTestId('milestone-drawer-vat-select').selectOption('10%');
  await drawer.getByTestId('milestone-drawer-proposal-ref-input').fill('HD-W28A-S2');
  const createIntentCheckbox = drawer.getByTestId('milestone-drawer-create-intent-checkbox');
  if (await createIntentCheckbox.isVisible()) {
    await createIntentCheckbox.click();
  }
  await drawer.getByTestId('milestone-drawer-request-proposal-btn').click();

  // 4) Pending proposal Approve/Reject card renders; approve it to create Finance Draft (Draft state ONLY)
  const proposalCard = drawer.getByTestId('milestone-drawer-pending-proposal-card');
  await expect(proposalCard).toBeVisible({ timeout: 15_000 });
  await expect(proposalCard).toContainText('HD-W28A-S2');
  await proposalCard.getByTestId('milestone-drawer-approve-proposal-btn').click();

  // 5) Live status updates to invoiced, Finance draft badge shows 'Nháp', and link to sales-invoices appears
  await expect(drawer.getByTestId('milestone-drawer-status-badge')).toContainText('Đã lập hóa đơn', {
    timeout: 15_000,
  });
  await expect(drawer.getByTestId('milestone-drawer-finance-badge')).toContainText('Nháp', { timeout: 15_000 });
  await expect(drawer.getByTestId('milestone-drawer-open-sales-invoices')).toBeVisible();
  await expect(drawer.getByTestId('milestone-drawer-collection-badge')).toBeVisible();

  // 6) Desktop (1680px) & Mobile (360px) light/dark WCAG 2.2 AA audit on the open drawer and full Cash-Loop page
  const issues: string[] = [];
  issues.push(...(await auditDrawerOpen(page, 'light', 'desktop-drawer')));
  issues.push(...(await auditDrawerOpen(page, 'dark', 'desktop-drawer')));

  await page.setViewportSize({ width: 360, height: 800 });
  issues.push(...(await auditDrawerOpen(page, 'light', 'mobile-drawer')));
  issues.push(...(await auditDrawerOpen(page, 'dark', 'mobile-drawer')));

  await page.setViewportSize({ width: 1680, height: 900 });
  issues.push(...(await auditScreen(page, timeUrl, 'light', 'desktop-time')));
  await page.setViewportSize({ width: 360, height: 800 });
  issues.push(...(await auditScreen(page, timeUrl, 'dark', 'mobile-time')));

  expect(issues).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
