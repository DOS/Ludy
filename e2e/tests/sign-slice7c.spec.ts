// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { MAILPIT_URL } from '../lib/mail.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openApp } from '../lib/app-nav.ts';

/**
 * Playwright E2E coverage for eSign Slice 7c Wave 4A (DOS/Ludy #6139):
 * - Slice 7c-1 (#5964): dynamic formula-bound VietQR deposit (`amountMode = 'formula'`),
 *   signing & sealing, computed VietQR deposit + PostSealBridgeCard -> Finance draft invoice.
 * - Slice 7c-4 (#6023): multi-page PDF Contract Vault portfolio rollup + full-text page search
 *   returning matching Page 2 snippet + graceful AI-off `sign.vault_qa` degradation.
 * - Slice 7c-5 (#5965): per-envelope and quarterly AuditDossierDialog ZIP export with PK magic
 *   bytes, CSV index, readiness JSON, README, `sealed.pdf` SHA-256 parity with `certificate.json`,
 *   and graceful AI-off `sign.audit_readiness` degradation.
 * - Slice 7c-2 (#6022): OTP-gated 360px mobile ceremony Clause Q&A drawer (keyboard open,
 *   accessible labels, Escape focus return), internal reply & resolve with AI-off
 *   `sign.negotiation_assist` notice in EnvelopeCommentsCard, and 1-click tracked
 *   RevisionEnvelopeDialog lineage.
 */

interface MailpitMessage {
  ID: string;
  Subject: string;
  Text: string;
  HTML: string;
}

interface ParsedZipEntry {
  method: number;
  data: Buffer;
}

