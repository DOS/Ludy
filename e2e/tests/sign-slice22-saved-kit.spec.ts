// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Slice 22 (#7784):
//   - Photo upload + client-side white-background cleanup for personal signature & red company stamp
//   - Deterministic clarity check (AI off) never blocking save
//   - 1-tap Saved Kit countersigning in ceremony without auto-submit
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.js';

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 22 E2E'];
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

test.describe('eSign Slice 22: Saved Kit Photo Cleanup & 1-Tap Countersign', () => {
  test('cleans uploaded signature & red stamp photos, runs AI-off clarity check, and applies 1-tap kit in ceremony', async ({
    page,
  }) => {
    const email = newEmail('esign-s22');
    await signInNewUser(page, email);
    const slug = await createOrg(page, 'E2E eSign S22');

    // Generate synthetic PNG photos (white paper + dark signature / red company stamp) inside the browser.
    const { sigPngBase64, stampPngBase64 } = await page.evaluate(() => {
      const makePng = (draw: (ctx: CanvasRenderingContext2D) => void): string => {
        const c = document.createElement('canvas');
        c.width = 320;
        c.height = 160;
        const ctx = c.getContext('2d')!;
        ctx.fillStyle = '#fafafa';
        ctx.fillRect(0, 0, c.width, c.height);
        draw(ctx);
        return c.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
      };

      const sig = makePng((ctx) => {
        ctx.strokeStyle = '#111827';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(40, 100);
        ctx.quadraticCurveTo(120, 30, 200, 95);
        ctx.lineTo(270, 65);
        ctx.stroke();
      });

      const stamp = makePng((ctx) => {
        ctx.strokeStyle = '#dc2626';
        ctx.fillStyle = '#dc2626';
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.ellipse(160, 80, 110, 56, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.font = 'bold 20px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('CONG TY E2E S22', 160, 80);
      });

      return { sigPngBase64: sig, stampPngBase64: stamp };
    });

    // 1. Upload & clean personal signature photo on /o/$slug/sign/settings.
    await page.goto(`/o/${slug}/sign/settings`);
    await page.getByTestId('sign-settings-tab-profiles').click();
    await expect(page.getByTestId('sign-settings-member-signatures-card')).toBeVisible({ timeout: 20_000 });

    await page.getByTestId('member-signature-edit-signature').click();
    await expect(page.getByTestId('signature-pad-dialog')).toBeVisible();
    await page.getByTestId('signature-pad-tab-upload').click();
    await page.getByTestId('signature-pad-upload-input').setInputFiles({
      name: 'signature-photo.png',
      mimeType: 'image/png',
      buffer: Buffer.from(sigPngBase64, 'base64'),
    });
    await expect(page.getByTestId('signature-pad-upload-preview')).toBeVisible({ timeout: 10_000 });

    const saveSigResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/member_signature/upsert') && res.request().method() === 'POST',
    );
    await page.getByTestId('signature-pad-apply').click();
    expect((await saveSigResp).status()).toBe(200);

    // Run deterministic clarity check (AI-off compatible) on the saved signature.
    const claritySigResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/member_signature/check_kit') && res.request().method() === 'POST',
    );
    await page.getByTestId('member-signature-clarity-basic-signature').click();
    expect((await claritySigResp).status()).toBe(200);
    await expect(page.getByTestId('clarity-check-result-signature')).toBeVisible();

    // 2. Upload & clean red company stamp photo, run AI-off clarity check, and save active stamp.
    await page.getByTestId('org-stamp-tab-upload').click();
    await page.getByTestId('org-stamp-name-input').fill('Con dau Cong ty S22');
    await page.getByTestId('org-stamp-file-input').setInputFiles({
      name: 'company-stamp-photo.png',
      mimeType: 'image/png',
      buffer: Buffer.from(stampPngBase64, 'base64'),
    });
    await expect(page.getByTestId('org-stamp-upload-preview')).toBeVisible({ timeout: 10_000 });

    const clarityStampResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/member_signature/check_kit') && res.request().method() === 'POST',
    );
    await page.getByTestId('org-stamp-clarity-basic-btn').click();
    expect((await clarityStampResp).status()).toBe(200);
    await expect(page.getByTestId('clarity-check-result-stamp_draft')).toBeVisible();

    const createStampResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/stamp/create') && res.request().method() === 'POST',
    );
    await page.getByTestId('org-stamp-submit-btn').click();
    expect((await createStampResp).status()).toBe(200);
    await expect(page.getByTestId('org-stamp-list')).toContainText('Con dau Cong ty S22');

    // 3. Create an envelope with signature + stamp fields, send it, and test 1-tap Saved Kit in ceremony.
    await page.goto(`/o/${slug}/sign/envelopes`);
    await expect(page.getByTestId('sign-new-envelope-btn')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'contract-s22.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes([
        'HOP DONG DICH VU SME',
        'Ben A: E2E eSign S22',
        'Ky ten va dong dau xac nhan ben duoi.',
      ]),
    });
    await page.locator('#sign-new-title').fill(`Hop dong 1-cham S22 ${Date.now()}`);
    await page.getByTestId('sign-create-submit-btn').click();

    await expect(page.getByTestId('pdf-canvas-viewer').locator('canvas').first()).toBeVisible({
      timeout: 30_000,
    });

    // Add 1 signer (authenticated director) with link delivery.
    const form = page.getByTestId('add-signer-form');
    await form.locator('#signer-name').fill('Nguyen Van An');
    await form.locator('#signer-email').fill(email);
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van An');

    // Place signature and stamp fields, then save & send.
    await page.getByTestId('palette-add-signature').click();
    await page.getByTestId('palette-add-stamp').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(2);
    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    await expect(page.getByText('Đã gửi', { exact: true })).toBeVisible({ timeout: 20_000 });

    // Mint signing link for the signer.
    const firstRow = page.locator('[data-testid^="signer-row-"]').first();
    const createLinkResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/signer/create_link') && res.request().method() === 'POST',
    );
    await firstRow.getByRole('button', { name: 'Chép link Zalo' }).click();
    expect((await createLinkResp).status()).toBe(200);
    const linkCard = page.getByTestId('minted-zalo-links-card');
    await expect(linkCard).toBeVisible();
    const signingUrl = await linkCard.locator('[data-slot="copy-field"] input').first().inputValue();
    expect(signingUrl).toContain('/-/sign#');

    // Open ceremony in the authenticated session -> 1-tap Saved Kit bar must appear.
    await page.goto(signingUrl);
    await expect(page.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('ceremony-saved-kit-bar')).toBeVisible({ timeout: 15_000 });

    // Click 1-tap Apply Saved Kit -> fills both signature & stamp without auto-submitting.
    await page.getByTestId('ceremony-apply-saved-kit-btn').click();
    await expect(page.getByTestId('ceremony-saved-kit-bar')).toBeHidden();
    await expect(page.getByTestId('ceremony-remaining-badge')).toHaveCount(0);
    await expect(page.getByTestId('ceremony-consent-checkbox')).not.toBeChecked();

    // Human explicitly checks consent and clicks Submit.
    await page.getByTestId('ceremony-consent-checkbox').check();
    await page.getByTestId('ceremony-submit-btn').click();
    await expect(page.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 20_000 });
  });
});
