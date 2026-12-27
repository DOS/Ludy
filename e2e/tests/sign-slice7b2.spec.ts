// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { openApp } from '../lib/app-nav.ts';

/**
 * Playwright E2E coverage for eSign Slice 7b-2 (DOS/Ludy #5695, #5733):
 * conditional field visibility (is_checked), live & server-side decimal.js
 * VAT formula evaluation (tam_tinh + VAT(tam_tinh, 8)), hidden required=true
 * bypass on submit without leaking stale values, and 375x812 mobile 44px checks.
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 7b-2 E2E'];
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
  await expect.poll(async () => (await locator.boundingBox())?.height ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(
    minHeight,
  );
}

async function waitForPdfViewerReady(page: Page): Promise<void> {
  const surface = page.getByTestId('pdf-page-surface');
  await expect(surface).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid="pdf-page-surface"] > .z-20')).toHaveCount(0, { timeout: 30_000 });
  await expect
    .poll(() => surface.evaluate((el) => Boolean((el as HTMLElement).style.width)), { timeout: 30_000 })
    .toBe(true);
  const canvas = page.getByTestId('pdf-canvas-viewer').locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(
      () => canvas.evaluate((el) => (el as HTMLCanvasElement).width > 0 && (el as HTMLCanvasElement).height > 0),
      { timeout: 30_000 },
    )
    .toBe(true);
}

async function drawSignatureOnCanvas(page: Page): Promise<void> {
  await page.locator('[data-testid^="ceremony-sign-btn-"]', { hasText: 'Bấm để ký' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.evaluate((el) =>
    Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined))),
  );
  const canvas = dialog.getByTestId('signature-draw-canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();

  await page.mouse.move(box!.x + box!.width * 0.2, box!.y + box!.height * 0.55);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width * 0.45, box!.y + box!.height * 0.3, { steps: 6 });
  await page.mouse.move(box!.x + box!.width * 0.78, box!.y + box!.height * 0.65, { steps: 6 });
  await page.mouse.up();

  const applyBtn = page.getByTestId('signature-pad-apply');
  await expect(applyBtn).toBeEnabled();
  await applyBtn.click();
}

interface EnvelopeFieldDetail {
  id: string;
  fieldKey?: string | null;
  fieldType: string;
  label: string | null;
  required: boolean;
  condition?: { mode: string; rules: Array<{ fieldKey: string; op: string; value?: string }> } | null;
  formula?: { expression: string; decimals: number; currency?: string } | null;
  valueText: string | null;
  valueChecked: boolean | null;
  filledAt: string | null;
}

test('Slice 7b-2: conditional fields, server-side decimal.js VAT formula, hidden required bypass, and mobile 44px ceremony', async ({
  page,
  browser,
}) => {
  test.setTimeout(360_000);

  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-s7b2-owner');
  const signerEmail = newEmail('esign-s7b2-signer');
  const signerName = 'Nguyen Van Minh';
  const envelopeTitle = 'Hop dong dich vu Slice 7b2';

  let slug = '';
  let envelopeId = '';
  let signingUrl = '';

  await test.step('sign in, create org, and create draft envelope', async () => {
    await signInNewUser(page, ownerEmail);
    slug = await createOrg(page, 'E2E eSign S7b2');

    const nav = page.getByRole('navigation', { name: 'Menu chính' });
    await openApp(page, 'eSign');
    await nav.getByRole('link', { name: 'Hồ sơ ký', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes$`));

    await page.getByTestId('sign-new-envelope-btn').click();
    await expect(page.getByTestId('sign-create-dialog')).toBeVisible();

    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-slice7b2.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes([
        'HOP DONG DICH VU SME SLICE 7B-2',
        'Can xuat hoa don VAT: [ ]',
        'Ma so thue: ____________________',
        'Tam tinh: ______________________',
        'Tong thanh toan (gom VAT 8%): ____',
        'Dai dien ky ten: _______________',
      ]),
    });
    await page.locator('#sign-new-title').fill(envelopeTitle);
    await page.getByTestId('sign-create-submit-btn').click();

    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
    envelopeId = new URL(page.url()).pathname.split('/').pop() ?? '';
    expect(envelopeId).toBeTruthy();

    await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await waitForPdfViewerReady(page);
  });

  await test.step('add 1 signer and place checkbox, conditional text, number, VAT formula, and signature fields', async () => {
    const form = page.getByTestId('add-signer-form');
    await form.locator('#signer-name').fill(signerName);
    await form.locator('#signer-email').fill(signerEmail);
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText(signerName);

    const inspector = page.getByTestId('field-inspector-card');

    // 1. Checkbox (can_hoa_don), optional so signer can submit while unchecked.
    await page.getByTestId('palette-add-checkbox').click();
    await expect(inspector).toBeVisible();
    await inspector.locator('#field-label-input').fill('Can xuat hoa don');
    const requiredCheckbox = inspector.getByRole('checkbox', { name: 'Bắt buộc', exact: true });
    await requiredCheckbox.uncheck();
    await expect(requiredCheckbox).not.toBeChecked();
    await inspector.getByLabel('Mã định danh ô (field key)', { exact: true }).fill('can_hoa_don');

    // 2. Text (ma_so_thue), required=true, conditional on can_hoa_don is_checked.
    await page.getByTestId('palette-add-text').click();
    await inspector.locator('#field-label-input').fill('Ma so thue');
    await expect(requiredCheckbox).toBeChecked();
    await inspector.getByLabel('Mã định danh ô (field key)', { exact: true }).fill('ma_so_thue');
    await inspector.getByRole('checkbox', { name: 'Chỉ hiện ô này khi thỏa điều kiện', exact: true }).check();
    await expect(inspector.getByLabel('Khi ô', { exact: true })).toHaveValue('can_hoa_don');
    await expect(inspector.getByLabel('Điều kiện', { exact: true })).toHaveValue('is_checked');

    // 3. Number (tam_tinh).
    await page.getByTestId('palette-add-number').click();
    await inspector.locator('#field-label-input').fill('Tam tinh');
    await inspector.getByLabel('Mã định danh ô (field key)', { exact: true }).fill('tam_tinh');

    // 4. Formula (tong_thanh_toan): tam_tinh + VAT(tam_tinh, 8), VND, 0 decimals.
    await page.getByTestId('palette-add-formula').click();
    await inspector.locator('#field-label-input').fill('Tong thanh toan');
    await inspector.getByLabel('Mã định danh ô (field key)', { exact: true }).fill('tong_thanh_toan');
    await inspector.getByLabel('Biểu thức công thức', { exact: true }).fill('tam_tinh + VAT(tam_tinh, 8)');
    await inspector.getByLabel('Số lẻ thập phân', { exact: true }).selectOption('0');
    await inspector.getByLabel('Định dạng hiển thị', { exact: true }).selectOption('VND');
    await expect(inspector).toContainText('108,000 VND');

    // 5. Signature field.
    await page.getByTestId('palette-add-signature').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(5);

    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();
  });

  await test.step('send envelope and capture public signing URL', async () => {
    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

    const linkCard = page.getByTestId('minted-zalo-links-card');
    const urlInput = linkCard.locator('[data-slot="copy-field"] input').first();
    const prevUrl = (await urlInput.count()) > 0 ? await urlInput.inputValue() : '';
    const mintRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/signer/create_link') && res.request().method() === 'POST',
    );
    await page.locator('[data-testid^="signer-row-"]').first().getByRole('button', { name: 'Chép link Zalo' }).click();
    expect((await mintRespPromise).status()).toBe(200);
    await expect(linkCard).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => urlInput.inputValue(), { timeout: 15_000 }).not.toBe(prevUrl);

    signingUrl = await urlInput.inputValue();
    expect(signingUrl).toContain('/-/sign#');
    expect(signingUrl).not.toContain(`/${slug}`);
  });

  await test.step('complete mobile 375x812 ceremony: 44px targets, live conditional toggle, live VAT formula, and submit with hidden required field', async () => {
    const signerCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const signerPage = await signerCtx.newPage();

    try {
      await signerPage.goto(signingUrl);
      await expect(signerPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => new URL(signerPage.url()).hash).toBe('');
      await expect(signerPage.getByTestId('ceremony-mobile-mode-toggle')).toBeVisible({ timeout: 15_000 });
      await signerPage.getByTestId('ceremony-mode-toggle-pdf').click();
      await waitForPdfViewerReady(signerPage);
      await assertNoHorizontalOverflow(signerPage);

      const invoiceCheckbox = signerPage.getByRole('checkbox', { name: 'Can xuat hoa don', exact: true });
      const invoiceLabel = signerPage.locator('label[for^="ceremony-field-checkbox-"]').first();
      const tamTinhInput = signerPage.getByLabel('Tam tinh', { exact: true });
      const formulaOutput = signerPage.locator('[data-testid^="ceremony-formula-output-"]').first();
      const signBtn = signerPage.locator('[data-testid^="ceremony-sign-btn-"]', { hasText: 'Bấm để ký' }).first();
      const consentLabel = signerPage.locator('label[for="ceremony-consent-input"]');
      const submitBtn = signerPage.getByTestId('ceremony-submit-btn');
      const declineBtn = signerPage.getByTestId('ceremony-decline-btn');

      // Explicit labels and >= 44px touch targets on 375x812 mobile viewport.
      await expect(invoiceCheckbox).toBeVisible();
      await assertMinTouchHeight(invoiceLabel);
      await assertMinTouchHeight(tamTinhInput);
      await assertMinTouchHeight(formulaOutput);
      await expect(formulaOutput).toHaveAttribute('aria-live', 'polite');
      await assertMinTouchHeight(signBtn);
      await assertMinTouchHeight(consentLabel);
      await assertMinTouchHeight(submitBtn);
      await assertMinTouchHeight(declineBtn);

      // Initially ma_so_thue is hidden and excluded from incomplete required count (tam_tinh + signature = 2).
      await expect(signerPage.getByLabel('Ma so thue', { exact: true })).toHaveCount(0);
      const remainingBadge = signerPage.getByTestId('ceremony-remaining-badge');
      await expect(remainingBadge).toContainText('Còn 2 ô cần hoàn tất');

      // Toggle can_hoa_don checked -> ma_so_thue appears live and increments required count to 3.
      await invoiceCheckbox.check();
      const taxIdInput = signerPage.getByLabel('Ma so thue', { exact: true });
      await expect(taxIdInput).toBeVisible();
      await assertMinTouchHeight(taxIdInput);
      await expect(remainingBadge).toContainText('Còn 3 ô cần hoàn tất');

      await taxIdInput.fill('0109998887');
      await expect(remainingBadge).toContainText('Còn 2 ô cần hoàn tất');

      // Uncheck can_hoa_don -> ma_so_thue disappears cleanly again without blocking submit.
      await invoiceCheckbox.uncheck();
      await expect(signerPage.getByLabel('Ma so thue', { exact: true })).toHaveCount(0);
      await expect(remainingBadge).toContainText('Còn 2 ô cần hoàn tất');

      // Fill tam_tinh = 10000000 -> live read-only formula preview renders 10,800,000 VND.
      await tamTinhInput.fill('10000000');
      await expect(formulaOutput).toContainText('10,800,000 VND');
      await expect(remainingBadge).toContainText('Còn 1 ô cần hoàn tất');

      // Draw signature on canvas, accept consent, and submit while can_hoa_don is unchecked.
      await drawSignatureOnCanvas(signerPage);
      await expect(remainingBadge).toHaveCount(0);
      await expect(signerPage.getByText('Đã điền đủ tất cả ô bắt buộc')).toBeVisible();

      const consentCheckbox = signerPage.getByTestId('ceremony-consent-checkbox');
      await expect(consentCheckbox).toBeEnabled();
      await consentCheckbox.check();
      await expect(submitBtn).toBeEnabled({ timeout: 30_000 });
      await submitBtn.click();

      await expect(signerPage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
    } finally {
      await signerCtx.close();
    }
  });

  await test.step('re-open sender envelope detail and verify completed sealing, 10,800,000 VND / 10800000 persistence, and NULL ma_so_thue', async () => {
    await page.reload();
    await expect(page.getByText('Hoàn tất', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });

    const session = await storedSession(page);
    expect(session?.access_token).toBeTruthy();
    const envDetailRes = await page.request.post('/api/rpc/sign/envelope/get', {
      headers: {
        authorization: `Bearer ${session?.access_token ?? ''}`,
        'x-ludy-org': slug,
      },
      data: { json: { envelopeId } },
    });
    expect(envDetailRes.status()).toBe(200);
    const detailBody = (await envDetailRes.json()) as {
      json: {
        envelope: { status: string; sealStatus: string | null };
        fields: EnvelopeFieldDetail[];
      };
    };

    expect(detailBody.json.envelope.status).toBe('completed');
    expect(detailBody.json.envelope.sealStatus).toBe('sealed');

    const byKey = new Map(detailBody.json.fields.map((f) => [f.fieldKey ?? f.id, f]));
    const canHoaDon = byKey.get('can_hoa_don');
    const maSoThue = byKey.get('ma_so_thue');
    const tamTinh = byKey.get('tam_tinh');
    const tongThanhToan = byKey.get('tong_thanh_toan');

    expect(Boolean(canHoaDon?.valueChecked)).toBe(false);
    expect(maSoThue?.required).toBe(true);
    expect(maSoThue?.valueText).toBeNull();
    expect(maSoThue?.filledAt).toBeNull();
    expect(tamTinh?.valueText).toBe('10000000');
    expect(tongThanhToan?.valueText).toBe('10800000');
    expect(tongThanhToan?.formula).toEqual({
      expression: 'tam_tinh + VAT(tam_tinh, 8)',
      decimals: 0,
      currency: 'VND',
    });

    await page.getByTestId('sign-detail-tab-audit').click();
    const evidenceCard = page.getByTestId('sign-evidence-card');
    await expect(evidenceCard).toBeVisible();
    await expect(evidenceCard).toContainText('SHA-256 bản niêm phong', { timeout: 20_000 });

    const sealedDownloadPromise = page.waitForEvent('download');
    await evidenceCard.getByRole('button', { name: 'Tải bản đã niêm phong' }).click();
    const sealedDownload = await sealedDownloadPromise;
    const sealedPath = await sealedDownload.path();
    expect(sealedPath).toBeTruthy();
    const sealedPdfBytes = await fs.readFile(sealedPath!);
    expect(sealedPdfBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const sealedPdfSha256 = createHash('sha256').update(sealedPdfBytes).digest('hex');
    await expect(evidenceCard).toContainText(sealedPdfSha256);
  });
});
