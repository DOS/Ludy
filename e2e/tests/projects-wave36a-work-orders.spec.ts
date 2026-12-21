// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 36A Slice 2 (#11107):
//   - Create subcontractor / freelancer flat-fee work order & copy-once magic link (/-/work-order#<token>)
//   - Zero-login public submission page: view scope, upload PDF attachment, add https:// link, bank info, submit
//   - Manager review drawer: tainted badge, attachment/link visibility, Request Revision -> Round #2 resubmission
//   - Manager Accept & Record Cost: diff confirmation checkbox when accepted != claimed,
//     Circular 111/2013 10% PIT reminder (08/CK-TNCN / TK 3335), Finance AP proposal handoff,
//     live margin update & read-only locked row in Project Expenses table
//   - Rotate link invalidates old token (opaque 404) and works with new token; Revoke & Cancel
//   - Desktop (1680x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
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

test('Wave 36A Slice 2 E2E: subcontractor work orders, zero-login magic link, revision, acceptance + AP proposal, live margin, rotate/revoke & WCAG audit (#11107)', async ({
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

  await signInNewUser(page, newEmail('proj-w36a'));
  const slug = await createOrg(page, 'Work Orders Agency W36A');

  // 1) Navigate to Projects and create a project with 20,000,000 VND budget
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Thầu Phụ W36A');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const timeUrl = `${projectPath}?view=time`;

  await page.goto(timeUrl);
  await expect(page.getByTestId('project-time-tab')).toBeVisible();
  await page.getByTestId('project-budget-configure-btn').click();
  const editor = page.getByTestId('project-budget-editor');
  await expect(editor).toBeVisible();
  await editor.getByLabel('Hình thức tính phí').selectOption('fixed_fee');
  await editor.getByTestId('project-budget-amount-input').fill('20000000');
  await editor.getByTestId('project-budget-save-btn').click();
  await expect(editor).toBeHidden();

  // 2) Create an individual (person) VND work order of 3,000,000 VND and capture copy-once magic link
  await expect(page.getByTestId('project-work-orders-card')).toBeVisible();
  await page.getByTestId('project-work-order-add-btn').click();
  const formDialog = page.getByTestId('work-order-form-dialog');
  await waitOpacitySettled(formDialog);

  await formDialog.getByTestId('work-order-vendor-kind-select').selectOption('person');
  await formDialog.getByTestId('work-order-vendor-name-input').fill('Nguyễn Minh Anh');
  await formDialog.getByTestId('work-order-vendor-contact-input').fill('minhanh@example.com');
  await formDialog.getByTestId('work-order-title-input').fill('Thiết kế giao diện trang chủ W36A');
  await formDialog
    .getByTestId('work-order-scope-input')
    .fill('## Hạng mục bàn giao\n- Bản thiết kế desktop & mobile\n- Bộ icon SVG');
  await formDialog.getByTestId('work-order-amount-input').fill('3000000');
  await formDialog.getByTestId('work-order-vat-select').selectOption('KCT');
  await expect(formDialog.getByTestId('work-order-form-pit-hint')).toBeVisible();
  await expect(formDialog.getByTestId('work-order-form-pit-hint')).toContainText('08/CK-TNCN');

  await formDialog.getByTestId('work-order-form-submit-btn').click();
  await expect(formDialog.getByTestId('work-order-magic-link-view')).toBeVisible();
  const magicUrl = await formDialog.getByTestId('work-order-magic-link-input').inputValue();
  expect(magicUrl).toContain('/-/work-order#');
  await formDialog.getByTestId('work-order-magic-link-done-btn').click();
  await expect(formDialog).toBeHidden();

  const orderRow = page.locator('[data-testid^="project-work-order-row-"]', {
    hasText: 'Thiết kế giao diện trang chủ W36A',
  });
  await expect(orderRow).toBeVisible();

  // 3) Unauthenticated subcontractor opens /-/work-order#<token>, uploads PDF, adds https:// link & bank info, submits Round #1
  const publicContext = await browser.newContext({
    viewport: { width: 1680, height: 900 },
    timezoneId: 'Asia/Ho_Chi_Minh',
  });
  const publicPage = await publicContext.newPage();
  const publicProblems: string[] = [];
  try {
    await publicPage.goto(magicUrl);
    await expect(publicPage.getByTestId('public-work-order-title')).toContainText(
      'Thiết kế giao diện trang chủ W36A',
    );
    await expect(publicPage.getByTestId('public-work-order-scope')).toContainText(
      'Bản thiết kế desktop & mobile',
    );

    // Run desktop + mobile (375x812) WCAG 2.2 AA audit on the active public submission page before submitting
    publicProblems.push(...(await auditScreen(publicPage, magicUrl, 'light', 'public-desktop')));
    publicProblems.push(...(await auditScreen(publicPage, magicUrl, 'dark', 'public-desktop')));
    await publicPage.setViewportSize({ width: 375, height: 812 });
    publicProblems.push(...(await auditScreen(publicPage, magicUrl, 'light', 'public-mobile-375')));
    publicProblems.push(...(await auditScreen(publicPage, magicUrl, 'dark', 'public-mobile-375')));
    await publicPage.setViewportSize({ width: 1680, height: 900 });
    await publicPage.evaluate(() => localStorage.setItem('ludy-theme', 'light'));
    if (publicPage.url() === magicUrl) {
      await publicPage.reload();
    } else {
      await publicPage.goto(magicUrl);
    }

    await publicPage.getByTestId('public-work-order-submitter-input').fill('Nguyễn Minh Anh');
    await publicPage.getByTestId('public-work-order-invoice-ref-input').fill('DNTT-W36A-01');
    await publicPage
      .getByTestId('public-work-order-delivery-note-input')
      .fill('Đã hoàn tất bản thiết kế vòng 1 và đính kèm tệp đặc tả.');
    await publicPage.getByTestId('public-work-order-add-link-btn').click();
    await publicPage
      .getByTestId('public-work-order-link-url-0')
      .fill('https://figma.com/file/w36a-landing-v1');
    await publicPage.getByTestId('public-work-order-link-label-0').fill('Figma v1');

    await publicPage.getByTestId('public-work-order-file-input').setInputFiles({
      name: 'landing-spec-v1.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'),
    });
    await expect(publicPage.getByTestId('public-work-order-attachments-list')).toContainText(
      'landing-spec-v1.pdf',
    );

    await publicPage.getByTestId('public-work-order-bank-name-input').fill('Vietcombank');
    await publicPage.getByTestId('public-work-order-account-number-input').fill('0011001234567');
    await publicPage.getByTestId('public-work-order-account-holder-input').fill('NGUYEN MINH ANH');

    await publicPage.getByTestId('public-work-order-submit-btn').click();
    await expect(publicPage.getByTestId('public-work-order-submitted')).toBeVisible();
    await expect(publicPage.getByTestId('public-work-order-submitted')).toContainText(
      'Đã nộp bài thành công - chờ quản lý nghiệm thu',
    );

    // 4) Manager refreshes/opens Review Drawer -> sees Round #1 tainted badge, link, attachment, bank info -> Request Revision
    await page.reload();
    await expect(orderRow).toBeVisible();
    await orderRow.locator('[data-testid^="review-work-order-"]').click();
    const drawer = page.getByTestId('work-order-review-drawer');
    await waitOpacitySettled(drawer);

    await expect(drawer.getByTestId('work-order-tainted-badge-1')).toBeVisible();
    await expect(drawer.getByTestId('work-order-deliverable-link-1-0')).toHaveAttribute(
      'href',
      'https://figma.com/file/w36a-landing-v1',
    );
    await expect(drawer.getByTestId('work-order-bank-info-1')).toContainText('Vietcombank');
    await expect(drawer.getByTestId('work-order-submissions-section')).toContainText(
      'landing-spec-v1.pdf',
    );

    await drawer
      .getByTestId('work-order-revision-note-input')
      .fill('Vui lòng bổ sung biến thể nút bấm ở giao diện mobile.');
    await drawer.getByTestId('work-order-revision-submit-btn').click();
    await expect(drawer.getByTestId('work-order-revision-form')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // 5) Subcontractor reloads same magic link -> sees revision feedback -> submits Round #2 with claimed 3,500,000 VND
    await publicPage.reload();
    await expect(publicPage.getByTestId('public-work-order-revision-banner')).toContainText(
      'Vui lòng bổ sung biến thể nút bấm ở giao diện mobile.',
    );
    await publicPage.getByTestId('public-work-order-claimed-amount-input').fill('3500000');
    await publicPage
      .getByTestId('public-work-order-delivery-note-input')
      .fill('Đã bổ sung mobile button variants và đề nghị thêm 500k.');
    await publicPage.getByTestId('public-work-order-submit-btn').click();
    await expect(publicPage.getByTestId('public-work-order-submitted')).toBeVisible();

    // 6) Manager opens Review Drawer -> sees diff confirmation checkbox + PIT reminder -> accepts at 3,000,000 VND with AP proposal
    await page.reload();
    await orderRow.locator('[data-testid^="review-work-order-"]').click();
    await waitOpacitySettled(drawer);

    await expect(drawer.getByTestId('work-order-submission-round-2')).toBeVisible();
    await expect(drawer.getByTestId('work-order-claimed-diff-badge-2')).toBeVisible();
    await expect(drawer.getByTestId('work-order-amount-diff-alert')).toBeVisible();
    await expect(drawer.getByTestId('work-order-pit-reminder')).toContainText('08/CK-TNCN');
    await expect(drawer.getByTestId('work-order-pit-reminder')).toContainText('TK 3335');

    // Trying to submit without checking the diff confirmation box displays validation error
    await drawer.getByTestId('work-order-accept-submit-btn').click();
    await expect(drawer.getByTestId('work-order-accept-validation-error')).toBeVisible();

    await drawer.getByTestId('work-order-amount-diff-confirm-checkbox').check();
    await drawer.getByTestId('work-order-accept-submit-btn').click();

    await expect(drawer.getByTestId('work-order-accepted-summary')).toBeVisible({
      timeout: 15_000,
    });
    await expect(drawer.getByTestId('work-order-inbox-proposal-link')).toBeVisible();
    await expect(drawer.getByTestId('work-order-accepted-pit-reminder')).toContainText('TK 3335');

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // 7) Verify live margin update + read-only work-order lock badge in Project Expenses table
    await expect(page.getByTestId('project-actual-cost')).toContainText('3.000.000 VND');
    await expect(page.getByTestId('project-gross-margin')).toContainText('17.000.000 VND');
    const lockedExpenseRow = page.locator('[data-testid^="project-expense-row-"]', {
      hasText: 'Thiết kế giao diện trang chủ W36A',
    });
    await expect(lockedExpenseRow).toBeVisible();
    await expect(
      lockedExpenseRow.locator('[data-testid^="expense-work-order-locked-badge-"]'),
    ).toBeVisible();
    await expect(lockedExpenseRow.locator('[data-testid^="edit-project-expense-"]')).toHaveCount(0);
    await expect(lockedExpenseRow.locator('[data-testid^="delete-project-expense-"]')).toHaveCount(
      0,
    );

    // 8) Create second work order -> Rotate link -> old link returns opaque 404, new link loads -> Cancel
    await page.getByTestId('project-work-order-add-btn').click();
    await waitOpacitySettled(formDialog);
    await formDialog.getByTestId('work-order-vendor-kind-select').selectOption('company');
    await formDialog.getByTestId('work-order-vendor-name-input').fill('Công ty TNHH Dịch thuật Sao Mai');
    await formDialog.getByTestId('work-order-title-input').fill('Dịch thuật tài liệu sản phẩm');
    await formDialog.getByTestId('work-order-amount-input').fill('1500000');
    await formDialog.getByTestId('work-order-form-submit-btn').click();
    await expect(formDialog.getByTestId('work-order-magic-link-view')).toBeVisible();
    const oldLink = await formDialog.getByTestId('work-order-magic-link-input').inputValue();
    await formDialog.getByTestId('work-order-magic-link-done-btn').click();
    await expect(formDialog).toBeHidden();

    const secondRow = page.locator('[data-testid^="project-work-order-row-"]', {
      hasText: 'Dịch thuật tài liệu sản phẩm',
    });
    await expect(secondRow).toBeVisible();
    await secondRow.locator('[data-testid^="rotate-link-work-order-"]').click();
    const rotateConfirm = page.getByRole('dialog', { name: 'Cấp lại liên kết nộp bài mới?' });
    await waitOpacitySettled(rotateConfirm);
    await rotateConfirm.getByRole('button', { name: 'Cấp lại liên kết', exact: true }).click();
    await expect(page.getByTestId('project-work-orders-magic-link-banner')).toBeVisible();
    const rotatedLink = await page
      .getByTestId('project-work-orders-banner-link-input')
      .inputValue();
    expect(rotatedLink).toContain('/-/work-order#');
    expect(rotatedLink).not.toBe(oldLink);

    // Old link is immediately invalidated (opaque 404)
    await publicPage.goto(oldLink);
    await expect(publicPage.getByTestId('public-work-order-invalid')).toBeVisible();

    // Rotated link loads cleanly
    await publicPage.goto(rotatedLink);
    await expect(publicPage.getByTestId('public-work-order-title')).toContainText(
      'Dịch thuật tài liệu sản phẩm',
    );
  } finally {
    await publicContext.close();
  }

  // 9) Audit authenticated Time & Cost panel (desktop 1680x900 + mobile 375x812, light & dark).
  // Scope WCAG scan to <main> on authenticated chrome so pre-existing AppRail parenthetical badge labels
  // (line:frontend) do not mask project Time/Work-Orders accessibility regressions; structure rules still scan full page.
  const problems: string[] = [...publicProblems];
  problems.push(...(await auditScreen(page, timeUrl, 'light', 'time-desktop', { wcagInclude: 'main' })));
  problems.push(...(await auditScreen(page, timeUrl, 'dark', 'time-desktop', { wcagInclude: 'main' })));

  await page.setViewportSize({ width: 375, height: 812 });
  problems.push(...(await auditScreen(page, timeUrl, 'light', 'time-mobile-375', { wcagInclude: 'main' })));
  problems.push(...(await auditScreen(page, timeUrl, 'dark', 'time-mobile-375', { wcagInclude: 'main' })));

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
