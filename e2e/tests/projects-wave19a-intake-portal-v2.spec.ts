// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 19A Slice 3 (#8703, Refs #8697):
//   - Intake Forms v2: Custom Questions Builder -> Create -> Standalone Policy Note -> In-Place Edit (same token)
//   - Public Intake Form (/-/intake/:token): custom question validation & submission -> Triage customAnswers display
//   - Public Client Portal v2 (/-/portal/:token): Milestone Progress Overview Strip, milestone filter chips,
//     and per-deliverable Latest Client Verdict badge
//   - Desktop & 360px mobile light/dark WCAG 2.2 AA & zero-overflow audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditPublicPage(page: Page, url: string, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.goto(url);
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${label} ${theme}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label} ${theme}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(
      `${label} ${theme}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

test('Wave 19A Slice 3: Intake Forms v2 custom builder/edit/triage + Portal milestone progress & verdict badges + WCAG 2.2 AA (#8703)', async ({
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

  await signInNewUser(page, newEmail('proj-w19a-s3'));
  const slug = await createOrg(page, 'Portal Intake W19A Co');

  // 1) Create a project with 2 milestones and 2 milestone-linked deliverable tasks (1 done, 1 todo)
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Portal Intake 19A');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('project-milestones-button')).toBeVisible();
  await page.getByTestId('project-milestones-button').click();
  const msDialog = page.getByTestId('project-milestones-dialog');
  await expect(msDialog).toBeVisible();
  await msDialog.getByTestId('project-milestone-name-input').fill('Giai đoạn 1: Thiết kế');
  await msDialog.getByRole('textbox', { name: 'Ngày mục tiêu (tùy chọn)' }).fill('15/06/2027');
  await msDialog.getByTestId('project-milestone-create-submit').click();
  await expect(msDialog.getByText('Giai đoạn 1: Thiết kế')).toBeVisible({ timeout: 10_000 });

  await msDialog.getByTestId('project-milestone-name-input').fill('Giai đoạn 2: Ra mắt');
  await msDialog.getByTestId('project-milestone-create-submit').click();
  await expect(msDialog.getByText('Giai đoạn 2: Ra mắt')).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Escape');
  await expect(msDialog).toBeHidden();

  // Task 2 (todo) -> Milestone 2 (created first from onboarding canvas so Board columns render)
  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Cấu hình tên miền & SSL');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  const card2 = page.locator('[data-testid="project-board"] [data-testid="project-task-card"]', {
    hasText: 'Cấu hình tên miền & SSL',
  });
  await expect(card2).toBeVisible();
  await card2.getByRole('button', { name: 'Sửa Cấu hình tên miền & SSL', exact: true }).click();
  const editDialog2 = page.getByRole('dialog');
  await editDialog2.getByTestId('edit-task-milestone-select').selectOption({ label: 'Giai đoạn 2: Ra mắt' });
  await editDialog2.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
  await expect(editDialog2).toBeHidden();

  // Task 1 (done) -> Milestone 1
  await page.getByTestId('quick-add-done').click();
  const quickAddDone = page.getByTestId('quick-add-form-done');
  await quickAddDone.getByLabel('Tên việc').fill('Thiết kế giao diện trang chủ');
  await quickAddDone.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(quickAddDone).toBeHidden();

  const card1 = page.locator('[data-testid="project-board"] [data-testid="project-task-card"]', {
    hasText: 'Thiết kế giao diện trang chủ',
  });
  await expect(card1).toBeVisible();
  await card1.getByRole('button', { name: 'Sửa Thiết kế giao diện trang chủ', exact: true }).click();
  const editDialog1 = page.getByRole('dialog');
  await editDialog1.getByTestId('edit-task-milestone-select').selectOption({ label: 'Giai đoạn 1: Thiết kế' });
  await editDialog1.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
  await expect(editDialog1).toBeHidden();

  // 2) Open Portal tab: create Intake Form with custom questions -> verify standalone policy note -> edit in place
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-portal')).toBeVisible();
  await page.getByTestId('view-toggle-portal').click();
  await expect(page.getByTestId('project-portal-panel')).toBeVisible();

  await page.getByTestId('portal-manage-intake-btn').click();
  const intakeDialog = page.getByTestId('project-intake-forms-dialog');
  await expect(intakeDialog).toBeVisible();

  await intakeDialog.getByTestId('intake-form-title-input').fill('Biểu mẫu yêu cầu thiết kế 19A');
  await intakeDialog.getByTestId('intake-create-custom-add-btn').click();
  await intakeDialog.getByTestId('intake-create-custom-label-0').fill('Trang đích cần chỉnh sửa');
  await intakeDialog.getByTestId('intake-create-custom-type-0').selectOption('url');
  await intakeDialog.getByTestId('intake-create-custom-required-0').click();

  await intakeDialog.getByTestId('intake-create-custom-add-btn').click();
  await intakeDialog.getByTestId('intake-create-custom-label-1').fill('Loại yêu cầu');
  await intakeDialog.getByTestId('intake-create-custom-type-1').selectOption('select');
  await intakeDialog.getByTestId('intake-create-custom-option-1-0').fill('Bổ sung nội dung');
  await intakeDialog.getByTestId('intake-create-custom-option-1-1').fill('Sửa giao diện');

  await intakeDialog.getByTestId('intake-create-submit-btn').click();
  await expect(intakeDialog.getByTestId('intake-created-url-banner')).toBeVisible();

  const intakeUrl = await intakeDialog.getByTestId('intake-created-url-input').inputValue();
  expect(intakeUrl).toContain('/-/intake/');
  await expect(intakeDialog.getByTestId('intake-standalone-policy-note')).toBeVisible();
  await expect(intakeDialog.getByTestId('intake-created-embed-input')).toHaveCount(0);
  await expect(intakeDialog.getByTestId('intake-created-copy-embed-btn')).toHaveCount(0);
  await expect(intakeDialog.locator('[data-testid^="intake-form-copy-embed-"]')).toHaveCount(0);

  // Edit the newly created intake form in place (token MUST stay valid!)
  await intakeDialog.locator('[data-testid^="intake-form-edit-"]').first().click();
  const editIntakeDialog = page.getByTestId('intake-edit-dialog');
  await expect(editIntakeDialog).toBeVisible();
  await editIntakeDialog.getByTestId('intake-edit-title-input').fill('Biểu mẫu yêu cầu thiết kế 19A (Cập nhật)');
  await editIntakeDialog.getByTestId('intake-edit-custom-add-btn').click();
  await editIntakeDialog.getByTestId('intake-edit-custom-label-2').fill('Ngày mong muốn bàn giao');
  await editIntakeDialog.getByTestId('intake-edit-custom-type-2').selectOption('date');
  await editIntakeDialog.getByTestId('intake-edit-submit-btn').click();
  await expect(editIntakeDialog).toBeHidden();
  await expect(intakeDialog.getByTestId('intake-forms-list')).toContainText('Biểu mẫu yêu cầu thiết kế 19A (Cập nhật)');
  await expect(intakeDialog.getByTestId('intake-forms-list')).toContainText('3 câu hỏi tùy chỉnh');
  await page.keyboard.press('Escape');
  await expect(intakeDialog).toBeHidden();

  // 3) Create Client Portal link with feedback enabled and allowlist both milestone tasks
  await page.getByTestId('portal-create-link-btn').click();
  await page.getByTestId('portal-create-label').fill('Cổng tiến độ 19A');
  await page.getByTestId('portal-create-feedback-toggle').click();
  await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
  await expect(page.getByTestId('portal-one-time-url')).toBeVisible();
  const portalUrl = await page.getByTestId('portal-one-time-url').inputValue();
  expect(portalUrl).toContain('/-/portal/');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('portal-one-time-url')).toBeHidden();

  await page.getByTestId('portal-add-task-select').selectOption({ label: 'Thiết kế giao diện trang chủ' });
  await page.getByTestId('portal-add-task-btn').click();
  await expect(page.getByTestId('portal-allowlist-items')).toContainText('Thiết kế giao diện trang chủ');

  await page.getByTestId('portal-add-task-select').selectOption({ label: 'Cấu hình tên miền & SSL' });
  await page.getByTestId('portal-add-task-btn').click();
  await expect(page.getByTestId('portal-allowlist-items')).toContainText('Cấu hình tên miền & SSL');

  // 4) Unauthenticated public context: test updated Intake Form + Client Portal Milestone Progress & Verdict Badge
  const publicContext = await browser.newContext({ viewport: { width: 1680, height: 900 } });
  const publicPage = await publicContext.newPage();
  try {
    // 4a) Public Intake Form (same token after in-place edit)
    await publicPage.goto(intakeUrl);
    await expect(publicPage.getByTestId('public-intake-title')).toContainText('Biểu mẫu yêu cầu thiết kế 19A (Cập nhật)');
    await expect(publicPage.getByTestId('public-intake-custom-questions')).toBeVisible();

    await publicPage.getByTestId('public-intake-title-input').fill('Chỉnh sửa banner đầu trang');
    await publicPage.getByTestId('public-intake-custom-input-trang_dich_can_chinh_sua').fill('not-a-valid-url');
    await publicPage.getByTestId('public-intake-submit-btn').click();
    await expect(publicPage.getByTestId('public-intake-custom-error-trang_dich_can_chinh_sua')).toBeVisible();

    await publicPage.getByTestId('public-intake-custom-input-trang_dich_can_chinh_sua').fill('https://ludy.vn/landing-v2');
    await publicPage.getByTestId('public-intake-custom-input-loai_yeu_cau').selectOption('Sửa giao diện');
    await publicPage.getByTestId('public-intake-custom-input-ngay_mong_muon_ban_giao').fill('2027-06-20');
    await publicPage.getByTestId('public-intake-name-input').fill('Anh Hoàng');
    await publicPage.getByTestId('public-intake-submit-btn').click();
    await expect(publicPage.getByTestId('public-intake-receipt')).toBeVisible();

    // 4b) Public Client Portal: Milestone Progress Overview Strip + filter chips + Latest Client Verdict badge
    await publicPage.goto(portalUrl);
    const milestonesSection = publicPage.getByTestId('client-portal-milestones-section');
    await expect(milestonesSection).toBeVisible();
    await expect(milestonesSection).toContainText('Giai đoạn 1: Thiết kế');
    await expect(milestonesSection).toContainText('Giai đoạn 2: Ra mắt');
    await expect(milestonesSection.getByRole('progressbar')).toHaveCount(2);

    // Filter deliverables by Milestone 1
    const chipMs1 = publicPage.locator('[data-testid^="portal-milestone-chip-"]', {
      hasText: 'Giai đoạn 1: Thiết kế',
    });
    await chipMs1.click();
    await expect(publicPage.getByText('Thiết kế giao diện trang chủ').first()).toBeVisible();
    await expect(publicPage.locator('[data-testid^="portal-task-card-"]', { hasText: 'Cấu hình tên miền & SSL' })).toHaveCount(0);

    // Reset filter to All milestones
    await publicPage.getByTestId('portal-milestone-chip-all').click();
    await expect(publicPage.locator('[data-testid^="portal-task-card-"]', { hasText: 'Cấu hình tên miền & SSL' })).toHaveCount(1);

    // Submit client approval verdict on Task 1 and verify Latest Client Verdict badge on card
    await publicPage.getByTestId('portal-feedback-deliverable').selectOption({ label: 'Thiết kế giao diện trang chủ' });
    await publicPage.getByTestId('portal-feedback-verdict').selectOption('approved');
    await publicPage.getByTestId('portal-feedback-author').fill('Chị Mai');
    await publicPage.getByTestId('portal-feedback-body').fill('Giao diện đạt yêu cầu, đồng ý nghiệm thu.');
    await publicPage.getByTestId('portal-feedback-submit-btn').click();
    await expect(publicPage.getByTestId('portal-feedback-success')).toBeVisible();

    const task1Card = publicPage.locator('[data-testid^="portal-task-card-"]', {
      hasText: 'Thiết kế giao diện trang chủ',
    });
    await expect(task1Card.locator('[data-testid^="portal-task-verdict-"]')).toContainText('Khách đã duyệt');

    // 4c) Desktop & 360px mobile light/dark WCAG 2.2 AA & zero-overflow audit on both public pages
    const problems: string[] = [];
    for (const [label, vp] of [
      ['desktop', { width: 1680, height: 900 }],
      ['mobile-360', { width: 360, height: 800 }],
    ] as const) {
      await publicPage.setViewportSize(vp);
      for (const theme of ['light', 'dark'] as const) {
        problems.push(...(await auditPublicPage(publicPage, intakeUrl, theme, `intake-v2-${label}`)));
        problems.push(...(await auditPublicPage(publicPage, portalUrl, theme, `portal-v2-${label}`)));
      }
    }
    expect(problems).toEqual([]);
  } finally {
    await publicContext.close();
  }

  // 5) Back in authenticated workspace: verify customAnswers appear cleanly in Triage inbox
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-triage')).toBeVisible();
  await page.getByTestId('view-toggle-triage').click();
  await expect(page.getByTestId('project-triage-panel')).toBeVisible();
  await expect(page.getByTestId('triage-list')).toContainText('Chỉnh sửa banner đầu trang');

  const customAnswersBox = page.getByTestId('triage-custom-answers');
  await expect(customAnswersBox).toBeVisible();
  await expect(customAnswersBox).toContainText('Trang đích cần chỉnh sửa');
  await expect(customAnswersBox).toContainText('Sửa giao diện');
  const safeLink = customAnswersBox.getByTestId('triage-custom-answer-link-trang_dich_can_chinh_sua');
  await expect(safeLink).toHaveAttribute('href', 'https://ludy.vn/landing-v2');
  await expect(safeLink).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(safeLink).toHaveAttribute('target', '_blank');

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
