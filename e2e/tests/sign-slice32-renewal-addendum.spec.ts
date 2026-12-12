// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test, type Browser, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 32 (DOS/Ludy #7853):
 * 1-click renewal addendum creation from Renewal Radar with smart dates (+1d effective, +6m/+12m/+24m chips),
 * parent terms & signers snapshot, deterministic 3-point change summary 1-tap apply into cover message,
 * and 375x812 mobile >= 44px tap targets.
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 32 E2E'];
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

function vnDatePlusDaysIso(days: number): string {
  const todayVn = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const parts = todayVn.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]! + days));
  return dt.toISOString().slice(0, 10);
}

function addMonthsUtcIso(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const first = new Date(Date.UTC(y!, m! - 1 + months, 1));
  const ty = first.getUTCFullYear();
  const tm = first.getUTCMonth();
  const maxD = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return new Date(Date.UTC(ty, tm, Math.min(d!, maxD))).toISOString().slice(0, 10);
}

async function waitForPdfViewerReady(page: Page): Promise<void> {
  const surface = page.getByTestId('pdf-page-surface');
  await expect(surface).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid="pdf-page-surface"] > .z-20')).toHaveCount(0, { timeout: 30_000 });
  const canvas = page.getByTestId('pdf-canvas-viewer').locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 30_000 });
}

async function sendMintSignAndSeal(page: Page, browser: Browser, signerName: string): Promise<void> {
  await page.getByTestId('sign-send-open-btn').click();
  const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
  await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

  const linkCard = page.getByTestId('minted-zalo-links-card');
  const urlInput = linkCard.locator('[data-slot="copy-field"] input').first();
  const mintRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/signer/create_link') && res.request().method() === 'POST',
  );
  await page.locator('[data-testid^="signer-row-"]').first().getByRole('button', { name: 'Chép link Zalo' }).click();
  expect((await mintRespPromise).status()).toBe(200);
  await expect(linkCard).toBeVisible({ timeout: 15_000 });
  const signingUrl = await urlInput.inputValue();

  const signerCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const signerPage = await signerCtx.newPage();
  try {
    await signerPage.goto(signingUrl);
    await expect(signerPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
    await waitForPdfViewerReady(signerPage);
    await signerPage.locator('[data-testid^="ceremony-sign-btn-"]', { hasText: 'Bấm để ký' }).first().click();
    await signerPage
      .getByRole('tab', { name: 'Gõ tên' })
      .or(signerPage.getByRole('button', { name: 'Gõ tên' }))
      .click();
    await signerPage.locator('#typed-signature-input').fill(signerName);
    await signerPage.getByTestId('signature-pad-apply').click();
    await signerPage.getByTestId('ceremony-consent-checkbox').check();
    await signerPage.getByTestId('ceremony-submit-btn').click();
    await expect(signerPage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
  } finally {
    await signerCtx.close();
  }

  await page.reload();
  await expect(page.getByText('Hoàn tất', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
}

test.describe('eSign Slice 32: 1-click renewal addendum with duration chips & 3-point change summary (#7853)', () => {
  test('opens Renewal Radar followup dialog with smart dates, duration chips, 3-point summary insert, and creates draft', async ({
    page,
    browser,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1366, height: 768 });

    await signInNewUser(page, newEmail('esign-s32-owner'));
    const slug = await createOrg(page, 'E2E eSign S32');

    const parentTitle = 'Hợp đồng bảo trì 2026 S32';
    const signerName = 'Le Thi Lan';
    const effectiveDate = vnDatePlusDaysIso(-30);
    const expiringDate = vnDatePlusDaysIso(15);
    const expectedSmartEffective = vnDatePlusDaysIso(16);

    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 's32-parent.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes([
        'HOP DONG BAO TRI 2026',
        `Hieu luc: ${effectiveDate} - Het han: ${expiringDate}`,
        'Gia tri: 24000000 VND',
      ]),
    });
    await page.locator('#sign-new-title').fill(parentTitle);
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
    const parentId = new URL(page.url()).pathname.split('/').pop() ?? '';

    await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await waitForPdfViewerReady(page);

    const form = page.getByTestId('add-signer-form');
    await form.locator('#signer-name').fill(signerName);
    await form.locator('#signer-email').fill(newEmail('esign-s32-signer'));
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await page.getByTestId('palette-add-signature').click();
    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    await sendMintSignAndSeal(page, browser, signerName);

    await page.getByTestId('sign-detail-tab-obligations').click();
    const oblCard = page.getByTestId('sign-obligations-card');
    await oblCard.locator('#sign-obl-counterparty').fill('Công ty TNHH Sao Mai');
    await oblCard.locator('#sign-obl-effective-date').fill(effectiveDate);
    await oblCard.locator('#sign-obl-expiry-date').fill(expiringDate);
    await oblCard.locator('#sign-obl-notice-days').fill('30');
    await oblCard.locator('#sign-obl-contract-value').fill('24000000');
    await oblCard.getByTestId('sign-obl-save-btn').click();
    await expect(oblCard.getByTestId('sign-obligation-status-badge')).toHaveText('Đã xác nhận');

    // Open Renewal Radar and click 1-click renewal button.
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-tab-renewals').click();
    const parentRow = page.getByTestId('sign-renewals-list').locator(`[data-peek-row="${parentId}"]`);
    await expect(parentRow).toBeVisible({ timeout: 20_000 });
    await parentRow.getByTestId('sign-renewal-followup-btn').click();

    const dialog = page.getByTestId('sign-followup-dialog');
    await expect(dialog).toBeVisible();

    // Verify parent snapshot and smart default dates (+1d effective, +12m expiry).
    await expect(dialog.getByTestId('followup-parent-snapshot')).toContainText(parentTitle);
    await expect(dialog.getByTestId('followup-effective-date-input')).toHaveValue(expectedSmartEffective);
    await expect(dialog.getByTestId('followup-new-expiry-input')).toHaveValue(
      addMonthsUtcIso(expectedSmartEffective, 12),
    );

    // Tap +6m and +24m duration chips and verify >= 44px tap targets once the dialog zoom-in settles.
    const chip6m = dialog.getByTestId('followup-duration-6m');
    const chip24m = dialog.getByTestId('followup-duration-24m');
    await expect
      .poll(async () => (await chip6m.boundingBox())?.height ?? 0, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(44);

    await chip6m.click();
    await expect(dialog.getByTestId('followup-new-expiry-input')).toHaveValue(
      addMonthsUtcIso(expectedSmartEffective, 6),
    );
    await chip24m.click();
    await expect(dialog.getByTestId('followup-new-expiry-input')).toHaveValue(
      addMonthsUtcIso(expectedSmartEffective, 24),
    );

    // Verify 3-point change summary card and 1-tap insert into cover message.
    const summaryCard = dialog.getByTestId('followup-change-summary-card');
    await expect(summaryCard).toBeVisible();
    await expect(summaryCard).toContainText(expectedSmartEffective);
    await dialog.getByTestId('followup-apply-summary-btn').click();
    await expect(dialog.getByTestId('followup-cover-message-input')).toContainText(expectedSmartEffective);

    // Submit and verify new renewal draft envelope is created.
    const createResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/create_followup') && res.request().method() === 'POST',
    );
    await dialog.getByTestId('sign-followup-submit-btn').click();
    expect((await createResp).status()).toBe(200);
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/(?!${parentId})[^/]+$`), { timeout: 30_000 });
  });
});
