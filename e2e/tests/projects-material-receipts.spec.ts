// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 41B Slice 2 & 3 (#12614, #12616):
//   - Manager creates VND project with BOQ budget line (MAT-01: 10,000,000 VND) & Daily Site Log
//   - Opens manager-only "Vật tư & Định mức BOQ" tab (view=material-receipts)
//   - Verifies @Vy Material Waste & Over-Budget Audit Advisor is mounted in `material-receipts-advisor-slot`
//     with click-only idle state (zero auto-spend on mount)
//   - Creates site material receipt #1 linked to MAT-01 & Daily Site Log with live decimal.js preview
//   - Edits receipt #1 (updating quantity so total exceeds BOQ planned budget)
//   - Runs click-only @Vy material audit advisor, verifies BOQ over-budget findings & human-approval
//     boundary notice, applies a safe preparation proposal without altering receipt status or spend
//   - Approves receipt #1 with atomic Project Expense handoff (recordExpense: true), verifies KPI approved spend,
//     linked expense badge, locked read-only badge, hidden edit/decide/delete controls, and BOQ over-budget variance badge
//   - Creates receipt #2 and rejects it (verifies locked rejected status, excluded from approved spend)
//   - Creates draft receipt #3 and deletes it
//   - Non-manager org member never sees view-toggle-material-receipts and deep-link ?view=material-receipts falls back safely
//   - Desktop (1680x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = [
  'landmark-one-main',
  'region',
  'landmark-unique',
  'page-has-heading-one',
  'heading-order',
];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1680, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function auditScreen(
  page: Page,
  url: string,
  theme: 'light' | 'dark',
  label: string,
  options?: { wcagInclude?: string },
): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  if (page.url() === url) {
    await page.reload();
  } else {
    await page.goto(url);
  }
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(
    theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/,
  );

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(
      `${label} ${theme} ${url}: horizontal overflow (${widths.page}px > ${widths.view}px)`,
    );
  }

  let wcagBuilder = new AxeBuilder({ page }).withTags(WCAG_TAGS);
  if (options?.wcagInclude) {
    wcagBuilder = wcagBuilder.include(options.wcagInclude);
  }
  const wcag = await wcagBuilder.analyze();
  for (const v of wcag.violations.filter(
    (item) => item.impact === 'serious' || item.impact === 'critical',
  )) {
    problems.push(
      `${label} ${theme} ${url}: ${v.impact} ${v.id} on ${v.nodes
        .map((n) => `${n.target.join(' ')} (${n.html.slice(0, 120)})`)
        .slice(0, 3)
        .join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(
      `${label} ${theme} ${url}: ${v.id} on ${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 3)
        .join(', ')}`,
    );
  }
  return problems;
}

test('Wave 41B Slice 2 & 3 E2E: site material delivery receipts, BOQ consumption variance, @Vy audit advisor, expense handoff, non-manager RBAC & WCAG audit (#12614, #12616)', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w41b-mgr'));
  const slug = await createOrg(page, 'Xây dựng Vật Tư W41B');

  // 1) Create a VND project
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Nhà phố W41B');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;

  // 2) Configure VND budget & create a BOQ budget line (MAT-01: 10,000,000 VND)
  await page.goto(`${projectPath}?view=time`);
  await expect(page.getByTestId('project-time-tab')).toBeVisible();
  await page.getByTestId('project-budget-configure-btn').click();
  const budgetEditor = page.getByTestId('project-budget-editor');
  await expect(budgetEditor).toBeVisible();
  await budgetEditor.getByLabel('Hình thức tính phí').selectOption('fixed_fee');
  await budgetEditor.getByTestId('project-budget-amount-input').fill('150000000');
  await budgetEditor.getByTestId('project-budget-save-btn').click();
  await expect(budgetEditor).toBeHidden();

  await expect(page.getByTestId('project-budget-lines-card')).toBeVisible();
  await page.getByTestId('budget-lines-add-btn').click();
  const boqDialog = page.getByTestId('budget-line-form-dialog');
  await waitOpacitySettled(boqDialog);
  await boqDialog.getByTestId('budget-line-code-input').fill('MAT-01');
  await boqDialog.getByTestId('budget-line-category-select').selectOption('other');
  await boqDialog.getByTestId('budget-line-name-input').fill('Xi măng và cát xây tô');
  await boqDialog.getByTestId('budget-line-planned-amount-input').fill('10000000');
  await boqDialog.getByTestId('budget-line-form-submit-btn').click();
  await expect(boqDialog).toBeHidden();

  // 3) Create a Daily Site Log as field evidence
  await page.goto(`${projectPath}?view=site_logs`);
  await expect(page.getByTestId('project-site-logs-panel')).toBeVisible();
  await page.getByTestId('site-logs-create-btn').click();
  const logDialog = page.getByTestId('site-log-form-dialog');
  await waitOpacitySettled(logDialog);
  await logDialog.getByTestId('site-log-form-title').fill('Nhập vật tư xi măng đợt 1');
  await logDialog
    .getByTestId('site-log-form-summary')
    .fill('Đã tiếp nhận xe vật tư và kiểm đếm đủ số lượng tại kho.');
  await logDialog.getByTestId('site-log-form-submit').click();
  await expect(logDialog).toBeHidden();

  // 4) Open "Vật tư & Định mức BOQ" via More tabs menu
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-material-receipts')).toBeVisible();
  await page.getByTestId('view-toggle-material-receipts').click();

  await expect(page.getByTestId('project-material-receipts-panel')).toBeVisible();
  await expect(page.getByTestId('material-receipts-kpi-strip')).toBeVisible();
  // Wave 41B Slice 3 (#12616): @Vy advisor card is mounted inside advisorSlot with click-only idle state
  const advisorSlot = page.getByTestId('material-receipts-advisor-slot');
  await expect(advisorSlot).toBeAttached();
  await expect(advisorSlot.getByTestId('project-material-receipts-vy-card')).toBeVisible();
  await expect(advisorSlot.getByTestId('material-receipts-vy-idle-hint')).toBeVisible();
  await expect(advisorSlot.getByTestId('material-receipts-vy-surface')).toHaveCount(0);

  // 5) Create Material Receipt #1 (80 bao x 95.000 = 7.600.000 VND) linked to MAT-01 & Site Log
  await page.getByTestId('material-receipts-create-btn').click();
  const formDialog = page.getByTestId('material-receipt-form-dialog');
  await waitOpacitySettled(formDialog);
  await formDialog.getByTestId('material-receipt-form-material-name').fill('Xi măng PCB40 Hà Tiên');
  await formDialog.getByTestId('material-receipt-form-unit').fill('bao');
  await formDialog.getByTestId('material-receipt-form-quantity').fill('80');
  await formDialog.getByTestId('material-receipt-form-unit-cost').fill('95.000');
  await expect(formDialog.getByTestId('material-receipt-form-preview-total')).toContainText(
    '7.600.000',
  );
  await formDialog.getByTestId('material-receipt-form-receipt-number').fill('PN-2026-001');
  await formDialog.getByTestId('material-receipt-form-supplier-name').fill('VLXD Thành Công');
  await formDialog.getByTestId('material-receipt-form-supplier-contact').fill('supplier@example.com');

  const boqOptionValue = await formDialog
    .getByTestId('material-receipt-form-budget-line')
    .locator('option', { hasText: 'MAT-01' })
    .getAttribute('value');
  expect(boqOptionValue).toBeTruthy();
  await formDialog.getByTestId('material-receipt-form-budget-line').selectOption(boqOptionValue!);

  const siteLogOptionValue = await formDialog
    .getByTestId('material-receipt-form-site-log')
    .locator('option', { hasText: 'Nhập vật tư xi măng đợt 1' })
    .getAttribute('value');
  expect(siteLogOptionValue).toBeTruthy();
  await formDialog.getByTestId('material-receipt-form-site-log').selectOption(siteLogOptionValue!);

  await formDialog.getByTestId('material-receipt-form-submit').click();
  await expect(formDialog).toBeHidden();

  await expect(page.getByTestId('material-receipt-detail-title')).toContainText(
    'Xi măng PCB40 Hà Tiên',
  );
  await expect(page.getByTestId('material-receipt-detail-boq')).toContainText('MAT-01');
  await expect(page.getByTestId('material-receipt-detail-site-log')).toContainText(
    'Nhập vật tư xi măng đợt 1',
  );
  await expect(page.getByTestId('material-receipts-kpi-pending-spend')).toContainText('7.600.000');

  // 6) Edit receipt #1: bump quantity to 120 bao -> 11.400.000 VND (over 10.000.000 BOQ planned budget)
  await page.getByTestId('material-receipt-edit-btn').click();
  await waitOpacitySettled(formDialog);
  await formDialog.getByTestId('material-receipt-form-quantity').fill('120');
  await expect(formDialog.getByTestId('material-receipt-form-preview-total')).toContainText(
    '11.400.000',
  );
  await formDialog.getByTestId('material-receipt-form-submit').click();
  await expect(formDialog).toBeHidden();
  await expect(page.getByTestId('material-receipt-detail-total')).toContainText('11.400.000');

  // 6b) Wave 41B Slice 3 (#12616): Click-only @Vy material waste & BOQ overrun audit advisor
  await advisorSlot.getByTestId('material-receipts-vy-advise-btn').click();
  await expect(advisorSlot.getByTestId('material-receipts-vy-surface')).toBeVisible({
    timeout: 15_000,
  });
  await expect(
    advisorSlot.getByTestId('material-receipts-vy-human-approval-notice'),
  ).toBeVisible();
  await expect(advisorSlot.getByTestId('material-receipts-vy-finding-finding-1')).toBeVisible();
  await expect(advisorSlot.getByTestId('material-receipts-vy-checklist-draft')).toBeVisible();

  // Apply first safe preparation proposal (task or audit note) and verify receipt stays pending
  const applyProposalBtn = advisorSlot.getByTestId('material-receipts-vy-apply-btn-proposal-1');
  await expect(applyProposalBtn).toBeVisible();
  await applyProposalBtn.click();
  await expect(
    advisorSlot.getByTestId('material-receipts-vy-applied-badge-proposal-1'),
  ).toBeVisible({ timeout: 15_000 });
  await expect(advisorSlot.getByTestId('material-receipts-vy-action-notice')).toBeVisible();
  // Strict human-approval & money boundary: receipt #1 remains pending, untouched, and unapproved
  await expect(page.getByTestId('material-receipt-decide-btn')).toBeVisible();
  await expect(page.getByTestId('material-receipts-kpi-approved-spend')).toContainText('0');

  // 7) Approve receipt #1 with atomic Project Expense handoff (recordExpense checked by default)
  await page.getByTestId('material-receipt-decide-btn').click();
  const decideDialog = page.getByTestId('material-receipt-decide-dialog');
  await waitOpacitySettled(decideDialog);
  await expect(decideDialog.getByTestId('material-receipt-decide-total')).toContainText(
    '11.400.000',
  );
  await decideDialog
    .getByTestId('material-receipt-decide-notes')
    .fill('Xác nhận đã nhập đủ 120 bao đúng nhật ký công trường.');
  await decideDialog.getByTestId('material-receipt-decide-submit').click();
  await expect(decideDialog).toBeHidden();

  // Verify KPIs, BOQ over-budget variance badge, locked + expense badges, hidden edit/decide/delete
  await expect(page.getByTestId('material-receipts-kpi-approved-spend')).toContainText(
    '11.400.000',
  );
  await expect(page.getByTestId('material-receipts-kpi-overrun-count')).toContainText('1');
  await expect(page.getByTestId(`material-boq-overrun-badge-${boqOptionValue!}`)).toBeVisible();
  await expect(page.getByTestId(`material-boq-variance-${boqOptionValue!}`)).toContainText(
    '-1.400.000',
  );
  await expect(page.getByTestId('material-receipt-locked-badge')).toBeVisible();
  await expect(page.getByTestId('material-receipt-expense-badge')).toBeVisible();
  await expect(page.getByTestId('material-receipt-edit-btn')).toHaveCount(0);
  await expect(page.getByTestId('material-receipt-decide-btn')).toHaveCount(0);
  await expect(page.getByTestId('material-receipt-delete-btn')).toHaveCount(0);

  // 8) Create receipt #2 and reject it
  await page.getByTestId('material-receipts-create-btn').click();
  await waitOpacitySettled(formDialog);
  await formDialog.getByTestId('material-receipt-form-material-name').fill('Cát san lấp lỗi');
  await formDialog.getByTestId('material-receipt-form-unit').fill('m3');
  await formDialog.getByTestId('material-receipt-form-quantity').fill('10');
  await formDialog.getByTestId('material-receipt-form-unit-cost').fill('300.000');
  await formDialog.getByTestId('material-receipt-form-submit').click();
  await expect(formDialog).toBeHidden();

  await page.getByTestId('material-receipt-decide-btn').click();
  await waitOpacitySettled(decideDialog);
  await decideDialog.getByTestId('material-receipt-decide-mode-reject').click();
  await decideDialog.getByTestId('material-receipt-decide-notes').fill('Cát lẫn tạp chất.');
  await decideDialog.getByTestId('material-receipt-decide-submit').click();
  await expect(decideDialog).toBeHidden();
  await expect(page.getByTestId('material-receipt-locked-badge')).toBeVisible();
  await expect(page.getByTestId('material-receipts-kpi-approved-spend')).toContainText(
    '11.400.000',
  );

  // 9) Create draft receipt #3 and delete it
  await page.getByTestId('material-receipts-create-btn').click();
  await waitOpacitySettled(formDialog);
  await formDialog.getByTestId('material-receipt-form-material-name').fill('Phiếu nháp cần xóa');
  await formDialog.getByTestId('material-receipt-form-unit').fill('cây');
  await formDialog.getByTestId('material-receipt-form-quantity').fill('5');
  await formDialog.getByTestId('material-receipt-form-unit-cost').fill('100.000');
  await formDialog.getByTestId('material-receipt-form-status').selectOption('draft');
  await formDialog.getByTestId('material-receipt-form-submit').click();
  await expect(formDialog).toBeHidden();

  await page.getByTestId('material-receipt-delete-btn').click();
  const deleteDialog = page.getByTestId('material-receipt-delete-dialog');
  await waitOpacitySettled(deleteDialog);
  await deleteDialog.getByTestId('material-receipt-delete-confirm-btn').click();
  await expect(deleteDialog).toBeHidden();
  await expect(page.getByTestId('material-receipts-list')).not.toContainText('Phiếu nháp cần xóa');

  // 10) Non-manager org member never sees material-receipts tab and deep-link falls back safely
  const memberPage = await signInColleague(browser, slug, newEmail('proj-w41b-member'), 'member');
  const memberConsoleErrors: string[] = [];
  memberPage.on('console', (msg) => {
    if (msg.type() === 'error') memberConsoleErrors.push(msg.text());
  });
  try {
    await memberPage.goto(projectPath);
    await memberPage.waitForLoadState('networkidle');
    await memberPage.getByTestId('project-tabs-more-trigger').click();
    await expect(memberPage.getByTestId('view-toggle-material-receipts')).toHaveCount(0);

    await memberPage.goto(`${projectPath}?view=material-receipts`);
    await memberPage.waitForLoadState('networkidle');
    await expect(memberPage.getByTestId('project-material-receipts-panel')).toHaveCount(0);
    await expect(memberPage).not.toHaveURL(/[?&]view=material-receipts\b/);
    expect(memberConsoleErrors).toEqual([]);
  } finally {
    await memberPage.close();
  }

  // 11) Desktop (1680x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow audit
  const materialsUrl = `${projectPath}?view=material-receipts`;
  const problems: string[] = [];
  problems.push(
    ...(await auditScreen(page, materialsUrl, 'light', 'materials-desktop', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, materialsUrl, 'dark', 'materials-desktop', {
      wcagInclude: 'main',
    })),
  );

  await page.setViewportSize({ width: 375, height: 812 });
  problems.push(
    ...(await auditScreen(page, materialsUrl, 'light', 'materials-mobile-375', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, materialsUrl, 'dark', 'materials-mobile-375', {
      wcagInclude: 'main',
    })),
  );

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
