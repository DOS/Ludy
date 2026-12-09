// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E for eSign Slice 25 (#7787):
//   Sender places interactive pricing_table linked to dynamic VietQR deposit (30%) ->
//   Signer selects Pro package + optional add-on on mobile 375x812 ceremony and signs ->
//   Envelope seals -> Owner opens 1-click Finance draft review dialog in PostSealBridgeCard ->
//   Verifies mapped multi-line items, VAT, deposit/remaining receivable, and clicks "Tạo nháp hóa đơn" ->
//   Draft sales invoice is created in Finance (R1 draft only) and visible on /sales-invoices.
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function createMinimalPdfBytes(title: string): Buffer {
  const safeTitle = title.replace(/[^\x20-\x7e]/g, ' ').replace(/[()\\]/g, '');
  const commands = `BT\n/F1 12 Tf\n50 760 Td\n(${safeTitle}) Tj\nET`;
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
  const xrefRows = offsets.map((pos) => `${String(pos).padStart(10, '0')} 00000 n \n`).join('');
  chunks.push(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xrefRows}` +
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`,
  );
  return Buffer.from(chunks.join(''), 'latin1');
}

async function waitForPdfViewerReady(page: Page): Promise<void> {
  const surface = page.getByTestId('pdf-page-surface');
  await expect(surface).toBeVisible({ timeout: 30_000 });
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
  await page.locator('[data-testid^="ceremony-sign-btn-"]').first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const canvas = dialog.getByTestId('signature-draw-canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();

  await page.mouse.move(box!.x + box!.width * 0.2, box!.y + box!.height * 0.55);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width * 0.5, box!.y + box!.height * 0.3, { steps: 5 });
  await page.mouse.move(box!.x + box!.width * 0.8, box!.y + box!.height * 0.65, { steps: 5 });
  await page.mouse.up();

  await page.getByTestId('signature-pad-apply').click();
  await expect(dialog).toBeHidden();
}