interface AuditReadinessReport {
  schemaVersion: string;
  mode: string;
  filters?: {
    dateFrom?: string;
    dateTo?: string;
  };
  summary: {
    totalMatched: number;
    includedCount: number;
  };
  envelopes: Array<{
    envelopeId: string;
    certificateCode: string | null;
  }>;
}

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createMultiPageTextPdfBytes(pages: readonly (readonly string[])[]): Buffer {
  const safePages = pages.length > 0 ? pages : [['Ludy eSign E2E Document']];
  const pageObjIds: number[] = [];
  const pageObjects: string[] = [];

  for (let i = 0; i < safePages.length; i += 1) {
    const lines = safePages[i]!;
    const safeLines = lines.length > 0 ? lines : [`Page ${i + 1}`];
    const commands = [
      'BT',
      '/F1 11 Tf',
      '50 780 Td',
      '14 TL',
      ...safeLines.map((line) => `(${escapePdfLiteral(line)}) Tj T*`),
      'ET',
    ].join('\n');
    const streamLength = Buffer.byteLength(commands, 'latin1');
    const pageObjId = 4 + i * 2;
    const contentObjId = pageObjId + 1;
    pageObjIds.push(pageObjId);
    pageObjects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
      `${contentObjId} 0 obj\n<< /Length ${streamLength} >>\nstream\n${commands}\nendstream\nendobj\n`,
    );
  }

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${safePages.length} >>\nendobj\n`,
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    ...pageObjects,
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

function parseZipEntries(zipBytes: Buffer): Map<string, ParsedZipEntry> {
  expect(zipBytes.byteLength).toBeGreaterThanOrEqual(22);
  expect(zipBytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBytes.byteLength - 65_557);
  for (let i = zipBytes.byteLength - 22; i >= minOffset; i -= 1) {
    if (zipBytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);

  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, ParsedZipEntry>();

  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    expect(zipBytes.readUInt32LE(pos)).toBe(0x02014b50);
    const method = zipBytes.readUInt16LE(pos + 10);
    const compressedSize = zipBytes.readUInt32LE(pos + 20);
    const uncompressedSize = zipBytes.readUInt32LE(pos + 24);
    const nameLen = zipBytes.readUInt16LE(pos + 28);
    const extraLen = zipBytes.readUInt16LE(pos + 30);
    const commentLen = zipBytes.readUInt16LE(pos + 32);
    const localOffset = zipBytes.readUInt32LE(pos + 42);
    const name = zipBytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

    expect(zipBytes.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLen = zipBytes.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawCompressed = zipBytes.subarray(dataStart, dataStart + compressedSize);

    const data =
      method === 0
        ? Buffer.from(rawCompressed)
        : method === 8
          ? zlib.inflateRawSync(rawCompressed)
          : (() => {
              throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
            })();

    expect(data.byteLength).toBe(uncompressedSize);
    entries.set(name, { method, data });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function verifyDossierZipArchive(
  zipBytes: Buffer,
  expected: {
    mode: 'single' | 'bundle';
    envelopeId: string;
    contractTitle: string;
    certCode: string;
    dateFrom?: string;
    dateTo?: string;
  },
): void {
  const entries = parseZipEntries(zipBytes);

  expect(entries.has('00-bang-ke-hop-dong.csv')).toBe(true);
  expect(entries.has('audit-readiness.json')).toBe(true);
  expect(entries.has('README-xac-thuc.txt')).toBe(true);

  const csvText = entries.get('00-bang-ke-hop-dong.csv')!.data.toString('utf8');
  expect(csvText).toContain(expected.contractTitle);
  expect(csvText).toContain(expected.certCode);

  const readiness = JSON.parse(entries.get('audit-readiness.json')!.data.toString('utf8')) as AuditReadinessReport;
  expect(readiness.schemaVersion).toBe('1');
  expect(readiness.mode).toBe(expected.mode);
  if (expected.dateFrom !== undefined) {
    expect(readiness.filters?.dateFrom).toBe(expected.dateFrom);
  }
  if (expected.dateTo !== undefined) {
    expect(readiness.filters?.dateTo).toBe(expected.dateTo);
  }
  expect(readiness.summary.totalMatched).toBeGreaterThanOrEqual(1);
  expect(readiness.envelopes.some((item) => item.envelopeId === expected.envelopeId)).toBe(true);

  const sealedEntry = [...entries.entries()].find(([name]) => /(?:^|\/)sealed\.pdf$/.test(name));
  expect(sealedEntry).toBeTruthy();
  const sealedPdfBytes = sealedEntry![1].data;
  expect(sealedPdfBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  const sealedSha256 = createHash('sha256').update(sealedPdfBytes).digest('hex');

  const sourceEntry = [...entries.entries()].find(([name]) => /(?:^|\/)source\.pdf$/.test(name));
  expect(sourceEntry).toBeTruthy();
  expect(sourceEntry![1].data.subarray(0, 5).toString('latin1')).toBe('%PDF-');

  const certEntry = [...entries.entries()].find(([name]) => /(?:^|\/)certificate\.json$/.test(name));
  expect(certEntry).toBeTruthy();
  const certJson = JSON.parse(certEntry![1].data.toString('utf8')) as {
    certificateCode: string;
    envelopeTitle: string;
    sealedSha256: string;
  };
  expect(certJson.certificateCode).toBe(expected.certCode);
  expect(certJson.envelopeTitle).toBe(expected.contractTitle);
  expect(certJson.sealedSha256).toBe(sealedSha256);
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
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

async function completeTypedSignature(page: Page, signerName: string): Promise<void> {
  await page.locator('[data-testid^="ceremony-sign-btn-"]', { hasText: 'Bấm để ký' }).first().click();
  await page
    .getByRole('tab', { name: 'Gõ tên' })
    .or(page.getByRole('button', { name: 'Gõ tên' }))
    .click();
  await page.locator('#typed-signature-input').fill(signerName);
  await page.getByTestId('signature-pad-apply').click();
}

async function latestMailTo(recipient: string, subjectIncludes?: string): Promise<MailpitMessage | null> {
  const searchRes = await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${recipient}"`)}`);
  if (!searchRes.ok) throw new Error(`Mailpit search failed: ${searchRes.status}`);
  const listed = (await searchRes.json()) as { messages?: Array<{ ID: string; Subject: string }> | null };
  const matches = (listed.messages ?? []).filter((m) => !subjectIncludes || m.Subject.includes(subjectIncludes));
  const hit = matches[0];
  if (!hit) return null;
  const msgRes = await fetch(`${MAILPIT_URL}/api/v1/message/${hit.ID}`);
  if (!msgRes.ok) throw new Error(`Mailpit message failed: ${msgRes.status}`);
  return (await msgRes.json()) as MailpitMessage;
}

async function createPdfEnvelopeAndWaitInspect(
  page: Page,
  slug: string,
  title: string,
  filename: string,
  pdfBytes: Buffer,
): Promise<string> {
  const nav = page.getByRole('navigation', { name: 'Menu chính' });
  await openApp(page, 'eSign');
  await nav.getByRole('link', { name: 'Hồ sơ ký', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes$`));

  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: filename,
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });
  await page.locator('#sign-new-title').fill(title);
  await page.getByTestId('sign-create-submit-btn').click();

  await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
  const envelopeId = new URL(page.url()).pathname.split('/').pop() ?? '';
  expect(envelopeId).toBeTruthy();

  await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
  await waitForPdfViewerReady(page);
  return envelopeId;
}

