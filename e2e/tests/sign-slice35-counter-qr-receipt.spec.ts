// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Wave 6 Package R / Slice 35 (#7880):
// 1. Authenticated Counter QR dialog at 375x812:
//    - Toggles Auto-rotate QR (5 min) (counter-qr-auto-rotate-toggle >= 44px),
//      mints 5-minute in-person token via sign.signer.start_in_person, displays rotation status & countdown,
//      zero horizontal overflow.
// 2. Customer signs in-person URL in a fresh unauthenticated 375x812 mobile context.
// 3. Host Counter QR dialog (still open) polls past signed -> sealed and renders inline
//    Post-Seal Verification QR Zalo receipt (counter-qr-verify-receipt) with SVG QR,
//    certificateCode, Copy Zalo Receipt, Copy Verify Link, and Download QR PNG (>= 44px targets).
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function createMinimalPdfBytes(): Buffer {
  const commands = 'BT /F1 12 Tf 50 760 Td (Ludy eSign Slice 35 Counter QR Auto-Rotate & Verify Receipt E2E) Tj ET';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(commands, 'latin1')} >>\nstream\n${commands}\nendstream\nendobj\n`,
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

test('eSign Slice 35: auto-rotating 5-min Counter QR & inline Post-Seal Verification QR Zalo receipt (#7880)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  await signInNewUser(page, newEmail('sign-s35'));
  const slug = await createOrg(page, 'E2E eSign Slice 35');
  await enableSignApp(page, slug);

  await test.step('create and send standalone envelope', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'slice35-counter-qr.pdf',
      mimeType: 'application/pdf',
      buffer: createMinimalPdfBytes(),
    });
    await page.locator('#sign-new-title').fill(`Hop dong Quay QR 35 ${Date.now()}`);
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 20_000 });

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
    await form.locator('#signer-name').fill('Nguyen Van Quay');
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByRole('button', { name: /Thêm người nhận|Add recipient/i }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van Quay', { timeout: 15_000 });

    await page.getByTestId('palette-add-signature').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);
    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    const sendPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/send') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: /Xác nhận gửi yêu cầu ký|Confirm sending/i });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: /Gửi yêu cầu ký|Send/i }).click();
    expect((await sendPromise).status()).toBe(200);
  });

  let inPersonUrl = '';

  await test.step('open Counter QR at 375x812 and toggle 5-min Auto-rotate QR', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    const counterQrBtn = page.locator('[data-testid^="signer-counter-qr-btn-"]').first();
    await assertMinTouchHeight(counterQrBtn);
    await counterQrBtn.click();

    await expect(page.getByTestId('sign-counter-qr-dialog')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('counter-qr-svg')).toBeVisible({ timeout: 15_000 });
    await assertNoHorizontalOverflow(page);

    const autoRotateToggle = page.getByTestId('counter-qr-auto-rotate-toggle');
    await assertMinTouchHeight(autoRotateToggle);

    const remint5mPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/signer/start_in_person') && res.request().method() === 'POST',
    );
    await autoRotateToggle.click();
    const remintRes = await remint5mPromise;
    expect(remintRes.status()).toBe(200);

    await expect(page.getByTestId('counter-qr-auto-rotate-status')).toBeVisible();
    await expect(page.getByTestId('counter-qr-countdown')).toContainText(/0[0-5]:\d{2}/);
    await assertNoHorizontalOverflow(page);

    inPersonUrl = await page.getByTestId('counter-qr-url-input').inputValue();
    expect(inPersonUrl).toContain('/-/sign?in_person=1#');
  });

  await test.step('customer signs in-person URL in fresh 375x812 mobile context', async () => {
    const publicCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const publicPage = await publicCtx.newPage();
    try {
      await publicPage.goto(inPersonUrl);
      await expect(publicPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 25_000 });
      await assertNoHorizontalOverflow(publicPage);

      const signBtn = publicPage.locator('[data-testid^="ceremony-sign-btn-"]').first();
      await assertMinTouchHeight(signBtn);
      await signBtn.click();
      await expect(publicPage.getByTestId('signature-pad-dialog')).toBeVisible();
      await publicPage.getByRole('tab', { name: /Gõ tên|Type/i }).click();
      await publicPage.locator('#typed-signature-input').fill('Nguyen Van Quay');
      await publicPage.getByTestId('signature-pad-apply').click();

      await publicPage.getByTestId('ceremony-consent-checkbox').click();
      const submitBtn = publicPage.getByTestId('ceremony-submit-btn');
      await expect(submitBtn).toBeEnabled();

      const submitPromise = publicPage.waitForResponse(
        (res) => res.url().includes('/api/sign/submit') && res.request().method() === 'POST',
      );
      await submitBtn.click();
      expect((await submitPromise).status()).toBe(200);
    } finally {
      await publicCtx.close();
    }
  });

  await test.step('verify inline Post-Seal Verification QR Zalo receipt appears inside Counter QR dialog', async () => {
    await expect(page.getByTestId('counter-qr-completed-alert')).toBeVisible({ timeout: 25_000 });
    await expect(page.getByTestId('counter-qr-verify-receipt')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('counter-qr-verify-svg')).toBeVisible();

    const certCode = (await page.getByTestId('counter-qr-verify-code').innerText()).trim();
    expect(certCode.length).toBeGreaterThan(4);

    await assertMinTouchHeight(page.getByTestId('counter-qr-copy-zalo-receipt-btn'));
    await assertMinTouchHeight(page.getByTestId('counter-qr-copy-verify-link-btn'));
    await assertMinTouchHeight(page.getByTestId('counter-qr-download-verify-qr-btn'));
    await assertNoHorizontalOverflow(page);
  });
});
