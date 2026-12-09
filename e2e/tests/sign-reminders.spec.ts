// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 11b (#6520):
 * 1. Org-level reminder cadence settings (/o/$slug/sign/settings): bounds validation, save + reload persistence,
 *    and reset to defaults.
 * 2. Per-envelope cadence editor, send envelope, signer progress badge (0/4), and audit timeline label
 *    (`reminder_schedule_updated`).
 * 3. Vy Smart Remind dialog: AI-off manual send, AI-on draft_invite + Apply flow, and 429 rate-limit error display.
 * 4. Mobile 375x812 viewport zero horizontal overflow and >= 44px touch targets.
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Reminder E2E'];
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
  await page.goto(`/o/${slug}/settings/apps`);
  const signSwitch = page.getByTestId('org-app-sign').getByRole('switch');
  await expect(signSwitch).toBeVisible({ timeout: 20_000 });
  if (!(await signSwitch.isChecked())) {
    await signSwitch.click();
  }
  await expect(signSwitch).toBeChecked();
}

test('eSign Slice 11b: org reminder settings, per-envelope cadence, Vy Smart Remind, timeline & mobile 44px (#6520)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-remind-owner');
  const signerEmail = newEmail('esign-remind-signer');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Reminders');
  await enableSignApp(page, slug);

  await test.step('configure org reminder cadence settings, validate bounds, persist across reload, and reset', async () => {
    await page.goto(`/o/${slug}/sign/settings`);
    await page.getByTestId('sign-settings-tab-reminders').click();
    const card = page.getByTestId('sign-reminder-settings-card');
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('sign-reminder-enabled-badge')).toContainText('Đang tắt (mặc định)');
    await expect(page.getByTestId('sign-reminder-first-days-input')).toHaveValue('3');

    // Out-of-bounds validation triggers inline error without network request.
    await page.getByTestId('sign-reminder-first-days-input').fill('31');
    await page.getByTestId('sign-reminder-save-btn').click();
    await expect(page.getByTestId('sign-reminder-validation-error')).toBeVisible();

    await page.getByTestId('sign-reminder-enabled-checkbox').click();
    await page.getByTestId('sign-reminder-first-days-input').fill('2');
    await page.getByTestId('sign-reminder-repeat-days-input').fill('4');
    await page.getByTestId('sign-reminder-max-count-input').fill('5');
    await page.getByTestId('sign-reminder-note-input').fill('Vui long hoan tat ky som giup chung toi.');

    const savePromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/reminderSettings/save') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-reminder-save-btn').click();
    expect((await savePromise).status()).toBe(200);
    await expect(page.getByTestId('sign-reminder-enabled-badge')).toContainText('Đang bật nhắc tự động');

    await page.reload();
    await page.getByTestId('sign-settings-tab-reminders').click();
    await expect(page.getByTestId('sign-reminder-first-days-input')).toHaveValue('2');
    await expect(page.getByTestId('sign-reminder-repeat-days-input')).toHaveValue('4');
    await expect(page.getByTestId('sign-reminder-max-count-input')).toHaveValue('5');
    await expect(page.getByTestId('sign-reminder-note-input')).toHaveValue('Vui long hoan tat ky som giup chung toi.');

    await page.getByTestId('sign-reminder-reset-btn').click();
    const resetPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/reminderSettings/reset') && res.request().method() === 'POST',
    );
    await page.getByRole('dialog').getByRole('button', { name: 'Khôi phục mặc định' }).click();
    expect((await resetPromise).status()).toBe(200);
    await expect(page.getByTestId('sign-reminder-enabled-badge')).toContainText('Đang tắt (mặc định)');
    await expect(page.getByTestId('sign-reminder-first-days-input')).toHaveValue('3');
  });

  let envelopeUrl = '';
  let signerId = '';

  await test.step('create envelope, edit per-envelope cadence, send, and verify progress + timeline labels', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-nhac-ky.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['HOP DONG DICH VU', 'Ben A: Cong ty E2E', 'Ben B: Doi tac']),
    });
    await page.locator('#sign-new-title').fill(`Ho so Nhac Ky ${Date.now()}`);
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`));
    envelopeUrl = page.url();

    await expect.poll(
      async () => {
        const ok = await page.getByText('PDF đạt chuẩn', { exact: true }).isVisible();
        if (!ok) await page.reload();
        return ok;
      },
      { message: 'PDF inspect status to pass', timeout: 60_000, intervals: [1500, 2500, 3500] },
    ).toBe(true);

    const form = page.getByTestId('add-signer-form');
    await form.locator('#signer-name').fill('Doi tac Email');
    await form.locator('#signer-email').fill(signerEmail);
    await form.locator('#signer-delivery').selectOption('email');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Doi tac Email');

    const firstRow = page.locator('[data-testid^="signer-row-"]').first();
    const testIdAttr = await firstRow.getAttribute('data-testid');
    signerId = (testIdAttr ?? '').replace('signer-row-', '');
    expect(signerId.length).toBeGreaterThan(0);

    await page.getByTestId('palette-add-signature').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);
    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    // Update per-envelope cadence while in draft.
    await page.getByTestId('sign-detail-tab-actions').click();
    await expect(page.getByTestId('sign-envelope-cadence-card')).toBeVisible();
    await page.getByTestId('env-cadence-enabled-checkbox').click();
    await page.getByTestId('env-cadence-first-days-input').fill('1');
    await page.getByTestId('env-cadence-repeat-days-input').fill('2');
    await page.getByTestId('env-cadence-max-count-input').fill('4');
    await page.getByTestId('env-cadence-note-input').fill('Ghi chu nhac ky rieng cho ho so nay.');

    const cadencePromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/reminder_schedule_set') && res.request().method() === 'POST',
    );
    await page.getByTestId('env-cadence-save-btn').click();
    expect((await cadencePromise).status()).toBe(200);
    await expect(page.getByTestId('env-cadence-status-badge')).toContainText('Mỗi 2 ngày');

    // Send envelope.
    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

    // Progress badge and timeline label for reminder_schedule_updated are visible.
    await page.getByTestId('sign-detail-tab-documents').click();
    await expect(page.getByTestId(`signer-auto-remind-progress-${signerId}`)).toContainText('0/4');
    await page.getByTestId('sign-detail-tab-audit').click();
    await expect(page.getByTestId('sign-event-label-reminder_schedule_updated').first()).toContainText(
      'Đã cập nhật lịch nhắc tự động',
    );
  });

  await test.step('exercise Vy Smart Remind dialog (AI-off send, 429 cooldown, and AI-on draft Apply)', async () => {
    await page.getByTestId('sign-smart-remind-open-btn').click();
    const dialog = page.getByTestId('sign-smart-remind-dialog');
    await expect(dialog).toBeVisible();

    const vyBtn = page.getByTestId('sign-smart-remind-vy-btn');
    await expect(vyBtn).toHaveAttribute('aria-disabled', 'true');
    await expect(vyBtn).toHaveAttribute('data-ai-blocked', 'off');

    await page.getByTestId('smart-remind-subject-input').fill('Nhac ky hop dong gap');
    await page.getByTestId('smart-remind-message-input').fill('Vui long hoan tat ky tai lieu trong hom nay.');

    const remindPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/remind') && res.request().method() === 'POST',
    );
    await page.getByTestId('smart-remind-submit-btn').click();
    expect((await remindPromise).status()).toBe(200);
    await expect(dialog).toHaveCount(0);

    // Enable AI meter in browser route to test Vy draft_invite Apply + 429 rate-limit feedback.
    await page.route('**/api/rpc/ai/meter', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            aiOn: true,
            state: 'ok',
            percent: 12,
            scope: null,
            resetAt: '2027-01-01T00:00:00.000Z',
          },
        }),
      });
    });

    await page.reload();
    await page.getByTestId('sign-smart-remind-open-btn').click();
    await expect(page.getByTestId('sign-smart-remind-dialog')).toBeVisible();
    await expect(page.getByTestId('sign-smart-remind-vy-btn')).not.toHaveAttribute('aria-disabled', 'true');

    const draftPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/ai/draft_invite') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-smart-remind-vy-btn').click();
    expect((await draftPromise).status()).toBe(200);

    await expect(page.getByTestId('sign-smart-remind-vy-proposal')).toBeVisible();
    const proposedSubject = (await page.getByTestId('sign-smart-remind-vy-subject').innerText()).trim();
    const proposedMessage = (await page.getByTestId('sign-smart-remind-vy-message').innerText()).trim();
    expect(proposedSubject.length).toBeGreaterThan(0);
    expect(proposedMessage.length).toBeGreaterThan(0);

    await page.getByTestId('sign-smart-remind-vy-apply-btn').click();
    await expect(page.getByTestId('smart-remind-subject-input')).toHaveValue(proposedSubject);
    await expect(page.getByTestId('smart-remind-message-input')).toHaveValue(proposedMessage);

    // Second manual remind within 5m triggers server 429 rate-limit error rendered cleanly inside dialog.
    const rateLimitPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/remind') && res.request().method() === 'POST',
    );
    await page.getByTestId('smart-remind-submit-btn').click();
    expect((await rateLimitPromise).status()).toBe(429);
    await expect(page.getByTestId('smart-remind-error')).toBeVisible();
    await page.getByTestId('smart-remind-cancel-btn').click();
  });

  await test.step('verify 375x812 mobile viewport zero horizontal overflow and >= 44px touch targets', async () => {
    const storageState = await page.context().storageState();
    const mobileCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
      storageState,
    });
    const mobilePage = await mobileCtx.newPage();
    try {
      await mobilePage.goto(`/o/${slug}/sign/settings`);
      await mobilePage.getByTestId('sign-settings-tab-reminders').click();
      await expect(mobilePage.getByTestId('sign-reminder-settings-card')).toBeVisible({ timeout: 20_000 });
      await assertMinTouchHeight(mobilePage.getByTestId('sign-reminder-save-btn'));
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.goto(envelopeUrl);
      await mobilePage.getByTestId('sign-detail-tab-actions').click();
      await expect(mobilePage.getByTestId('sign-envelope-cadence-card')).toBeVisible({ timeout: 20_000 });
      await assertMinTouchHeight(mobilePage.getByTestId('env-cadence-save-btn'));
      await assertMinTouchHeight(mobilePage.getByTestId('sign-smart-remind-open-btn'));
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.getByTestId('sign-smart-remind-open-btn').click();
      await expect(mobilePage.getByTestId('sign-smart-remind-dialog')).toBeVisible();
      await assertMinTouchHeight(mobilePage.getByTestId('sign-smart-remind-vy-btn'));
      await assertMinTouchHeight(mobilePage.getByTestId('smart-remind-submit-btn'));
      await assertNoHorizontalOverflow(mobilePage);
    } finally {
      await mobileCtx.close();
    }
  });
});