async function saveEnvelopeFields(page: Page): Promise<void> {
  const saveFieldsBtn = page.getByTestId('sign-save-fields-btn');
  await expect(saveFieldsBtn).toBeEnabled();
  const saveRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/field/set') && res.request().method() === 'POST',
  );
  await saveFieldsBtn.click();
  expect((await saveRespPromise).status()).toBe(200);
  await expect(saveFieldsBtn).toBeDisabled({ timeout: 15_000 });
  await expect(saveFieldsBtn).not.toHaveAttribute('aria-busy', 'true', { timeout: 15_000 });
}

async function sendEnvelopeAndMintLink(page: Page, slug: string): Promise<string> {
  await page.getByTestId('sign-send-open-btn').click();
  const sendConfirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
  await expect(sendConfirmDialog).toBeVisible();
  await sendConfirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
  await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

  const linkCard = page.getByTestId('minted-zalo-links-card');
  const urlInput = linkCard.locator('[data-slot="copy-field"] input').first();
  const prevUrl = (await urlInput.count()) > 0 ? await urlInput.inputValue() : '';
  const mintResp = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/signer/create_link') && res.request().method() === 'POST',
  );
  await page.locator('[data-testid^="signer-row-"]').first().getByRole('button', { name: 'Chép link Zalo' }).click();
  expect((await mintResp).status()).toBe(200);
  await expect(linkCard).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => urlInput.inputValue(), { timeout: 15_000 }).not.toBe(prevUrl);
  const mintedLink = await urlInput.inputValue();
  expect(mintedLink).toContain('/-/sign#');
  expect(mintedLink).not.toContain(`/${slug}`);
  return mintedLink;
}

