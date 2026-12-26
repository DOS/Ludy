// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 43B Slice 2:
//   - Manager/owner creates project and opens "Thiết bị & Công cụ" tab (?view=equipment)
//   - Verifies reserved advisorSlot (`equipment-advisor-slot`) is attached (zero auto AI calls)
//   - Creates an equipment asset in the org catalog with VND daily rental rate
//   - Checks out the asset to the project with custodian & expected return date
//   - Uploads a verified PNG condition photo (`checkout`), previews in lightbox, closes with Escape
//   - Edits active checkout note
//   - Returns checkout via Return dialog: verifies `recordExpense` unchecked by default, checks decimal.js
//     rental preview, checks `recordExpense`, submits return, verifies KPI returned count & expense badge
//   - Creates second checkout and cancels it
//   - Non-manager colleague visits `?view=equipment`, verifies read-only UI and redacted rental rates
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

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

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

test('Wave 43B Slice 2 E2E: equipment catalog, check-out, condition photo, return expense handoff, RBAC & WCAG audit', async ({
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

  await signInNewUser(page, newEmail('proj-w43b-mgr'));
  const slug = await createOrg(page, 'Xây dựng Thiết bị W43B');

  // 1) Create a project
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Công trình MEP W43B');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;

  // 2) Open "Thiết bị & Công cụ" via More tabs dropdown
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-equipment')).toBeVisible();
  await page.getByTestId('view-toggle-equipment').click();

  await expect(page.getByTestId('project-equipment-panel')).toBeVisible();
  await expect(page.getByTestId('equipment-kpi-strip')).toBeVisible();
  await expect(page.getByTestId('equipment-advisor-slot')).toBeAttached();
  await expect(page.getByTestId('project-equipment-vy-card')).toBeVisible();
  await expect(page.getByTestId('equipment-vy-idle-hint')).toBeVisible();
  await expect(page.getByTestId('equipment-vy-surface')).toHaveCount(0);

  // 3) Create an equipment asset in the org catalog
  await page.getByTestId('equipment-asset-create-btn').click();
  const assetDialog = page.getByTestId('equipment-asset-form-dialog');
  await waitOpacitySettled(assetDialog);
  await assetDialog.getByTestId('equipment-asset-form-name').fill('Máy cắt sắt Makita 2414NB');
  await assetDialog.getByTestId('equipment-asset-form-category').selectOption('power_tool');
  await assetDialog.getByTestId('equipment-asset-form-ownership').selectOption('rented');
  await assetDialog.getByTestId('equipment-asset-form-rate').fill('250000');
  await assetDialog.getByTestId('equipment-asset-form-vendor').fill('Điện máy Tiến Đạt');
  await assetDialog.getByTestId('equipment-asset-form-submit').click();
  await expect(assetDialog).toBeHidden();

  await expect(page.getByTestId('equipment-asset-detail-title')).toContainText(
    'Máy cắt sắt Makita 2414NB',
  );

  // 4) Check out the asset to this project from Catalog CTA
  await page.getByTestId('equipment-asset-checkout-cta').click();
  const checkoutDialog = page.getByTestId('equipment-checkout-create-dialog');
  await waitOpacitySettled(checkoutDialog);
  await checkoutDialog.getByTestId('equipment-checkout-form-custodian').fill('Tổ trưởng Hùng');
  await checkoutDialog.getByTestId('equipment-checkout-form-expected-return').fill('2099-12-31');
  await checkoutDialog.getByTestId('equipment-checkout-form-note').fill('Giao kèm 2 lưỡi cắt mới');
  await checkoutDialog.getByTestId('equipment-checkout-form-submit').click();
  await expect(checkoutDialog).toBeHidden();

  await expect(page.getByTestId('equipment-checkout-detail-title')).toContainText(
    'Máy cắt sắt Makita 2414NB',
  );
  await expect(page.getByTestId('equipment-kpi-active')).toContainText('1');

  // 5) Upload a condition photo (`checkout`) and preview in lightbox
  await page.getByTestId('equipment-photo-file-input').setInputFiles({
    name: 'makita-checkout.png',
    mimeType: 'image/png',
    buffer: TINY_PNG_BUFFER,
  });
  await page.getByTestId('equipment-photo-kind-select').selectOption('checkout');
  await page.getByTestId('equipment-photo-caption-input').fill('Ảnh bàn giao máy cắt');
  await page.getByTestId('equipment-photo-upload-btn').click();

  await expect(page.getByTestId('equipment-photos-grid')).toBeVisible({ timeout: 15_000 });
  const firstPreviewBtn = page.locator('[data-testid^="equipment-photo-preview-btn-"]').first();
  await firstPreviewBtn.click();
  const lightbox = page.getByTestId('equipment-photo-lightbox');
  await waitOpacitySettled(lightbox);
  await expect(lightbox).toContainText('makita-checkout.png');
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();

  // 6) Edit active checkout note
  await page.getByTestId('equipment-checkout-edit-btn').click();
  const editDialog = page.getByTestId('equipment-checkout-edit-dialog');
  await waitOpacitySettled(editDialog);
  await editDialog
    .getByTestId('equipment-checkout-form-note')
    .fill('Đã bổ sung thêm kính bảo hộ');
  await editDialog.getByTestId('equipment-checkout-form-submit').click();
  await expect(editDialog).toBeHidden();

  // 7) Return checkout with human-confirmed expense handoff
  await page.getByTestId('equipment-checkout-return-btn').click();
  const returnDialog = page.getByTestId('equipment-return-dialog');
  await waitOpacitySettled(returnDialog);
  const recordExpenseCheckbox = returnDialog.getByTestId('equipment-return-record-expense');
  await expect(recordExpenseCheckbox).not.toBeChecked();
  await returnDialog.getByTestId('equipment-return-days').fill('2');
  await expect(returnDialog.getByTestId('equipment-return-rental-total')).toContainText('500.000');
  await recordExpenseCheckbox.click();
  await expect(recordExpenseCheckbox).toBeChecked();
  await returnDialog.getByTestId('equipment-return-note').fill('Máy hoạt động bình thường');
  await returnDialog.getByTestId('equipment-return-submit').click();
  await expect(returnDialog).toBeHidden();

  await expect(page.getByTestId('equipment-kpi-returned')).toContainText('1');
  await expect(page.getByTestId('equipment-kpi-rental-spend')).toContainText('500.000');
  await expect(page.getByTestId('equipment-expense-linked-badge')).toBeVisible();

  // 8) Create a second checkout and cancel it
  await page.getByTestId('equipment-checkout-create-btn').click();
  await waitOpacitySettled(checkoutDialog);
  await checkoutDialog.getByTestId('equipment-checkout-form-custodian').fill('Kỹ sư Nam');
  await checkoutDialog.getByTestId('equipment-checkout-form-submit').click();
  await expect(checkoutDialog).toBeHidden();
  await expect(page.getByTestId('equipment-kpi-active')).toContainText('1');

  await page.getByTestId('equipment-checkout-cancel-btn').click();
  const cancelDialog = page.getByTestId('equipment-cancel-dialog');
  await waitOpacitySettled(cancelDialog);
  await cancelDialog.getByTestId('equipment-cancel-reason').fill('Đổi lịch thi công');
  await cancelDialog.getByTestId('equipment-cancel-confirm-btn').click();
  await expect(cancelDialog).toBeHidden();
  await expect(page.getByTestId('equipment-kpi-active')).toContainText('0');

  // 8b) Wave 43B S3: Click-only @Vy Equipment Advisor smoke (manager analyze + proposal apply)
  // Checkout 1 returned without a return photo -> triggers missing_return_photo finding + proposal
  await expect(page.getByTestId('equipment-vy-surface')).toHaveCount(0);
  await page.getByTestId('equipment-vy-advise-btn').click();
  await expect(page.getByTestId('equipment-vy-surface')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('equipment-vy-human-approval-notice')).toBeVisible();
  await expect(page.getByTestId('equipment-vy-findings')).toBeVisible();
  const firstApplyBtn = page.locator('[data-testid^="equipment-vy-apply-btn-"]').first();
  if ((await firstApplyBtn.count()) > 0) {
    await firstApplyBtn.click();
    await expect(page.getByTestId('equipment-vy-action-notice')).toBeVisible({ timeout: 15_000 });
  }

  // 9) Non-manager colleague RBAC & rate redaction check (including click-only advisor)
  const memberPage = await signInColleague(browser, slug, newEmail('proj-w43b-member'), 'member');
  const memberConsoleErrors: string[] = [];
  memberPage.on('console', (msg) => {
    if (msg.type() === 'error') memberConsoleErrors.push(msg.text());
  });
  try {
    await memberPage.goto(`${projectPath}?view=equipment`);
    await memberPage.waitForLoadState('networkidle');
    await expect(memberPage.getByTestId('project-equipment-panel')).toBeVisible();
    await expect(memberPage.getByTestId('equipment-checkouts-readonly-notice')).toBeVisible();
    await expect(memberPage.getByTestId('equipment-checkout-create-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('equipment-asset-create-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('equipment-checkout-return-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('equipment-kpi-rental-spend')).not.toContainText('500.000');

    await expect(memberPage.getByTestId('project-equipment-vy-card')).toBeVisible();
    await expect(memberPage.getByTestId('equipment-vy-surface')).toHaveCount(0);
    await memberPage.getByTestId('equipment-vy-advise-btn').click();
    await expect(memberPage.getByTestId('equipment-vy-surface')).toBeVisible({ timeout: 15_000 });
    await expect(memberPage.getByTestId('equipment-vy-rental-redacted-notice')).toBeVisible();
    await expect(memberPage.locator('[data-testid^="equipment-vy-apply-btn-"]')).toHaveCount(0);
    expect(memberConsoleErrors).toEqual([]);
  } finally {
    await memberPage.close();
  }

  // 10) Desktop (1680x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow audit
  const equipmentUrl = `${projectPath}?view=equipment`;
  const problems: string[] = [];
  problems.push(
    ...(await auditScreen(page, equipmentUrl, 'light', 'equipment-desktop', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, equipmentUrl, 'dark', 'equipment-desktop', {
      wcagInclude: 'main',
    })),
  );

  await page.setViewportSize({ width: 375, height: 812 });
  problems.push(
    ...(await auditScreen(page, equipmentUrl, 'light', 'equipment-mobile-375', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, equipmentUrl, 'dark', 'equipment-mobile-375', {
      wcagInclude: 'main',
    })),
  );

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
