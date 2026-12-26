// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Slice 23 (#7785):
// 1. Sender adds 1-click Checklist Pack ("Bộ CCCD & Bàn giao") + signature field, saves, sends.
// 2. Sender opens Required Document Checklist card and runs deterministic check (0/3 uploaded, MISSING_REQUIRED + copyable request).
// 3. Signer opens signing link on 375x812 mobile viewport, sees grouped Required Document Checklist card (0/3 -> 3/3),
//    44px touch targets, zero horizontal overflow, uploads attachments via preserved ceremony-attachment-* controls.
// 4. Sender refreshes and runs deterministic check again (3/3 uploaded, detects DUPLICATE_SHA256 when identical bytes uploaded).
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const VALID_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const VALID_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 23 Checklist E2E'];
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
}

test('eSign Slice 23: 1-click checklist pack, mobile 375px grouped capture card & deterministic completeness check (#7785)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-slice23-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Checklist');
  await enableSignApp(page, slug);

  let signingUrl = '';

  await test.step('sender adds 1-click CCCD & Handover checklist pack, sends, and checks missing items', async () => {
    await page.goto(`/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-ban-giao.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['HOP DONG BAN GIAO', 'Ben B: Nguyen Van Checklist']),
    });
    await page.locator('#sign-new-title').fill(`Ho so Checklist ${Date.now()}`);
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/[^/]+$`));

    await expect
      .poll(
        async () => {
          const ok = await page.getByText('PDF đạt chuẩn', { exact: true }).isVisible();
          if (!ok) await page.reload();
          return ok;
        },
        { message: 'PDF inspect status to pass', timeout: 60_000, intervals: [1500, 2500, 3500] },
      )
      .toBe(true);

    const form = page.getByTestId('add-signer-form');
    await form.locator('#signer-name').fill('Nguyen Van Checklist');
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van Checklist');

    // 1-click Checklist Pack ("Bộ CCCD & Bàn giao" -> 3 required attachments) + 1 signature field.
    await page.getByTestId('palette-add-checklist-pack-cccdHandover').click();
    await page.getByTestId('palette-add-signature').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(4);

    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    // Send envelope.
    const sendPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/send') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    expect((await sendPromise).status()).toBe(200);

    // Verify sender checklist card & deterministic check before signer uploads.
    await page.getByTestId('sign-detail-tab-actions').click();
    await expect(page.getByTestId('sign-attachment-checklist-card')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('sign-attachment-checklist-progress')).toContainText('0/3');
    await page.getByTestId('sign-attachment-checklist-deterministic-btn').click();
    await expect(page.getByTestId('sign-attachment-checklist-result')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('sign-attachment-checklist-finding-MISSING_REQUIRED').first()).toBeVisible();
    await expect(page.getByTestId('sign-attachment-checklist-copy-btn')).toBeVisible();

    // Read signing link for the signer.
    const linkInput = page.getByTestId('minted-zalo-links-card').locator('[data-slot="copy-field"] input').first();
    await expect(linkInput).toBeVisible({ timeout: 20_000 });
    signingUrl = await linkInput.inputValue();
    expect(signingUrl).toContain('/-/sign#');
  });

  await test.step('signer uploads all 3 required documents via grouped mobile 375px checklist card', async () => {
    const publicMobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const publicPage = await publicMobileCtx.newPage();
    try {
      await publicPage.goto(signingUrl);
      await expect(publicPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 25_000 });
      await assertNoHorizontalOverflow(publicPage);
      await expect(publicPage.getByTestId('ceremony-mobile-mode-toggle')).toBeVisible({ timeout: 15_000 });
      await publicPage.getByTestId('ceremony-mode-toggle-pdf').click();

      const checklistCard = publicPage.getByTestId('ceremony-attachment-checklist-card');
      await expect(checklistCard).toBeVisible();
      await expect(publicPage.getByTestId('ceremony-attachment-checklist-progress')).toContainText('0/3');

      const jumpBtn = publicPage.getByTestId('ceremony-attachment-jump-missing');
      await assertMinTouchHeight(jumpBtn);
      await jumpBtn.click();

      const fileInputs = publicPage.locator('[data-testid^="ceremony-attachment-input-"]');
      await expect(fileInputs).toHaveCount(3);

      // Upload identical image to slots 0 and 1 (to trigger deterministic DUPLICATE_SHA256) and distinct image to slot 2.
      await fileInputs.nth(0).setInputFiles({
        name: 'cccd-mat-truoc.png',
        mimeType: 'image/png',
        buffer: VALID_PNG_A,
      });
      await expect(publicPage.getByTestId('ceremony-attachment-checklist-progress')).toContainText('1/3', {
        timeout: 15_000,
      });

      await fileInputs.nth(1).setInputFiles({
        name: 'cccd-mat-sau.png',
        mimeType: 'image/png',
        buffer: VALID_PNG_A,
      });
      await expect(publicPage.getByTestId('ceremony-attachment-checklist-progress')).toContainText('2/3', {
        timeout: 15_000,
      });

      await fileInputs.nth(2).setInputFiles({
        name: 'hien-trang-ban-giao.png',
        mimeType: 'image/png',
        buffer: VALID_PNG_B,
      });
      await expect(publicPage.getByTestId('ceremony-attachment-checklist-progress')).toContainText('3/3', {
        timeout: 15_000,
      });
    } finally {
      await publicMobileCtx.close();
    }
  });

  await test.step('sender reloads and sees 3/3 uploaded plus deterministic duplicate SHA-256 warning', async () => {
    await page.reload();
    await page.getByTestId('sign-detail-tab-actions').click();
    await expect(page.getByTestId('sign-attachment-checklist-progress')).toContainText('3/3', { timeout: 15_000 });
    await page.getByTestId('sign-attachment-checklist-deterministic-btn').click();
    await expect(page.getByTestId('sign-attachment-checklist-finding-DUPLICATE_SHA256').first()).toBeVisible({
      timeout: 15_000,
    });
  });
});
