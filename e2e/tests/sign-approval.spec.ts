// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openSettingsTab } from '../lib/settings.ts';
import { nextTotp } from '../lib/totp.ts';

/**
 * Playwright E2E coverage for eSign Slice 9b (#6347):
 * (a) OPC 0-approver direct send with zero extra friction;
 * (b) SME 2-step sequential flow: configure -> request -> lock edits -> request changes (empty note rejected)
 *     -> edit -> re-submit round 2 -> step 1 & step 2 approve -> 1-click Send now;
 * (c) Template default approvers propagation + autoSend/bulkSend disabled notice;
 * (d) AI-off <AiActionButton aiModule="sign"> pre-click aria-disabled + deterministic readiness facts;
 * (e) Keyboard/ARIA (aria-live, role="alert") and mobile 375x812 >= 44px touch targets.
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Approval E2E'];
  const commands = [
    'BT',
    '/F1 11 Tf',
    '50 780 Td',
    '14 TL',
    ...safeLines.map((line) => `(${escapePdfLiteral(line)}) Tj T*`),
    'ET',
  ].join('\n');

  const streamLength = Buffer.byteLength(commands, 'latin1');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    `5 0 obj\n<< /Length ${streamLength} >>\nstream\n${commands}\nendstream\nendobj\n`,
  ];

  const header = '%PDF-1.4\n';
  const chunks: string[] = [header];
  let offset = Buffer.byteLength(header, 'latin1');
  const offsets: number[] = [];

  for (const obj of objects) {
    offsets.push(offset);
    chunks.push(obj);
    offset += Buffer.byteLength(obj, 'latin1');
  }

  const xrefOffset = offset;
  const xrefRows = offsets.map((pos) => `${String(pos).padStart(10, '0')} 00000 n \n`).join('');
  chunks.push(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xrefRows}` +
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return Buffer.from(chunks.join(''), 'latin1');
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

async function assertMinTouchHeight(locator: Locator, minHeight = 44): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await expect(locator).toBeVisible();
  await expect
    .poll(async () => (await locator.boundingBox())?.height ?? 0, { timeout: 5_000 })
    .toBeGreaterThanOrEqual(minHeight);
}

async function enableSignApp(page: Page, slug: string): Promise<void> {
  await page.goto(`/${slug}/settings/apps`);
  const signSwitch = page.getByTestId('org-app-sign').getByRole('switch');
  await expect(signSwitch).toBeVisible({ timeout: 20_000 });
  if (!(await signSwitch.isChecked())) {
    await signSwitch.click();
  }
  await expect(signSwitch).toBeChecked();
  const doneButton = page.getByTestId('apps-hub-manage-done');
  if (await doneButton.isVisible()) {
    await doneButton.click();
    await expect(page.getByTestId('apps-hub-manage-drawer')).toBeHidden();
  }
}

async function createPdfDraftWithSignerAndSignature(
  page: Page,
  slug: string,
  title: string,
  signerEmail: string,
): Promise<string> {
  await page.goto(`/${slug}/sign/envelopes`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: 'hop-dong-approval-e2e.pdf',
    mimeType: 'application/pdf',
    buffer: createTextPdfBytes([
      'HOP DONG DICH VU TU VAN',
      'Gia tri hop dong: 120.000.000 VND',
      'Thoi han thanh toan: trong vong 15 ngay ke tu ngay nghiem thu.',
    ]),
  });
  await page.locator('#sign-new-title').fill(title);
  await page.getByTestId('sign-create-submit-btn').click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/[^/]+$`));

  await expect.poll(
    async () => {
      const ok = await page.getByText('PDF đạt chuẩn', { exact: true }).isVisible();
      if (!ok) await page.reload();
      return ok;
    },
    { message: 'PDF inspect status to pass', timeout: 60_000, intervals: [1500, 2500, 3500] },
  ).toBe(true);

  const form = page.getByTestId('add-signer-form');
  await form.locator('#signer-name').fill('Khách hàng E2E');
  await form.locator('#signer-email').fill(signerEmail);
  await form.locator('#signer-delivery').selectOption('link');
  await form.getByRole('button', { name: 'Thêm người nhận' }).click();
  await expect(page.getByTestId('signer-list')).toContainText('Khách hàng E2E');

  await page.getByTestId('palette-add-signature').click();
  await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);
  await page.getByTestId('sign-save-fields-btn').click();
  await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

  return page.url();
}

test('eSign Slice 9b: OPC direct send, SME 2-step sequential approval, template defaults, AI-off brief, and mobile 44px (#6347)', async ({
  page,
  browser,
}) => {
  test.setTimeout(360_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-app-owner');
  const approver1Email = newEmail('esign-app-rev1');
  const approver2Email = newEmail('esign-app-rev2');
  const externalSignerEmail = newEmail('esign-app-ext');

  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Approval');
  await enableSignApp(page, slug);
  const origin = new URL(page.url()).origin;

  const inviteLinks: string[] = [];

  await test.step('invite 2 internal approvers to the organization', async () => {
    await page.getByTestId('rail-settings-link').click();
    await openSettingsTab(page, 'security');
    await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
    const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
    await page.getByLabel('Mã xác thực').fill((await nextTotp(secret)).code);
    await page.getByRole('button', { name: 'Xác nhận' }).click();
    await expect(page.getByText('Đang bật')).toBeVisible();

    await openSettingsTab(page, 'members');
    for (const memberEmail of [approver1Email, approver2Email]) {
      await page.getByRole('button', { name: 'Mời thành viên' }).click();
      await page.getByPlaceholder('email@congty.vn').fill(memberEmail);
      await page.getByRole('button', { name: 'Mời', exact: true }).click();
      const created = page.getByRole('status').filter({ hasText: `Đã tạo lời mời cho ${memberEmail}` });
      const link = (await created.getByText(/\/-\/invite#/).textContent())?.trim() ?? '';
      expect(link).toMatch(/\/-\/invite#/);
      inviteLinks.push(link);
      await created.getByRole('button', { name: 'Đóng' }).click();
    }
  });

  const approver1Context = await browser.newContext({ baseURL: origin });
  const approver1Page = await approver1Context.newPage();
  const approver2Context = await browser.newContext({ baseURL: origin });
  const approver2Page = await approver2Context.newPage();

  try {
    await test.step('approvers accept org invites', async () => {
      await signInNewUser(approver1Page, approver1Email);
      await approver1Page.goto(inviteLinks[0]!);
      await approver1Page.getByRole('button', { name: 'Chấp nhận lời mời' }).click();
      await expect(approver1Page).toHaveURL(new RegExp(`/${slug}/vy$`));

      await signInNewUser(approver2Page, approver2Email);
      await approver2Page.goto(inviteLinks[1]!);
      await approver2Page.getByRole('button', { name: 'Chấp nhận lời mời' }).click();
      await expect(approver2Page).toHaveURL(new RegExp(`/${slug}/vy$`));
    });

    await test.step('(a) OPC 0-approver direct send has zero extra friction', async () => {
      await createPdfDraftWithSignerAndSignature(
        page,
        slug,
        `OPC Direct Send ${Date.now()}`,
        externalSignerEmail,
      );
      await expect(page.getByTestId('sign-approval-collapsed-bar')).toBeVisible();
      await expect(page.getByTestId('sign-send-open-btn')).toBeEnabled();

      await page.getByTestId('sign-send-open-btn').click();
      const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
      await expect(confirmDialog).toBeVisible();
      await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
      await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    });

    const smeTitle = `SME Sequential Approval ${Date.now()}`;
    const smeEnvelopeUrl = await test.step('(b) SME 2-step sequential flow: configure -> request -> changes requested -> edit -> round 2 approve -> 1-click send', async () => {
      const url = await createPdfDraftWithSignerAndSignature(page, slug, smeTitle, externalSignerEmail);

      await page.getByTestId('sign-approval-configure-open-btn').click();
      await expect(page.getByTestId('sign-approval-card')).toBeVisible();
      await expect(page.getByTestId('sign-approval-deterministic-facts')).toBeVisible();

      // (d) Verify AI-off <AiActionButton aiModule="sign"> pre-click aria-disabled and deterministic facts parity.
      const vyBriefBtn = page.getByTestId('sign-approval-vy-brief-btn');
      await expect(vyBriefBtn).toHaveAttribute('aria-disabled', 'true');
      await expect(vyBriefBtn).toHaveAttribute('data-ai-blocked', 'off');

      await page.getByTestId('sign-approval-mode-select').selectOption('sequential');
      const memberSelect = page.getByTestId('sign-approval-member-select');
      const approver1Option = await memberSelect
        .locator('option')
        .evaluateAll((opts, email) => opts.find((o) => o.textContent?.includes(email))?.getAttribute('value') ?? '', approver1Email);
      expect(approver1Option).toBeTruthy();
      await memberSelect.selectOption(approver1Option);
      await page.getByTestId('sign-approval-add-btn').click();

      const approver2Option = await memberSelect
        .locator('option')
        .evaluateAll((opts, email) => opts.find((o) => o.textContent?.includes(email))?.getAttribute('value') ?? '', approver2Email);
      expect(approver2Option).toBeTruthy();
      await memberSelect.selectOption(approver2Option);
      await page.getByTestId('sign-approval-add-btn').click();

      await expect(page.getByTestId('sign-approval-configured-row-0')).toContainText(approver1Email);
      await expect(page.getByTestId('sign-approval-configured-row-1')).toContainText(approver2Email);

      const reqPromise = page.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/envelope/approval/request') && res.request().method() === 'POST',
      );
      await page.getByTestId('sign-approval-request-btn').click();
      expect((await reqPromise).status()).toBe(200);

      await expect(page.getByTestId('sign-approval-status-banner')).toContainText('Đang chờ duyệt nội bộ');
      // Draft editing controls are locked while pending.
      await expect(page.getByTestId('add-signer-form')).toHaveCount(0);
      await expect(page.getByTestId('field-palette')).toHaveCount(0);
      await expect(page.getByTestId('sign-send-open-btn')).toHaveCount(0);

      return url;
    });

    const smeEnvelopeId = smeEnvelopeUrl.split('/').pop() ?? '';

    await test.step('approver 1 sees Approvals tab badge and requests changes with required note', async () => {
      await approver1Page.goto(`/${slug}/sign/envelopes`);
      await approver1Page.getByTestId('sign-tab-approvals').click();
      await expect(approver1Page.getByTestId(`sign-envelope-approval-badge-${smeEnvelopeId}`)).toContainText('Chờ bạn duyệt');

      await approver1Page.goto(smeEnvelopeUrl);
      await expect(approver1Page.getByTestId('sign-approval-decision-bar')).toBeVisible({ timeout: 20_000 });
      await expect(approver1Page.getByTestId('sign-approval-live-region')).toHaveAttribute('aria-live', 'polite');

      // Mobile viewport touch targets check on approver decision controls.
      await approver1Page.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(approver1Page);
      await assertMinTouchHeight(approver1Page.getByTestId('sign-approval-approve-btn'));
      await assertMinTouchHeight(approver1Page.getByTestId('sign-approval-request-changes-btn'));
      await assertMinTouchHeight(approver1Page.getByTestId('sign-approval-vy-brief-btn'));
      await approver1Page.setViewportSize({ width: 1366, height: 768 });

      await approver1Page.getByTestId('sign-approval-request-changes-btn').click();
      const changesDialog = approver1Page.getByTestId('sign-approval-changes-dialog');
      await expect(changesDialog).toBeVisible();

      // Empty note is rejected with accessible role="alert".
      await approver1Page.getByTestId('sign-approval-changes-confirm-btn').click();
      await expect(approver1Page.getByTestId('sign-approval-changes-note-error')).toHaveAttribute('role', 'alert');

      await approver1Page.getByTestId('sign-approval-changes-note-input').fill('Cần bổ sung điều khoản phạt vi phạm.');
      const decidePromise = approver1Page.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/envelope/approval/decide') && res.request().method() === 'POST',
      );
      await approver1Page.getByTestId('sign-approval-changes-confirm-btn').click();
      expect((await decidePromise).status()).toBe(200);
      await expect(approver1Page.getByTestId('sign-approval-status-badge')).toHaveText('Yêu cầu chỉnh sửa');
    });

    await test.step('creator edits draft and re-submits round 2 -> approver 1 & 2 approve -> 1-click send', async () => {
      await page.reload();
      await expect(page.getByTestId('sign-approval-status-banner')).toContainText('Người duyệt yêu cầu chỉnh sửa');
      await expect(page.getByTestId('sign-approval-timeline')).toContainText('Cần bổ sung điều khoản phạt vi phạm.');

      await page.locator('#env-title-input').fill(`${smeTitle} v2`);
      await page.getByTestId('env-save-metadata-btn').click();
      await expect(page.getByRole('heading', { name: `${smeTitle} v2` })).toBeVisible();

      const resubmitBtn = page.getByTestId('sign-approval-header-request-btn');
      await expect(resubmitBtn).toContainText('Gửi duyệt lại');
      const req2Promise = page.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/envelope/approval/request') && res.request().method() === 'POST',
      );
      await resubmitBtn.click();
      expect((await req2Promise).status()).toBe(200);
      await expect(page.getByTestId('sign-approval-round-badge')).toHaveText('Vòng 2');

      // Approver 1 approves round 2.
      await approver1Page.reload();
      await expect(approver1Page.getByTestId('sign-approval-decision-bar')).toBeVisible({ timeout: 20_000 });
      await approver1Page.getByTestId('sign-approval-approve-btn').click();
      await approver1Page.getByTestId('sign-approval-approve-note-input').fill('Đã kiểm tra bản v2.');
      const app1Promise = approver1Page.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/envelope/approval/decide') && res.request().method() === 'POST',
      );
      await approver1Page.getByTestId('sign-approval-approve-confirm-btn').click();
      expect((await app1Promise).status()).toBe(200);

      // Approver 2 approves round 2.
      await approver2Page.goto(smeEnvelopeUrl);
      await expect(approver2Page.getByTestId('sign-approval-decision-bar')).toBeVisible({ timeout: 20_000 });
      await approver2Page.getByTestId('sign-approval-approve-btn').click();
      const app2Promise = approver2Page.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/envelope/approval/decide') && res.request().method() === 'POST',
      );
      await approver2Page.getByTestId('sign-approval-approve-confirm-btn').click();
      expect((await app2Promise).status()).toBe(200);

      // Creator reloads and sends in 1 click.
      await page.reload();
      await expect(page.getByTestId('sign-approval-status-banner')).toContainText('Đã hoàn tất duyệt nội bộ');
      await expect(page.getByTestId('sign-approval-header-reopen-btn')).toBeVisible();
      const sendNowBtn = page.getByTestId('sign-send-now-approved-btn');
      await expect(sendNowBtn).toBeVisible();
      const sendPromise = page.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/envelope/send') && res.request().method() === 'POST',
      );
      await sendNowBtn.click();
      expect((await sendPromise).status()).toBe(200);
      await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    });

    await test.step('(c) template default approvers propagate to instantiated drafts and block autoSend/bulkSend', async () => {
      await page.goto(`/${slug}/sign/templates`);
      await page.getByTestId('sign-tpl-new-btn').click();
      await page.locator('#sign-tpl-create-title').fill(`Mau Co Duyet Noi Bo ${Date.now()}`);
      await page.locator('#sign-tpl-create-file').setInputFiles({
        name: 'mau-approval-e2e.pdf',
        mimeType: 'application/pdf',
        buffer: createTextPdfBytes(['HOP DONG MAU CO DUYET NOI BO', 'Dieu khoan chung']),
      });
      await page.getByTestId('sign-tpl-create-submit-btn').click();
      await expect(page.getByText('Đang kiểm tra tệp PDF nguồn...')).toHaveCount(0, { timeout: 60_000 });
      await expect(page.getByTestId('sign-tpl-activate-btn')).toBeEnabled({ timeout: 30_000 });

      await page.getByTestId('sign-tpl-add-role-btn').click();
      await page.locator('#sign-tpl-role-label-0').fill('Đối tác ký');
      await page.getByTestId('sign-tpl-save-roles-btn').click();
      await expect(page.locator('#sign-tpl-active-role')).toBeVisible();

      await page.getByTestId('sign-tpl-add-field-signature').click();
      await page.getByTestId('sign-tpl-save-fields-btn').click();

      // Configure default approver on template.
      const tplApproverSelect = page.getByTestId('sign-tpl-approver-select');
      const approver1Opt = await tplApproverSelect
        .locator('option')
        .evaluateAll((opts, email) => opts.find((o) => o.textContent?.includes(email))?.getAttribute('value') ?? '', approver1Email);
      await tplApproverSelect.selectOption(approver1Opt);
      await page.getByTestId('sign-tpl-add-approver-btn').click();
      await expect(page.getByTestId('sign-tpl-approvers-autosend-notice')).toBeVisible();
      const saveTplApprovers = page.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/template/approvers_set') && res.request().method() === 'POST',
      );
      await page.getByTestId('sign-tpl-save-approvers-btn').click();
      expect((await saveTplApprovers).status()).toBe(200);

      await page.getByTestId('sign-tpl-activate-btn').click();
      await expect(page.getByTestId('sign-tpl-bulk-send-btn')).toHaveCount(0);

      // Instantiate draft from template -> autoSend disabled + default approver propagated.
      await page.getByTestId('sign-tpl-instantiate-btn').click();
      await expect(page.locator('#sign-tpl-inst-autosend')).toBeDisabled();
      await expect(page.getByTestId('sign-tpl-inst-autosend-blocked-hint')).toContainText('duyệt nội bộ');

      await page.locator('#sign-tpl-inst-name-r1').fill('Đối tác từ mẫu');
      await page.locator('#sign-tpl-inst-email-r1').fill(externalSignerEmail);
      await page.getByTestId('sign-tpl-inst-submit-btn').click();

      await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/[^/]+$`), { timeout: 20_000 });
      await expect(page.getByTestId('sign-approval-configured-row-0')).toContainText(approver1Email);
      await expect(page.getByTestId('sign-approval-header-request-btn')).toBeVisible();
    });
  } finally {
    await Promise.all([approver1Context.close(), approver2Context.close()]);
  }
});
