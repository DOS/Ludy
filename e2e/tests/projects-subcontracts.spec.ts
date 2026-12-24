// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 40B Slice 2 (#12436):
//   - Manager creates VND project with BOQ budget line & Daily Site Log
//   - Opens manager-only "Thầu phụ & Nghiệm thu" tab (view=subcontracts)
//   - Creates BOQ-linked Subcontractor Work Package, sees live KPI strip update
//   - Creates Progress Acceptance Certificate #1 linked to Daily Site Log, sees live decimal.js math preview
//   - Approves Certificate #1 with atomic Project Expense handoff (recordExpense: true), verifies updated KPIs,
//     linked expense badge, locked badge, hidden edit/decide/delete controls, and locked package delete
//   - Creates Certificate #2 pushing cumulative certified over contract amount -> verifies over-contract warning
//     banner, disabled Approve button until explicit allowOverContract checkbox is checked, then approves
//   - Non-manager org member never sees view-toggle-subcontracts and deep-link ?view=subcontracts redirects safely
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

test('Wave 40B Slice 2 E2E: subcontractor work packages, BOQ & site-log linked certificates, expense handoff, over-contract guardrail, non-manager RBAC & WCAG audit (#12436)', async ({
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

  await signInNewUser(page, newEmail('proj-w40b-mgr'));
  const slug = await createOrg(page, 'Xây dựng Thầu Phụ W40B');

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
  await createDialog.getByLabel('Tên dự án').fill('Dự án Cao ốc W40B');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;

  // 2) Configure VND budget & create a BOQ budget line (MEP-01)
  await page.goto(`${projectPath}?view=time`);
  await expect(page.getByTestId('project-time-tab')).toBeVisible();
  await page.getByTestId('project-budget-configure-btn').click();
  const budgetEditor = page.getByTestId('project-budget-editor');
  await expect(budgetEditor).toBeVisible();
  await budgetEditor.getByLabel('Hình thức tính phí').selectOption('fixed_fee');
  await budgetEditor.getByTestId('project-budget-amount-input').fill('200000000');
  await budgetEditor.getByTestId('project-budget-save-btn').click();
  await expect(budgetEditor).toBeHidden();

  await expect(page.getByTestId('project-budget-lines-card')).toBeVisible();
  await page.getByTestId('budget-lines-add-btn').click();
  const boqDialog = page.getByTestId('budget-line-form-dialog');
  await waitOpacitySettled(boqDialog);
  await boqDialog.getByTestId('budget-line-code-input').fill('MEP-01');
  await boqDialog.getByTestId('budget-line-category-select').selectOption('subcontractor');
  await boqDialog.getByTestId('budget-line-name-input').fill('Hạng mục Cơ Điện tầng 1');
  await boqDialog.getByTestId('budget-line-planned-amount-input').fill('120000000');
  await boqDialog.getByTestId('budget-line-form-submit-btn').click();
  await expect(boqDialog).toBeHidden();

  // 3) Create a Daily Site Log as field evidence
  await page.goto(`${projectPath}?view=site_logs`);
  await expect(page.getByTestId('project-site-logs-panel')).toBeVisible();
  await page.getByTestId('site-logs-create-btn').click();
  const logDialog = page.getByTestId('site-log-form-dialog');
  await waitOpacitySettled(logDialog);
  await logDialog.getByTestId('site-log-form-title').fill('Nghiệm thu lắp đặt tủ điện tầng 1');
  await logDialog
    .getByTestId('site-log-form-summary')
    .fill('Hoàn thành kéo dây nguồn chính và kiểm tra cách điện.');
  await logDialog.getByTestId('site-log-form-submit').click();
  await expect(logDialog).toBeHidden();

  // 4) Open "Thầu phụ & Nghiệm thu" via More tabs menu
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-subcontracts')).toBeVisible();
  await page.getByTestId('view-toggle-subcontracts').click();

  await expect(page.getByTestId('project-subcontracts-panel')).toBeVisible();
  await expect(page.getByTestId('subcontracts-kpi-strip')).toBeVisible();

  // 5) Create BOQ-linked Subcontractor Work Package (50,000,000 VND, 5% retention)
  await page.getByTestId('subcontracts-create-btn').click();
  const pkgDialog = page.getByTestId('subcontract-form-dialog');
  await waitOpacitySettled(pkgDialog);
  await pkgDialog.getByTestId('subcontract-form-code').fill('SC-001');
  await pkgDialog.getByTestId('subcontract-form-vendor-name').fill('Nhà thầu Cơ Điện Hoàng Long');
  await pkgDialog.getByTestId('subcontract-form-vendor-contact').fill('0909123456');
  await pkgDialog.getByTestId('subcontract-form-title').fill('Thi công hệ thống M&E tầng 1');

  const boqOptionValue = await pkgDialog
    .getByTestId('subcontract-form-budget-line')
    .locator('option', { hasText: 'MEP-01' })
    .getAttribute('value');
  expect(boqOptionValue).toBeTruthy();
  await pkgDialog.getByTestId('subcontract-form-budget-line').selectOption(boqOptionValue!);

  await pkgDialog.getByTestId('subcontract-form-amount').fill('50000000');
  await pkgDialog.getByTestId('subcontract-form-retention').fill('5');
  await pkgDialog
    .getByTestId('subcontract-form-scope')
    .fill('Thi công tủ điện chính, máng cáp và chiếu sáng tầng 1.');
  await pkgDialog.getByTestId('subcontract-form-submit').click();
  await expect(pkgDialog).toBeHidden();

  await expect(page.getByTestId('subcontract-detail-title')).toContainText(
    'Thi công hệ thống M&E tầng 1',
  );
  await expect(page.getByTestId('subcontract-detail-boq-badge')).toContainText('MEP-01');
  await expect(page.getByTestId('subcontracts-kpi-contracted')).toContainText('50.000.000');

  // 6) Create Progress Acceptance Certificate #1 (30,000,000 VND) linked to the Daily Site Log
  await page.getByTestId('subcontract-add-cert-btn').click();
  const certDialog = page.getByTestId('subcontract-cert-form-dialog');
  await waitOpacitySettled(certDialog);

  const siteLogOptionValue = await certDialog
    .getByTestId('cert-form-site-log')
    .locator('option', { hasText: 'Nghiệm thu lắp đặt tủ điện tầng 1' })
    .getAttribute('value');
  expect(siteLogOptionValue).toBeTruthy();
  await certDialog.getByTestId('cert-form-site-log').selectOption(siteLogOptionValue!);

  await certDialog.getByTestId('cert-form-claimed').fill('30000000');
  await certDialog.getByTestId('cert-form-certified').fill('30000000');
  await expect(certDialog.getByTestId('cert-preview-retention')).toContainText('1.500.000');
  await expect(certDialog.getByTestId('cert-preview-net-payable')).toContainText('28.500.000');

  await certDialog
    .getByTestId('cert-form-work-summary')
    .fill('Đợt 1: lắp đặt tủ điện chính và kéo cáp trục tầng 1.');
  await certDialog.getByTestId('cert-form-submit').click();
  await expect(certDialog).toBeHidden();

  const cert1Card = page.locator('[data-testid^="subcontract-cert-card-"]', {
    hasText: 'Đợt 1: lắp đặt tủ điện chính',
  });
  await expect(cert1Card).toBeVisible();
  await expect(cert1Card.locator('[data-testid^="cert-site-log-pill-"]')).toContainText(
    'Nghiệm thu lắp đặt tủ điện tầng 1',
  );

  // 7) Approve Certificate #1 with atomic Project Expense handoff (recordExpense checked by default)
  await cert1Card.locator('[data-testid^="cert-decide-btn-"]').click();
  const decideDialog = page.getByTestId('subcontract-cert-decide-dialog');
  await waitOpacitySettled(decideDialog);
  await expect(decideDialog.getByTestId('cert-decide-net-payable')).toContainText('28.500.000');
  await expect(decideDialog.getByTestId('cert-decide-over-contract-warning')).toHaveCount(0);
  await decideDialog
    .getByTestId('cert-decide-notes')
    .fill('Xác nhận khối lượng đợt 1 đúng nhật ký hiện trường.');
  await decideDialog.getByTestId('cert-decide-submit').click();
  await expect(decideDialog).toBeHidden();

  // Verify updated KPI strip, locked & expense badges, hidden edit/decide/delete buttons
  await expect(page.getByTestId('subcontracts-kpi-certified')).toContainText('30.000.000');
  await expect(page.getByTestId('subcontracts-kpi-retention')).toContainText('1.500.000');
  await expect(page.getByTestId('subcontracts-kpi-net-payable')).toContainText('28.500.000');
  await expect(page.getByTestId('subcontracts-kpi-remaining')).toContainText('20.000.000');
  await expect(cert1Card.locator('[data-testid^="cert-locked-badge-"]')).toBeVisible();
  await expect(cert1Card.locator('[data-testid^="cert-expense-badge-"]')).toBeVisible();
  await expect(cert1Card.locator('[data-testid^="cert-edit-btn-"]')).toHaveCount(0);
  await expect(cert1Card.locator('[data-testid^="cert-decide-btn-"]')).toHaveCount(0);
  await expect(cert1Card.locator('[data-testid^="cert-delete-btn-"]')).toHaveCount(0);
  await expect(page.getByTestId('subcontract-delete-btn')).toHaveCount(0);

  // 8) Create Certificate #2 (25,000,000 VND -> cumulative 55M > 50M contract) to verify over-contract guardrail
  await page.getByTestId('subcontract-add-cert-btn').click();
  await waitOpacitySettled(certDialog);
  await certDialog.getByTestId('cert-form-claimed').fill('25000000');
  await certDialog.getByTestId('cert-form-certified').fill('25000000');
  await certDialog
    .getByTestId('cert-form-work-summary')
    .fill('Đợt 2: phát sinh thêm hệ thống đèn dự phòng hành lang.');
  await certDialog.getByTestId('cert-form-submit').click();
  await expect(certDialog).toBeHidden();

  const cert2Card = page.locator('[data-testid^="subcontract-cert-card-"]', {
    hasText: 'Đợt 2: phát sinh thêm hệ thống đèn dự phòng',
  });
  await expect(cert2Card).toBeVisible();

  // 8b) Wave 40B Slice 3 (#12480): Click-only @Vy payment certificate audit inside advisorSlot
  await expect(page.getByTestId('subcontracts-advisor-slot')).toBeVisible();
  await expect(page.getByTestId('project-subcontracts-vy-card')).toBeVisible();
  await expect(page.getByTestId('subcontracts-vy-surface')).toHaveCount(0);
  await page.getByTestId('subcontracts-vy-advise-btn').click();
  await expect(page.getByTestId('subcontracts-vy-surface')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('subcontracts-vy-human-approval-notice')).toBeVisible();
  await expect(page.getByTestId('subcontracts-vy-findings')).toContainText('SC-001');
  const firstApplyBtn = page.locator('[data-testid^="subcontracts-vy-apply-btn-"]').first();
  if ((await firstApplyBtn.count()) > 0) {
    await firstApplyBtn.click();
    await expect(page.getByTestId('subcontracts-vy-action-notice')).toBeVisible({ timeout: 15_000 });
  }

  await cert2Card.locator('[data-testid^="cert-decide-btn-"]').click();
  await waitOpacitySettled(decideDialog);

  await expect(decideDialog.getByTestId('cert-decide-over-contract-warning')).toBeVisible();
  await expect(decideDialog.getByTestId('cert-decide-submit')).toBeDisabled();
  await decideDialog.getByTestId('cert-decide-allow-over-contract').click();
  await expect(decideDialog.getByTestId('cert-decide-submit')).toBeEnabled();
  await decideDialog.getByTestId('cert-decide-submit').click();
  await expect(decideDialog).toBeHidden();

  await expect(page.getByTestId('subcontracts-kpi-certified')).toContainText('55.000.000');
  await expect(page.getByTestId('subcontracts-kpi-remaining')).toContainText('-5.000.000');

  // 9) Non-manager org member never sees subcontracts tab and deep-link redirects safely
  const memberPage = await signInColleague(browser, slug, newEmail('proj-w40b-member'), 'member');
  const memberConsoleErrors: string[] = [];
  memberPage.on('console', (msg) => {
    if (msg.type() === 'error') memberConsoleErrors.push(msg.text());
  });
  try {
    await memberPage.goto(projectPath);
    await memberPage.waitForLoadState('networkidle');
    await memberPage.getByTestId('project-tabs-more-trigger').click();
    await expect(memberPage.getByTestId('view-toggle-subcontracts')).toHaveCount(0);

    // Direct deep-link to ?view=subcontracts must fall back cleanly without mounting subcontracts panel
    await memberPage.goto(`${projectPath}?view=subcontracts`);
    await memberPage.waitForLoadState('networkidle');
    await expect(memberPage.getByTestId('project-subcontracts-panel')).toHaveCount(0);
    await expect(memberPage).not.toHaveURL(/[?&]view=subcontracts\b/);
    expect(memberConsoleErrors).toEqual([]);
  } finally {
    await memberPage.close();
  }

  // 10) Desktop (1680x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow audit
  const subcontractsUrl = `${projectPath}?view=subcontracts`;
  const problems: string[] = [];
  problems.push(
    ...(await auditScreen(page, subcontractsUrl, 'light', 'subcontracts-desktop', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, subcontractsUrl, 'dark', 'subcontracts-desktop', {
      wcagInclude: 'main',
    })),
  );

  await page.setViewportSize({ width: 375, height: 812 });
  problems.push(
    ...(await auditScreen(page, subcontractsUrl, 'light', 'subcontracts-mobile-375', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, subcontractsUrl, 'dark', 'subcontracts-mobile-375', {
      wcagInclude: 'main',
    })),
  );

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