test.describe('eSign Slice 7c E2E', () => {
  test('Slice 7c-1: formula-bound VietQR deposit, sealing, PostSealBridgeCard, and Finance draft invoice', async ({
    page,
    browser,
  }) => {
    test.setTimeout(360_000);
    const email = newEmail('esign-s7c1');
    await signInNewUser(page, email);
    const slug = await createOrg(page, 'E2E eSign S7c1');

    // 1. Configure org VietQR deposit profile in Settings.
    const nav = page.getByRole('navigation', { name: 'Menu chính' });
    await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Cài đặt', exact: true }).click();
    await nav.getByRole('link', { name: 'Kết nối', exact: true }).click();
    await page.getByRole('link', { name: 'Chữ ký số & con dấu', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/settings`));

    await page.getByTestId('sign-settings-tab-deposit').click();
    const depositProfileForm = page.getByTestId('sign-deposit-profile-form');
    await expect(depositProfileForm).toBeVisible({ timeout: 30_000 });
    await depositProfileForm.getByTestId('hr-bank-select').selectOption('VCB');
    await depositProfileForm.getByTestId('sign-deposit-account-number').fill('0123456789');
    await depositProfileForm.getByTestId('sign-deposit-account-holder').fill('CONG TY TNHH E2E S7C1');
    await depositProfileForm.getByTestId('sign-deposit-finance-account').fill('1121.VCB');

    const saveProfileResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/depositProfile/upsert') && res.request().method() === 'POST',
    );
    await depositProfileForm.getByTestId('sign-deposit-profile-save-btn').click();
    expect((await saveProfileResp).status()).toBe(200);
    await expect(depositProfileForm.getByTestId('sign-deposit-profile-clear-btn')).toBeVisible({ timeout: 15_000 });

    // 2. Create draft envelope, place number + formula + signature fields, and attach 30% formula deposit.
    const contractTitle = `Hop dong Cong thuc S7c1 ${Date.now()}`;
    await createPdfEnvelopeAndWaitInspect(
      page,
      slug,
      contractTitle,
      'hop-dong-cong-thuc-s7c1.pdf',
      createMultiPageTextPdfBytes([
        [
          'HOP DONG CUNG CAP DICH VU VA DAT COC CONG THUC',
          'Ben A: Cong ty TNHH E2E S7c1',
          'Ben B: Tran Thi Binh',
          'Dat coc 30% tong gia tri sau thue ngay khi ky ket.',
        ],
      ]),
    );

    const signerName = 'Tran Thi Binh';
    const addSignerForm = page.getByTestId('add-signer-form');
    await addSignerForm.locator('#signer-name').fill(signerName);
    await addSignerForm.locator('#signer-delivery').selectOption('link');
    await addSignerForm.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText(signerName, { timeout: 15_000 });

    await page.getByTestId('palette-add-number').click();
    await page.getByLabel('Mã định danh ô (field key)').fill('gia_tri');

    await page.getByTestId('palette-add-formula').click();
    await page.getByLabel('Mã định danh ô (field key)').fill('tong_cong');
    await page.getByLabel('Biểu thức công thức').fill('ROUND(gia_tri * 1.1, 0)');

    await page.getByTestId('palette-add-signature').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(3);

    await saveEnvelopeFields(page);

    await page.getByTestId('sign-detail-tab-actions').click();
    await page.getByTestId('sign-deposit-enable-btn').click();
    await expect(page.getByTestId('sign-envelope-deposit-form')).toBeVisible();
    await page.getByTestId('sign-deposit-mode-formula').click();
    await page.getByTestId('sign-deposit-formula-field-select').selectOption('tong_cong');
    await page.getByTestId('sign-deposit-percent-input').fill('30');
    await page.getByTestId('sign-deposit-due-days-input').fill('3');
    await page.getByTestId('sign-deposit-note-input').fill('Coc 30% theo tong cong thuc');

    const saveDepositResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/deposit/set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-deposit-save-btn').click();
    expect((await saveDepositResp).status()).toBe(200);
    const memoInput = page.getByTestId('sign-deposit-memo-input');
    await expect(memoInput).toHaveValue(/^CK-[A-Z0-9]{6,12}$/, { timeout: 15_000 });
    const depositMemo = await memoInput.inputValue();

    await page.getByTestId('sign-detail-tab-documents').click();
    const mintedLink = await sendEnvelopeAndMintLink(page, slug);
    await page.getByTestId('sign-detail-tab-actions').click();
    const snapshotCard = page.getByTestId('sign-envelope-deposit-snapshot-card');
    await expect(snapshotCard).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('sign-deposit-snapshot-amount')).toContainText('Chờ tính (30% của tong_cong)');

    // 3. Complete ceremony on mobile 375x812 viewport and verify computed deposit (3,300,000 VND).
    const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mobilePage = await mobileCtx.newPage();

    try {
      await mobilePage.goto(mintedLink);
      await expect(mobilePage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => new URL(mobilePage.url()).hash).toBe('');
      await waitForPdfViewerReady(mobilePage);
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.getByPlaceholder('Nhập số (ví dụ: 1500000)...').first().fill('10000000');
      await expect(mobilePage.locator('[data-testid^="ceremony-formula-output-"]').first()).toContainText(
        '11,000,000 VND',
      );

      await completeTypedSignature(mobilePage, signerName);
      await mobilePage.getByTestId('ceremony-consent-checkbox').check();
      await mobilePage.getByTestId('ceremony-submit-btn').click();
      await expect(mobilePage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });

      // VCB has a sourced NAPAS BIN in VN_BANK_BINS (#6757), so formula completion
      // generates an offline EMVCo VietQR SVG alongside the computed VND amount.
      const ceremonyDepositCard = mobilePage.getByTestId('sign-ceremony-deposit-card');
      await expect(ceremonyDepositCard).toBeVisible({ timeout: 15_000 });
      await expect(mobilePage.getByTestId('sign-ceremony-deposit-qr-svg')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-ceremony-deposit-manual-notice')).toHaveCount(0);
      await expect(mobilePage.getByTestId('sign-ceremony-deposit-amount')).toHaveText(/^3\.300\.000[\s\u00a0]₫$/);
      await expect(mobilePage.getByTestId('sign-ceremony-deposit-account')).toHaveText('0123456789');
      await expect(mobilePage.getByTestId('sign-ceremony-deposit-memo')).toHaveText(depositMemo);
      await assertNoHorizontalOverflow(mobilePage);
    } finally {
      await mobileCtx.close();
    }

    // 4. Verify host seals, computed deposit snapshot updates, PostSealBridgeCard renders, and Finance invoice draft saves.
    await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });

    await page.getByTestId('sign-detail-tab-audit').click();
    const evidenceCard = page.getByTestId('sign-evidence-card');
    await expect(evidenceCard).toBeVisible();
    const evidenceText = (await evidenceCard.textContent()) ?? '';
    const certCode = evidenceText.match(/CS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0] ?? '';
    expect(certCode).toMatch(/^CS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    await page.getByTestId('sign-detail-tab-actions').click();
    await expect(page.getByTestId('sign-deposit-snapshot-amount')).toHaveText(/^3\.300\.000[\s\u00a0]₫$/);

    const bridgeCard = page.getByTestId('sign-post-seal-bridge-card');
    await expect(bridgeCard).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('post-seal-contract-total')).toHaveText(/^11\.000\.000[\s\u00a0]₫$/);
    await expect(bridgeCard).toContainText(/3\.300\.000/);

    await page.getByTestId('post-seal-create-invoice-btn').click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/sales-invoices`), { timeout: 20_000 });

    const invoiceForm = page.getByTestId('invoice-form');
    await expect(invoiceForm).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('invoice-acceptance-prefill-note')).toContainText(certCode);
    await expect(page.getByTestId('invoice-acceptance-prefill-note')).toContainText(`Coc ${depositMemo}`);
    await expect(invoiceForm.getByLabel('Tên hàng hóa, dịch vụ').first()).toHaveValue(
      `Thanh toan theo hop dong: ${contractTitle} (${certCode} · Coc ${depositMemo})`,
    );

    // Pre-tax unit price 10,000,000 + default 10% VAT = 11,000,000 VND matching the sealed contract total.
    await invoiceForm.getByLabel('Đơn giá').first().fill('10000000');
    await expect(page.getByTestId('invoice-total')).toContainText(/11\.000\.000/, { timeout: 15_000 });
    const saveInvoiceBtn = page.getByTestId('invoice-save');
    await expect(saveInvoiceBtn).toBeEnabled({ timeout: 15_000 });
    await saveInvoiceBtn.click();

    await expect(invoiceForm).toBeHidden({ timeout: 15_000 });
    const draftRow = page.getByTestId('invoice-draft').first();
    await expect(draftRow).toContainText('Bản nháp');
    await expect(draftRow).toContainText(/11\.000\.000/);

    await page.reload();
    await expect(page.getByTestId('invoice-draft').first()).toContainText('Bản nháp', { timeout: 20_000 });
    await expect(page.getByTestId('invoice-draft').first()).toContainText(/11\.000\.000/);
  });

  test('Slice 7c-4 & 7c-5: Contract Vault portfolio rollup + page-2 search, and per-envelope + quarterly Audit Dossier ZIP', async ({
    page,
    browser,
  }) => {
    test.setTimeout(360_000);
    const email = newEmail('esign-s7c45');
    await signInNewUser(page, email);
    const slug = await createOrg(page, 'E2E eSign S7c45');

    // 1. Upload and seal a 2-page PDF with distinct searchable tokens on Page 1 vs Page 2.
    const contractTitle = `Hop dong Danh muc S7c45 ${Date.now()}`;
    const page2Token = `warrantyClausePageTwo${Date.now()}`;
    const envelopeId = await createPdfEnvelopeAndWaitInspect(
      page,
      slug,
      contractTitle,
      'hop-dong-hai-trang-s7c45.pdf',
      createMultiPageTextPdfBytes([
        [
          'HOP DONG DICH VU HAI TRANG - TRANG MOT',
          'Ben A: Cong ty TNHH E2E Danh Muc',
          'Ben B: Le Van Cuong',
          'Dieu 1: Pham vi cung cap dich vu co ban.',
        ],
        [
          'PHU LUC DIEU KHOAN BAO HANH - TRANG HAI',
          `Ma tham chieu doc quyen trang hai: ${page2Token}`,
          'Thoi han bao hanh ky thuat la 24 thang ke tu ngay nghiem thu.',
        ],
      ]),
    );

    const signerName = 'Le Van Cuong';
    const addSignerForm = page.getByTestId('add-signer-form');
    await addSignerForm.locator('#signer-name').fill(signerName);
    await addSignerForm.locator('#signer-delivery').selectOption('link');
    await addSignerForm.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText(signerName, { timeout: 15_000 });

    await page.getByTestId('palette-add-signature').click();
    await saveEnvelopeFields(page);

    const mintedLink = await sendEnvelopeAndMintLink(page, slug);

    const signerCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const signerPage = await signerCtx.newPage();
    try {
      await signerPage.goto(mintedLink);
      await expect(signerPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
      await waitForPdfViewerReady(signerPage);
      await completeTypedSignature(signerPage, signerName);
      await signerPage.getByTestId('ceremony-consent-checkbox').check();
      await signerPage.getByTestId('ceremony-submit-btn').click();
      await expect(signerPage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
    } finally {
      await signerCtx.close();
    }

    await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });

    await page.getByTestId('sign-detail-tab-audit').click();
    const evidenceCard = page.getByTestId('sign-evidence-card');
    await expect(evidenceCard).toBeVisible();
    const certCode = ((await evidenceCard.textContent()) ?? '').match(/CS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0] ?? '';
    expect(certCode).toMatch(/^CS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // 2. Slice 7c-5 (per-envelope ZIP): download from envelope detail and verify sealed.pdf SHA-256 + manifest.
    const singleZipPromise = page.waitForEvent('download');
    await page.getByTestId('sign-download-dossier-zip-btn').click();
    const singleZipDownload = await singleZipPromise;
    const singleZipPath = await singleZipDownload.path();
    expect(singleZipPath).toBeTruthy();
    const singleZipBytes = await fs.readFile(singleZipPath!);
    verifyDossierZipArchive(singleZipBytes, {
      mode: 'single',
      envelopeId,
      contractTitle,
      certCode,
    });

    // 3. Slice 7c-4: verify ContractVaultBar portfolio rollup, Page 2 search, and AI-off Vy notice.
    await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Hồ sơ ký', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes$`));
    await page.reload();

    const vaultCard = page.getByTestId('sign-contract-vault-card');
    await expect(vaultCard).toBeVisible({ timeout: 20_000 });
    const portfolioSummary = page.getByTestId('sign-vault-portfolio-summary');
    await expect(portfolioSummary).toBeVisible({ timeout: 20_000 });
    await expect(portfolioSummary).toContainText('Hợp đồng (1)');
    await expect(portfolioSummary).toContainText('0 đang ký / 1 hoàn tất / 0 nháp / 0 đã đóng');

    await page.getByTestId('sign-vault-question-input').fill(page2Token);
    await page.getByTestId('sign-vault-search-btn').click();

    const matchesBox = page.getByTestId('sign-vault-matches');
    await expect(matchesBox).toBeVisible({ timeout: 20_000 });
    const matchedRow = page.getByTestId(`sign-vault-match-${envelopeId}`);
    await expect(matchedRow).toBeVisible();
    await expect(matchedRow).toContainText(contractTitle);
    await expect(matchedRow).toContainText('Trang 2');
    await expect(matchedRow).toContainText(page2Token);

    // AI off (#6170): the Vy ask button says so before the click (disabled with its reason); the search results stay.
    const vaultAsk = page.getByTestId('sign-vault-ask-btn');
    await expect(vaultAsk).toHaveAttribute('aria-disabled', 'true');
    await expect(vaultAsk).toHaveAttribute('data-ai-blocked', 'off');
    await expect(page.getByTestId('sign-vault-ai-notice')).toHaveCount(0);
    await expect(matchedRow).toBeVisible();

    // 4. Slice 7c-5 (quarterly AuditDossierDialog ZIP): verify quarter filtering, AI-off Vy notice, and bundle ZIP.
    await page.getByTestId('sign-tools-menu-btn').click();
    await page.getByTestId('sign-open-audit-dossier-btn').click();
    const dossierDialog = page.getByTestId('sign-audit-dossier-dialog');
    await expect(dossierDialog).toBeVisible();

    await dossierDialog.getByRole('button', { name: 'Quý trước', exact: true }).click();
    await expect(page.getByTestId('sign-audit-dossier-summary')).toContainText('Tổng khớp: 0', { timeout: 20_000 });
    await expect(dossierDialog).toContainText('Không có hồ sơ nào khớp bộ lọc hiện tại.');
    await expect(page.getByTestId('sign-audit-dossier-download-btn')).toBeDisabled();

    await dossierDialog.getByRole('button', { name: 'Quý hiện tại', exact: true }).click();
    await expect(page.getByTestId('sign-audit-dossier-summary')).toContainText('Tổng khớp: 1', { timeout: 20_000 });
    await expect(page.getByTestId(`sign-dossier-row-${envelopeId}`)).toContainText(certCode);
    const expectedDateFrom = await dossierDialog.locator('#sign-dossier-date-from').inputValue();
    const expectedDateTo = await dossierDialog.locator('#sign-dossier-date-to').inputValue();

    // AI off (#6170): the dossier's Vy button says so before the click; the system cross-check table works as before.
    const dossierVy = page.getByTestId('sign-audit-dossier-vy-btn');
    await expect(dossierVy).toHaveAttribute('aria-disabled', 'true');
    await expect(dossierVy).toHaveAttribute('data-ai-blocked', 'off');

    const downloadBundleBtn = page.getByTestId('sign-audit-dossier-download-btn');
    await expect(downloadBundleBtn).toBeEnabled();
    const bundleZipPromise = page.waitForEvent('download');
    await downloadBundleBtn.click();
    const bundleZipDownload = await bundleZipPromise;
    const bundleZipPath = await bundleZipDownload.path();
    expect(bundleZipPath).toBeTruthy();
    const bundleZipBytes = await fs.readFile(bundleZipPath!);
    verifyDossierZipArchive(bundleZipBytes, {
      mode: 'bundle',
      envelopeId,
      contractTitle,
      certCode,
      dateFrom: expectedDateFrom,
      dateTo: expectedDateTo,
    });
  });

  test('Slice 7c-2: OTP-gated 360px ceremony Clause Q&A drawer, internal reply & resolve, and tracked revision envelope', async ({
    page,
    browser,
  }) => {
    test.setTimeout(360_000);
    const ownerEmail = newEmail('esign-s7c2-owner');
    const signerEmail = newEmail('esign-s7c2-signer');
    await signInNewUser(page, ownerEmail);
    const slug = await createOrg(page, 'E2E eSign S7c2');

    const parentTitle = `Hop dong Dam phan S7c2 ${Date.now()}`;
    const parentEnvelopeId = await createPdfEnvelopeAndWaitInspect(
      page,
      slug,
      parentTitle,
      'hop-dong-dam-phan-s7c2.pdf',
      createMultiPageTextPdfBytes([
        [
          'SERVICE AGREEMENT FOR CLAUSE NEGOTIATION',
          'Party A: Ludy Pilot Partner Co., Ltd.',
          'Party B: Pham Minh Duc',
          'Clause 3: Payment term net 30 days in one lump sum.',
        ],
      ]),
    );

    // Clause Q&A requires email OTP verification on the signer.
    const signerName = 'Pham Minh Duc';
    const addSignerForm = page.getByTestId('add-signer-form');
    await addSignerForm.locator('#signer-name').fill(signerName);
    await addSignerForm.locator('#signer-email').fill(signerEmail);
    await addSignerForm.locator('#signer-delivery').selectOption('link');
    await addSignerForm.getByRole('checkbox', { name: 'Yêu cầu xác thực OTP qua email' }).check();
    await addSignerForm.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText(signerName, { timeout: 15_000 });

    await page.getByTestId('palette-add-signature').click();
    await saveEnvelopeFields(page);

    const mintedLink = await sendEnvelopeAndMintLink(page, slug);

    // Open external ceremony at 360px mobile viewport, complete Mailpit email OTP, and submit clause question.
    const mobileCtx = await browser.newContext({ viewport: { width: 360, height: 800 } });
    const mobilePage = await mobileCtx.newPage();

    try {
      await mobilePage.goto(mintedLink);
      await expect(mobilePage.getByTestId('sign-ceremony-otp')).toBeVisible({ timeout: 20_000 });
      await expect.poll(() => new URL(mobilePage.url()).hash).toBe('');
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.getByTestId('otp-request-btn').click();
      let otpCode = '';
      await expect
        .poll(
          async () => {
            const mail = await latestMailTo(signerEmail);
            const match = (mail?.Text ?? mail?.HTML ?? '').match(/\b(\d{6})\b/);
            otpCode = match?.[1] ?? '';
            return otpCode;
          },
          { message: '6-digit email OTP in Mailpit', timeout: 60_000 },
        )
        .toMatch(/^\d{6}$/);

      await mobilePage.getByTestId('otp-code-input').fill(otpCode);
      await mobilePage.getByTestId('otp-verify-btn').click();

      await expect(mobilePage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 20_000 });
      await waitForPdfViewerReady(mobilePage);
      await assertNoHorizontalOverflow(mobilePage);

      // Verify Tab keyboard reachability, Enter open, accessible labels, and Escape focus return on the 360px drawer.
      const commentsTrigger = mobilePage.getByTestId('ceremony-comments-trigger');
      await expect(commentsTrigger).toBeVisible();
      await mobilePage.evaluate(() => {
        (document.activeElement as HTMLElement | null)?.blur();
      });
      for (let i = 0; i < 15; i += 1) {
        await mobilePage.keyboard.press('Tab');
        if (await commentsTrigger.evaluate((el) => el === document.activeElement)) break;
      }
      await expect(commentsTrigger).toBeFocused();
      await mobilePage.keyboard.press('Enter');

      const commentsDrawer = mobilePage.getByTestId('ceremony-comments-drawer');
      await expect(commentsDrawer).toBeVisible();
      await expect(mobilePage.getByTestId('ceremony-comment-context')).toContainText('Tài liệu 1 - Trang 1');
      await assertNoHorizontalOverflow(mobilePage);

      const questionQuote = 'Payment term net 30 days in one lump sum.';
      const questionBody = 'Can we split payment 50% upfront and 50% upon acceptance?';
      await commentsDrawer.getByLabel('Trích đoạn điều khoản (tùy chọn)').fill(questionQuote);
      await commentsDrawer.getByLabel('Câu hỏi của bạn').fill(questionBody);
      await commentsDrawer.getByRole('button', { name: 'Gửi câu hỏi' }).click();

      const commentsList = mobilePage.getByTestId('ceremony-comments-list');
      await expect(commentsList).toContainText(questionBody, { timeout: 15_000 });
      await expect(commentsList).toContainText(questionQuote);
      await expect(commentsList).toContainText('Đang mở');
      await expect(mobilePage.getByTestId('ceremony-comments-count')).toHaveText('1');

      await mobilePage.keyboard.press('Escape');
      await expect(commentsDrawer).toHaveCount(0);
      await expect(commentsTrigger).toBeFocused({ timeout: 10_000 });

      // Internal owner views EnvelopeCommentsCard, tests AI-off Vy draft notice, replies, and resolves.
      await page.reload();
      await page.getByTestId('sign-detail-tab-actions').click();
      const internalCard = page.getByTestId('envelope-comments-card');
      await expect(internalCard).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('envelope-comments-open-badge')).toHaveText('1 đang mở');

      const internalThread = internalCard.locator('[data-testid^="envelope-comment-thread-"]').first();
      await expect(internalThread).toContainText(signerName);
      await expect(internalThread).toContainText(questionQuote);
      await expect(internalThread).toContainText(questionBody);

      // AI off (#6170): the Vy draft reply button says so before the click; manual reply and resolve stay live.
      const vyDraftBtn = internalThread.locator('[data-testid^="envelope-comment-vy-draft-"]').first();
      await expect(vyDraftBtn).toHaveAttribute('aria-disabled', 'true');
      await expect(vyDraftBtn).toHaveAttribute('data-ai-blocked', 'off');
      await expect(internalThread.locator('[data-testid^="envelope-comment-ai-notice-"]')).toHaveCount(0);

      const replyText = 'Agreed: we will update Clause 3 to 50% upfront and 50% on delivery.';
      await internalThread.locator('[data-testid^="envelope-comment-reply-input-"]').first().fill(replyText);
      await internalThread.locator('[data-testid^="envelope-comment-reply-submit-"]').first().click();

      await expect(internalThread).toContainText(replyText, { timeout: 15_000 });
      await expect(internalThread).toContainText('Đã trả lời');

      await internalThread.locator('[data-testid^="envelope-comment-resolve-"]').first().click();
      await expect(internalThread).toContainText('Đã xử lý', { timeout: 15_000 });
      await expect(page.getByTestId('envelope-comments-open-badge')).toHaveCount(0);

      // Signer re-opens Clause Q&A drawer and sees the owner's reply + resolved status.
      await commentsTrigger.click();
      await expect(commentsDrawer).toBeVisible();
      await expect(commentsList).toContainText(replyText, { timeout: 15_000 });
      await expect(commentsList).toContainText('Đã xử lý');
    } finally {
      await mobileCtx.close();
    }

    // Internal owner creates a tracked revision envelope linked to the parent and voids the parent.
    await page.getByTestId('sign-detail-revision-btn').click();
    const revisionDialog = page.getByTestId('sign-revision-dialog');
    await expect(revisionDialog).toBeVisible();
    await expect(page.getByTestId('revision-title-input')).toHaveValue(`${parentTitle} (Bản sửa đổi)`);
    await page.getByTestId('revision-message-input').fill('Updated Clause 3 to 50/50 milestone payment');
    await page.getByTestId('revision-void-parent-checkbox').check();
    await page.getByTestId('revision-submit-btn').click();

    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/(?!${parentEnvelopeId}$)[^/]+$`), {
      timeout: 20_000,
    });
    await expect(page.getByRole('heading', { name: `${parentTitle} (Bản sửa đổi)` })).toBeVisible();
    await expect(page.getByText('Bản nháp', { exact: true }).first()).toBeVisible();

    await page.getByTestId('sign-detail-tab-obligations').click();
    const lineageCard = page.getByTestId('sign-lineage-card');
    await expect(lineageCard).toBeVisible({ timeout: 15_000 });
    const ancestorsBox = page.getByTestId('sign-lineage-ancestors');
    await expect(ancestorsBox).toBeVisible();
    await expect(ancestorsBox).toContainText('Hợp đồng gốc');
    await expect(ancestorsBox).toContainText('Đã hủy');
    await expect(page.getByTestId(`sign-lineage-link-${parentEnvelopeId}`)).toContainText(parentTitle);
  });
});
