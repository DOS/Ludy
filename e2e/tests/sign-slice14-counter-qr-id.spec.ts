// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 14b (#6956):
 * 1. Draft envelope prep: 1-click "Yêu cầu chụp ảnh CCCD" quick-add + signature field + send.
 * 2. Authenticated Counter QR Kiosk Dialog at 375x812 (reusing authenticated page):
 *    - Auto-mints 15m in-person token, renders offline SVG QR (`counter-qr-svg`) + live countdown,
 *      zero horizontal overflow.
 * 3. Public in-person signing URL in a fresh unauthenticated 375x812 mobile context:
 *    - Verifies `capture="environment"` camera input, >= 44px touch targets, zero horizontal overflow,
 *      uploads a valid PNG ID photo (re-encoded/EXIF-stripped via canvas), shows thumbnail preview,
 *      completes signature and submits.
 * 4. Host Counter QR Kiosk live polling & EnvelopeKycCard:
 *    - Reflects `signed` stage + uploaded attachment, jumps to `EnvelopeKycCard`,
 *      and verifies deterministic CCCD QR check displays masked last-4 ID digits (`********6789`).
 */

const VALID_1X1_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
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
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 14b Counter QR & ID Capture E2E'];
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

test('eSign Slice 14b: 1-click counter QR kiosk, mobile 375px camera ID capture & deterministic CCCD KYC (#6956)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-slice14b-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Counter QR');
  await enableSignApp(page, slug);

  await test.step('create draft envelope, add signer, use 1-click ID photo quick-add, and send', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-tai-quay.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['HOP DONG KY TAI QUAY', 'Ben A: Cua hang E2E', 'Ben B: Nguyen Van Counter']),
    });
    await page.locator('#sign-new-title').fill(`Ho so Quầy QR ${Date.now()}`);
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`));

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
    await form.locator('#signer-name').fill('Nguyen Van Counter');
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van Counter');

    // 1-click "Yêu cầu chụp ảnh CCCD" quick-add + signature field.
    await page.getByTestId('palette-quick-add-id-photo').click();
    await page.getByTestId('palette-add-signature').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(2);
    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    const sendPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/send') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    expect((await sendPromise).status()).toBe(200);
  });

  let inPersonUrl = '';

  await test.step('open 1-click Counter QR Kiosk on 375x812 authenticated page and verify offline SVG QR', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    const counterQrBtn = page.locator('[data-testid^="signer-counter-qr-btn-"]').first();
    await assertMinTouchHeight(counterQrBtn);
    await counterQrBtn.click();

    await expect(page.getByTestId('sign-counter-qr-dialog')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('counter-qr-svg')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('counter-qr-countdown')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    inPersonUrl = await page.getByTestId('counter-qr-url-input').inputValue();
    expect(inPersonUrl).toContain('/-/sign?in_person=1#');
  });

  await test.step('open in-person signing URL on fresh 375x812 unauthenticated mobile context, capture ID photo, and sign', async () => {
    const publicMobileCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
    });
    const publicPage = await publicMobileCtx.newPage();
    try {
      await publicPage.goto(inPersonUrl);
      await expect(publicPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 25_000 });
      await assertNoHorizontalOverflow(publicPage);

      const cameraInput = publicPage.locator('[data-testid^="ceremony-attachment-camera-input-"]').first();
      await expect(cameraInput).toHaveAttribute('capture', 'environment');
      await expect(cameraInput).toHaveAttribute('accept', 'image/jpeg,image/png');

      const cameraBtn = publicPage.locator('[data-testid^="ceremony-attachment-camera-btn-"]').first();
      await assertMinTouchHeight(cameraBtn);

      const uploadPromise = publicPage.waitForResponse(
        (res) => res.url().includes('/api/sign/attachment') && res.request().method() === 'POST',
      );
      await cameraInput.setInputFiles({
        name: 'cccd-counter.png',
        mimeType: 'image/png',
        buffer: VALID_1X1_PNG_BYTES,
      });
      expect((await uploadPromise).status()).toBe(200);

      await expect(publicPage.locator('[data-testid^="ceremony-attachment-summary-"]').first()).toBeVisible({
        timeout: 15_000,
      });
      await expect(publicPage.locator('[data-testid^="ceremony-attachment-preview-"]').first()).toBeVisible();

      const signBtn = publicPage.locator('[data-testid^="ceremony-sign-btn-"]').first();
      await assertMinTouchHeight(signBtn);
      await signBtn.click();
      await expect(publicPage.getByTestId('signature-pad-dialog')).toBeVisible();
      await publicPage.getByRole('tab', { name: 'Gõ tên' }).click();
      await publicPage.locator('#typed-signature-input').fill('Nguyen Van Counter');
      await publicPage.getByTestId('signature-pad-apply').click();

      await publicPage.getByTestId('ceremony-consent-checkbox').click();
      const submitBtn = publicPage.getByTestId('ceremony-submit-btn');
      await expect(submitBtn).toBeEnabled();

      const submitPromise = publicPage.waitForResponse(
        (res) => res.url().includes('/api/sign/submit') && res.request().method() === 'POST',
      );
      await submitBtn.click();
      expect((await submitPromise).status()).toBe(200);
      await assertNoHorizontalOverflow(publicPage);
    } finally {
      await publicMobileCtx.close();
    }
  });

  await test.step('verify host Counter QR Kiosk reflects signed status + attachment and EnvelopeKycCard runs CCCD QR check', async () => {
    await expect(page.getByTestId('counter-qr-completed-alert')).toBeVisible({ timeout: 25_000 });
    await expect(page.getByTestId('counter-qr-stage-signed')).toHaveAttribute('data-reached', 'true');
    await expect(page.getByTestId('counter-qr-attachments')).toBeVisible();

    const jumpKycBtn = page.getByTestId('counter-qr-jump-kyc-btn');
    await assertMinTouchHeight(jumpKycBtn);
    await jumpKycBtn.click();

    await expect(page.getByTestId('sign-kyc-card')).toBeVisible({ timeout: 20_000 });
    const idQrInput = page.locator('[data-testid^="sign-kyc-id-qr-input-"]').first();
    await idQrInput.fill('079200016789||NGUYEN VAN COUNTER|01011990|Nam');

    const detPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/kyc/run_deterministic') && res.request().method() === 'POST',
    );
    await page.locator('[data-testid^="sign-kyc-run-deterministic-"]').first().click();
    expect((await detPromise).status()).toBe(200);

    await expect(page.locator('[data-testid^="sign-kyc-masked-id-"]').first()).toContainText('********6789', {
      timeout: 15_000,
    });
    await assertNoHorizontalOverflow(page);
  });
});
