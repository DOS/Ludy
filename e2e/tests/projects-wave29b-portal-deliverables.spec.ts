// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 29B (Refs #10090):
//   - Portal safe branding (brand name, WCAG contrast warning/ok on hex accent, PNG logo upload, hide footer)
//   - Deliverable approval lifecycle (approvalRequired toggle, inline Approve / Request changes / Comment on /-/portal/:token,
//     approval summary bar counts, follow-up comment preserving approved verdict, approval filter pills)
//   - Embedded branded intake form inside Client Portal ("Gửi yêu cầu" tab) -> Triage source filter pill
//   - Client-safe @Vy reply drafter deterministic fallback (AI off) with tone toggle & 1-click prefill (never auto-sends)
//   - Resolution audit trail (resolve with note -> DB + audit_event -> reopen -> audit_event -> resolved filter)
//   - Desktop (1680px) & mobile (360x800) light/dark WCAG 2.2 AA & zero-overflow audit on public and admin views.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { sql } from '../lib/db.ts';
import { waitForMotionSettled } from '../lib/motion-settled.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

// Valid 1x1 blue PNG for portal brand logo upload verification (well under 64 KB cap).
const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test.use({ viewport: { width: 1680, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function auditPage(
  page: Page,
  url: string,
  theme: 'light' | 'dark',
  label: string,
  readyTestId: string,
): Promise<string[]> {
  if (page.url() === 'about:blank') {
    await page.goto(url);
  }
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId(readyTestId)).toBeVisible({ timeout: 15_000 });
  await waitForMotionSettled(page);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label} ${theme}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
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

test('Wave 29B E2E: Client Portal deliverable approval lifecycle, resolution audit trail, branded intake & AI-off @Vy reply drafter (#10090)', async ({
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

  await signInNewUser(page, newEmail('proj-w29b-portal'));
  const slug = await createOrg(page, 'Wave 29B Portal Agency');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Cổng Khách Hàng W29B');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const portalTabUrl = `${projectPath}?view=portal`;

  const taskApproveTitle = 'Thiết kế bộ nhận diện v1';
  const taskChangesTitle = 'Hoàn thiện trang đích v1';

  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await waitOpacitySettled(addDialog);
  await addDialog.getByTestId('project-header-add-task-title').fill(taskApproveTitle);
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  await page.getByTestId('quick-add-todo').click();
  const quickAddForm = page.getByTestId('quick-add-form-todo');
  await quickAddForm.getByLabel('Tên việc').fill(taskChangesTitle);
  await quickAddForm.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(quickAddForm).toBeHidden();

  let portalUrl = '';

  await test.step('Step 1: Configure active Intake Form, Portal Link, Branding & approvalRequired deliverables', async () => {
    await page.goto(portalTabUrl);
    await expect(page.getByTestId('project-portal-panel')).toBeVisible({ timeout: 15_000 });

    // Create active Intake Form so embedded branded intake tab ("Gửi yêu cầu") renders on the non-OTP Client Portal.
    await page.getByTestId('portal-manage-intake-btn').click();
    const intakeDialog = page.getByTestId('project-intake-forms-dialog');
    await waitOpacitySettled(intakeDialog);
    await intakeDialog.getByTestId('intake-form-title-input').fill('Biểu mẫu yêu cầu W29B');
    await intakeDialog.getByTestId('intake-create-custom-add-btn').click();
    await intakeDialog.getByTestId('intake-create-custom-label-0').fill('Link tham khảo');
    await intakeDialog.getByTestId('intake-create-custom-type-0').selectOption('url');
    await intakeDialog.getByTestId('intake-create-custom-required-0').click();
    await intakeDialog.getByTestId('intake-create-submit-btn').click();
    await expect(intakeDialog.getByTestId('intake-created-url-banner')).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(intakeDialog).toBeHidden();

    // Create non-OTP Client Portal link with feedback enabled.
    await page.getByTestId('portal-create-link-btn').click();
    await page.getByTestId('portal-create-label').fill('Cổng bàn giao W29B');
    await page.getByTestId('portal-create-feedback-toggle').click();
    await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
    await expect(page.getByTestId('portal-one-time-url')).toBeVisible({ timeout: 10_000 });
    portalUrl = await page.getByTestId('portal-one-time-url').inputValue();
    expect(portalUrl).toContain('/-/portal/');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portal-one-time-url')).toBeHidden();

    // Configure Portal Branding: verify WCAG low-contrast warning -> accessible hex -> PNG logo -> hide footer.
    const brandingForm = page.getByTestId('portal-branding-form');
    await expect(brandingForm).toBeVisible();
    await brandingForm.getByTestId('portal-brand-name-input').fill('Ludy Creative Studio');
    await brandingForm.getByTestId('portal-brand-accent-input').fill('#facc15');
    await expect(brandingForm.getByTestId('portal-brand-contrast-warning')).toBeVisible();
    await brandingForm.getByTestId('portal-brand-accent-input').fill('#1d4ed8');
    await expect(brandingForm.getByTestId('portal-brand-contrast-ok')).toBeVisible();
    await expect(brandingForm.getByTestId('portal-brand-accent-preview-stripe')).toBeVisible();

    await brandingForm.getByTestId('portal-brand-logo-file-input').setInputFiles({
      name: 'studio-logo.png',
      mimeType: 'image/png',
      buffer: TINY_PNG_BUFFER,
    });
    await expect(brandingForm.getByTestId('portal-brand-logo-preview')).toBeVisible({ timeout: 10_000 });
    await brandingForm.getByTestId('portal-brand-hide-footer-toggle').click();
    await brandingForm.getByTestId('portal-brand-save-btn').click();

    // Wait for persisted brand_name in DB before moving on.
    await expect
      .poll(() => {
        const rows = sql<{ brand_name: string | null; hide_brand_footer: boolean }>(
          `SELECT pl.brand_name, pl.hide_brand_footer
             FROM ludy_projects.portal_link pl
             JOIN ludy_kernel.tenant t ON t.org_id = pl.org_id
            WHERE t.slug = :'slug' AND pl.label = 'Cổng bàn giao W29B'`,
          { slug },
        );
        return rows[0]?.brand_name === 'Ludy Creative Studio' && rows[0]?.hide_brand_footer === true;
      })
      .toBe(true);

    // Allowlist both tasks with approvalRequired = true.
    for (const title of [taskApproveTitle, taskChangesTitle]) {
      await page.getByTestId('portal-add-task-select').selectOption({ label: title });
      const approvalToggle = page.getByTestId('portal-add-approval-required-toggle');
      if ((await approvalToggle.getAttribute('aria-checked')) !== 'true') {
        await approvalToggle.click();
      }
      await page.getByTestId('portal-add-task-btn').click();
      await expect(page.getByTestId('portal-allowlist-items')).toContainText(title, { timeout: 10_000 });
    }

    await expect(page.getByTestId('portal-admin-approval-progress')).toBeVisible();
    await expect(page.locator('[data-testid^="portal-task-approval-badge-"]')).toHaveCount(2);
  });

  await test.step('Step 2: Public Client Portal deliverable approval / request-changes lifecycle & branded intake', async () => {
    const publicContext = await browser.newContext({ viewport: { width: 1680, height: 900 } });
    const publicPage = await publicContext.newPage();
    publicPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[public] ${msg.text()}`);
    });
    publicPage.on('pageerror', (err) => pageErrors.push(`[public] ${String(err)}`));

    try {
      await publicPage.goto(portalUrl);
      await expect(publicPage.getByTestId('portal-brand-header')).toBeVisible({ timeout: 15_000 });
      await expect(publicPage.getByTestId('portal-brand-accent-stripe')).toBeVisible();
      await expect(publicPage.getByTestId('portal-brand-logo')).toBeVisible();
      await expect(publicPage.getByTestId('client-portal-org')).toContainText('Ludy Creative Studio');
      await expect(publicPage.getByTestId('portal-brand-approval-summary')).toBeVisible();
      await expect(publicPage.getByTestId('portal-approval-count-awaiting')).toContainText('2');

      // Deliverable 1: inline Approve (empty body auto-defaults) -> follow-up Comment preserves Approved verdict.
      const cardApprove = publicPage.locator('[data-testid^="portal-task-card-"]', { hasText: taskApproveTitle });
      await expect(cardApprove).toBeVisible();
      await expect(cardApprove.locator('[data-testid^="portal-task-awaiting-"]')).toBeVisible();
      await cardApprove.locator('[data-testid^="portal-deliverable-approve-btn-"]').click();
      await expect(cardApprove.locator('[data-testid^="portal-deliverable-composer-"]')).toBeVisible();
      await cardApprove.locator('[data-testid^="portal-deliverable-author-"]').fill('Chị Hương');
      await cardApprove.locator('[data-testid^="portal-deliverable-submit-btn-"]').click();
      await expect(cardApprove.locator('[data-testid^="portal-deliverable-feedback-success-"]')).toBeVisible({
        timeout: 10_000,
      });
      await expect(cardApprove.locator('[data-testid^="portal-task-verdict-"]')).toContainText('Khách đã duyệt');
      await expect(publicPage.getByTestId('portal-approval-count-approved')).toContainText('1');

      // Follow-up plain comment must NOT clobber the approved verdict.
      await cardApprove.locator('[data-testid^="portal-deliverable-comment-btn-"]').click();
      await cardApprove.locator('[data-testid^="portal-deliverable-author-"]').fill('Chị Hương');
      await cardApprove.locator('[data-testid^="portal-deliverable-body-"]').fill('Cảm ơn nhóm đã bàn giao đúng hẹn.');
      await cardApprove.locator('[data-testid^="portal-deliverable-submit-btn-"]').click();
      await expect(cardApprove.locator('[data-testid^="portal-deliverable-thread-"]')).toContainText(
        'Cảm ơn nhóm đã bàn giao đúng hẹn.',
      );
      await expect(cardApprove.locator('[data-testid^="portal-task-verdict-"]')).toContainText('Khách đã duyệt');

      // Deliverable 2: inline Request changes.
      const cardChanges = publicPage.locator('[data-testid^="portal-task-card-"]', { hasText: taskChangesTitle });
      await expect(cardChanges).toBeVisible();
      await cardChanges.locator('[data-testid^="portal-deliverable-changes-btn-"]').click();
      await cardChanges.locator('[data-testid^="portal-deliverable-author-"]').fill('Chị Hương');
      await cardChanges
        .locator('[data-testid^="portal-deliverable-body-"]')
        .fill('Cần chỉnh lại kích thước nút CTA và bổ sung bảng giá.');
      await cardChanges.locator('[data-testid^="portal-deliverable-submit-btn-"]').click();
      await expect(cardChanges.locator('[data-testid^="portal-task-verdict-"]')).toContainText(
        'Khách yêu cầu chỉnh sửa',
      );
      await expect(publicPage.getByTestId('portal-approval-count-changes')).toContainText('1');

      // Approval filter pills filter deliverables cleanly.
      await publicPage.getByTestId('portal-approval-filter-approved').click();
      await expect(publicPage.locator('[data-testid^="portal-task-card-"]')).toHaveCount(1);
      await expect(publicPage.locator('[data-testid^="portal-task-card-"]')).toContainText(taskApproveTitle);

      await publicPage.getByTestId('portal-approval-filter-changes_requested').click();
      await expect(publicPage.locator('[data-testid^="portal-task-card-"]')).toHaveCount(1);
      await expect(publicPage.locator('[data-testid^="portal-task-card-"]')).toContainText(taskChangesTitle);

      await publicPage.getByTestId('portal-approval-filter-all').click();
      await expect(publicPage.locator('[data-testid^="portal-task-card-"]')).toHaveCount(2);

      // Embedded Branded Intake tab ("Gửi yêu cầu") with brand stripe, logo, progressbar, and validation summary.
      await publicPage.getByTestId('client-portal-tab-request').click();
      const intakeSection = publicPage.getByTestId('client-portal-intake-section');
      await expect(intakeSection).toBeVisible({ timeout: 10_000 });
      await expect(intakeSection.getByTestId('portal-intake-brand-stripe')).toBeVisible();
      await expect(intakeSection.getByTestId('portal-intake-brand-header')).toContainText('Ludy Creative Studio');
      await expect(intakeSection.getByTestId('portal-intake-brand-logo')).toBeVisible();
      await expect(intakeSection.getByTestId('portal-intake-required-progress').getByRole('progressbar')).toBeVisible();

      // Trigger validation summary with empty required fields, then submit cleanly.
      await intakeSection.getByTestId('portal-intake-submit-btn').click();
      await expect(intakeSection.getByTestId('portal-intake-validation-summary')).toContainText('Link tham khảo');

      await intakeSection.getByTestId('portal-intake-title-input').fill('Bổ sung trang giới thiệu đội ngũ W29B');
      await intakeSection.getByTestId('portal-intake-custom-input-link_tham_khao').fill('https://ludy.vn/team');
      await intakeSection.getByTestId('portal-intake-name-input').fill('Chị Hương');
      await intakeSection.getByTestId('portal-intake-submit-btn').click();
      await expect(intakeSection.getByTestId('portal-intake-receipt')).toBeVisible({ timeout: 10_000 });

      // Public Client Portal desktop & 360px mobile light/dark WCAG 2.2 AA audit.
      const publicProblems: string[] = [];
      for (const [label, vp] of [
        ['desktop-public-portal-29b', { width: 1680, height: 900 }],
        ['mobile-360-public-portal-29b', { width: 360, height: 800 }],
      ] as const) {
        await publicPage.setViewportSize(vp);
        for (const theme of ['light', 'dark'] as const) {
          publicProblems.push(...(await auditPage(publicPage, portalUrl, theme, label, 'portal-brand-header')));
        }
      }
      expect(publicProblems, `Public portal WCAG/overflow issues:\n${publicProblems.join('\n')}`).toEqual([]);
    } finally {
      await publicContext.close();
    }
  });

  await test.step('Step 3: @Vy client-safe reply drafter (AI off deterministic fallback) & Resolution Audit Trail', async () => {
    await page.goto(portalTabUrl);
    await expect(page.getByTestId('project-portal-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('portal-admin-feedback-filters')).toBeVisible({ timeout: 15_000 });

    // Filter to changes_requested feedback so we target the exact revision feedback row deterministically.
    await page.getByTestId('portal-feedback-filter-changes_requested').click();
    const changesRow = page.locator('[data-testid^="portal-feedback-row-"]').first();
    await expect(changesRow).toBeVisible({ timeout: 10_000 });
    await expect(changesRow).toContainText('Cần chỉnh lại kích thước nút CTA');

    const rowTestId = await changesRow.getAttribute('data-testid');
    const changesFbId = rowTestId!.replace('portal-feedback-row-', '');
    expect(changesFbId).toBeTruthy();

    // @Vy client-safe reply drafter bar mounted inside portal-feedback-reply-slot.
    const vyBar = page.getByTestId(`portal-feedback-vy-reply-bar-${changesFbId}`);
    await expect(vyBar).toBeVisible({ timeout: 10_000 });
    await vyBar.getByTestId(`portal-feedback-vy-tone-concise-${changesFbId}`).click();
    await expect(vyBar.getByTestId(`portal-feedback-vy-tone-concise-${changesFbId}`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await vyBar.getByTestId(`portal-feedback-vy-draft-btn-${changesFbId}`).click();

    const draftCard = vyBar.getByTestId(`portal-feedback-vy-draft-card-${changesFbId}`);
    await expect(draftCard).toBeVisible({ timeout: 15_000 });
    await expect(draftCard.getByTestId(`portal-feedback-vy-source-badge-${changesFbId}`)).toContainText('AI tắt');
    await expect(draftCard.getByTestId(`portal-feedback-vy-fallback-notice-${changesFbId}`)).toBeVisible();

    const draftText = (await draftCard.getByTestId(`portal-feedback-vy-draft-text-${changesFbId}`).innerText()).trim();
    expect(draftText.length).toBeGreaterThan(20);
    // Client-safe deterministic template never echoes untrusted client feedback body verbatim.
    expect(draftText).not.toContain('kích thước nút CTA');

    // 1-click prefill fills the reply input without auto-sending.
    await draftCard.getByTestId(`portal-feedback-vy-apply-btn-${changesFbId}`).click();
    const replyInput = page.getByTestId(`portal-feedback-reply-input-${changesFbId}`);
    await expect(replyInput).toHaveValue(draftText);

    // Explicit human send persists team reply.
    await page.getByTestId(`portal-feedback-reply-btn-${changesFbId}`).click();
    await expect
      .poll(() => {
        const rows = sql<{ reply_count: number; reply_body: string | null }>(
          `SELECT reply_count, reply_body FROM ludy_projects.portal_feedback WHERE id = :'id'::uuid`,
          { id: changesFbId },
        );
        return (rows[0]?.reply_count ?? 0) >= 1 && (rows[0]?.reply_body ?? '').length > 0;
      })
      .toBe(true);

    // Resolution Audit Trail: Resolve with note -> verify UI + DB + audit_event -> Reopen -> verify audit_event -> Re-resolve.
    const resolutionNote = 'Đã cập nhật nút CTA và bổ sung bảng giá theo góp ý khách.';
    await page.getByTestId(`portal-feedback-resolve-open-${changesFbId}`).click();
    await expect(page.getByTestId(`portal-feedback-resolve-form-${changesFbId}`)).toBeVisible();
    await page.getByTestId(`portal-feedback-resolution-note-input-${changesFbId}`).fill(resolutionNote);
    await page.getByTestId(`portal-feedback-resolve-confirm-${changesFbId}`).click();

    await expect(page.getByTestId(`portal-feedback-resolved-badge-${changesFbId}`)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId(`portal-feedback-resolution-info-${changesFbId}`)).toContainText('Đã xử lý bởi');
    await expect(page.getByTestId(`portal-feedback-resolution-note-${changesFbId}`)).toContainText(resolutionNote);

    const resolveAudit = sql<{ command: string }>(
      `SELECT ae.command
         FROM ludy_kernel.audit_event ae
         JOIN ludy_kernel.tenant t ON t.org_id = ae.org_id
        WHERE t.slug = :'slug' AND ae.command = 'projects.portal.feedback.resolve'`,
      { slug },
    );
    expect(resolveAudit.length).toBeGreaterThanOrEqual(1);

    // Reopen feedback and confirm audit trail records reopen.
    await page.getByTestId(`portal-feedback-reopen-btn-${changesFbId}`).click();
    await expect(page.getByTestId(`portal-feedback-resolved-badge-${changesFbId}`)).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect
      .poll(() => {
        const rows = sql<{ command: string }>(
          `SELECT ae.command
             FROM ludy_kernel.audit_event ae
             JOIN ludy_kernel.tenant t ON t.org_id = ae.org_id
            WHERE t.slug = :'slug' AND ae.command = 'projects.portal.feedback.reopen'`,
          { slug },
        );
        return rows.length;
      })
      .toBeGreaterThanOrEqual(1);

    // Re-resolve and verify admin "Đã xử lý" filter displays the resolved item.
    await page.getByTestId(`portal-feedback-resolve-open-${changesFbId}`).click();
    await page.getByTestId(`portal-feedback-resolution-note-input-${changesFbId}`).fill('Đã nghiệm thu lần cuối.');
    await page.getByTestId(`portal-feedback-resolve-confirm-${changesFbId}`).click();
    await expect(page.getByTestId(`portal-feedback-resolved-badge-${changesFbId}`)).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('portal-feedback-filter-resolved').click();
    await expect(page.getByTestId(`portal-feedback-row-${changesFbId}`)).toBeVisible();
  });

  await test.step('Step 4: Branded intake submission appears under Triage intake source filter', async () => {
    await page.getByTestId('project-tabs-more-trigger').click();
    await expect(page.getByTestId('view-toggle-triage')).toBeVisible();
    await page.getByTestId('view-toggle-triage').click();
    await expect(page.getByTestId('project-triage-panel')).toBeVisible({ timeout: 15_000 });

    await expect(page.getByTestId('triage-channel-filter-chips')).toBeVisible();
    await page.getByTestId('triage-channel-filter-portal').click();
    await expect(page.getByTestId('triage-channel-filter-portal')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('triage-list')).toContainText('Bổ sung trang giới thiệu đội ngũ W29B');
  });

  await test.step('Step 5: Admin Portal tab desktop & 360px mobile light/dark WCAG 2.2 AA audit', async () => {
    const adminProblems: string[] = [];
    for (const [label, vp] of [
      ['desktop-admin-portal-29b', { width: 1680, height: 900 }],
      ['mobile-360-admin-portal-29b', { width: 360, height: 800 }],
    ] as const) {
      await page.setViewportSize(vp);
      for (const theme of ['light', 'dark'] as const) {
        adminProblems.push(...(await auditPage(page, portalTabUrl, theme, label, 'project-portal-panel')));
      }
    }
    expect(adminProblems, `Admin portal WCAG/overflow issues:\n${adminProblems.join('\n')}`).toEqual([]);
  });

  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