test('Slice 25: sealed pricing_table 1-click handoff creates multi-line Finance draft invoice', async ({
  page,
  browser,
}) => {
  test.setTimeout(360_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-s25-owner');
  const signerEmail = newEmail('esign-s25-signer');
  const signerName = 'Tran Minh Khoi';
  let slug = '';
  let envelopeUrl = '';
  let signingUrl = '';

  await test.step('configure org VietQR deposit profile', async () => {
    await signInNewUser(page, ownerEmail);
    slug = await createOrg(page, 'E2E eSign S25');

    await page.goto(`/o/${slug}/sign/settings`);
    await page.getByTestId('sign-settings-tab-deposit').click();
    const depositProfileForm = page.getByTestId('sign-deposit-profile-form');
    await expect(depositProfileForm).toBeVisible({ timeout: 30_000 });
    await depositProfileForm.getByTestId('hr-bank-select').selectOption('VCB');
    await depositProfileForm.getByTestId('sign-deposit-account-number').fill('0123456789');
    await depositProfileForm.getByTestId('sign-deposit-account-holder').fill('CONG TY TNHH E2E S25');
    await depositProfileForm.getByTestId('sign-deposit-finance-account').fill('1121.VCB');
    const savePromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/depositProfile/upsert') && res.request().method() === 'POST',
    );
    await depositProfileForm.getByTestId('sign-deposit-profile-save-btn').click();
    await savePromise;
    await expect(depositProfileForm.getByTestId('sign-deposit-profile-clear-btn')).toBeVisible({ timeout: 15_000 });
  });

  await test.step('create draft envelope with pricing_table + add-on + 30% deposit and send', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await expect(page.getByTestId('sign-create-dialog')).toBeVisible();

    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'bao-gia-slice25.pdf',
      mimeType: 'application/pdf',
      buffer: createMinimalPdfBytes('BAO GIA DICH VU SLICE 25'),
    });
    await page.locator('#sign-new-title').fill('Bao gia dich vu Slice 25');
    await page.getByTestId('sign-create-submit-btn').click();

    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
    envelopeUrl = page.url();
    await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await waitForPdfViewerReady(page);

    const signerForm = page.getByTestId('add-signer-form');
    await signerForm.locator('#signer-name').fill(signerName);
    await signerForm.locator('#signer-email').fill(signerEmail);
    await signerForm.locator('#signer-delivery').selectOption('link');
    await signerForm.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText(signerName);

    const inspector = page.getByTestId('field-inspector-card');
    await page.getByTestId('palette-add-pricing_table').click();
    await expect(inspector).toBeVisible();
    await inspector.getByLabel('Mã định danh ô (field key)', { exact: true }).fill('bang_gia');
    await expect(inspector.getByTestId('pricing-table-config-editor')).toBeVisible();
    await inspector.getByTestId('pricing-add-addon-btn').click();
    await expect(inspector.getByTestId('pricing-addon-row-0')).toBeVisible();

    await page.getByTestId('palette-add-signature').click();

    const saveFieldsPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/field/set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-save-fields-btn').click();
    await saveFieldsPromise;
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    await page.getByTestId('sign-detail-tab-actions').click();
    await page.getByTestId('sign-deposit-enable-btn').click();
    await expect(page.getByTestId('sign-envelope-deposit-form')).toBeVisible();
    await page.getByTestId('sign-deposit-mode-formula').click();
    await page.getByTestId('sign-deposit-formula-field-select').selectOption('bang_gia');
    await page.getByTestId('sign-deposit-percent-input').fill('30');
    const saveDepPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/deposit/set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-deposit-save-btn').click();
    await saveDepPromise;

    const sendPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/send') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    expect((await sendPromise).status()).toBe(200);

    const linkInput = page.getByTestId('minted-zalo-links-card').locator('[data-slot="copy-field"] input').first();
    await expect(linkInput).toBeVisible({ timeout: 20_000 });
    signingUrl = await linkInput.inputValue();
    expect(signingUrl).toContain('/-/sign#');
  });

  await test.step('signer selects Pro package + add-on and completes signing', async () => {
    const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mobilePage = await mobileCtx.newPage();
    try {
      await mobilePage.goto(signingUrl);
      await waitForPdfViewerReady(mobilePage);
      await expect(mobilePage.getByTestId('ceremony-pricing-pkg-pro')).toBeVisible({ timeout: 30_000 });

      await mobilePage.getByTestId('ceremony-pricing-pkg-pro').click();
      await mobilePage.locator('[data-testid^="ceremony-pricing-addon-toggle-"]').first().click();

      await drawSignatureOnCanvas(mobilePage);
      await mobilePage.getByTestId('ceremony-consent-checkbox').click();
      await mobilePage.getByTestId('ceremony-submit-btn').click();

      await expect(mobilePage.getByTestId('sign-ceremony-deposit-card')).toBeVisible({ timeout: 30_000 });
    } finally {
      await mobileCtx.close();
    }
  });

  await test.step('owner opens 1-click review dialog on sealed envelope and creates Finance draft invoice', async () => {
    await page.goto(envelopeUrl);
    await page.getByTestId('sign-detail-tab-actions').click();
    const bridgeCard = page.getByTestId('sign-post-seal-bridge-card');
    await expect(bridgeCard).toBeVisible({ timeout: 60_000 });
    await expect(bridgeCard.getByTestId('post-seal-contract-total')).toContainText(/12[.,]100[.,]000/);

    await bridgeCard.getByTestId('post-seal-create-invoice-btn').click();
    const dialog = page.getByTestId('post-seal-pricing-invoice-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });

    // Both chosen package (line 0) and chosen add-on (line 1) appear in the review table.
    await expect(dialog.getByTestId('post-seal-pricing-line-0')).toBeVisible();
    await expect(dialog.getByTestId('post-seal-pricing-line-1')).toBeVisible();
    await expect(dialog.getByTestId('post-seal-pricing-grand-total')).toContainText(/12[.,]100[.,]000/);
    await expect(dialog.getByTestId('post-seal-pricing-deposit-amount')).toContainText(/3[.,]630[.,]000/);
    await expect(dialog.getByTestId('post-seal-pricing-remaining-receivable')).toContainText(/8[.,]470[.,]000/);
    await expect(dialog.getByTestId('post-seal-pricing-payment-memo-text')).toBeVisible();

    const saveInvoicePromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/einvoice/drafts/save') && res.request().method() === 'POST',
    );
    await dialog.getByTestId('post-seal-pricing-confirm-save-btn').click();
    expect((await saveInvoicePromise).status()).toBe(200);
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    await expect(bridgeCard.getByTestId('post-seal-invoice-link-box')).toBeVisible({ timeout: 15_000 });
    await bridgeCard.getByTestId('post-seal-open-invoices-link').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sales-invoices`), { timeout: 30_000 });
    await expect(page.getByText(/12[.,]100[.,]000/).first()).toBeVisible({ timeout: 30_000 });
  });
});
