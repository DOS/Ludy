// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 13b (#6722):
 * 1. Visual Side-by-Side & Inline Redline Diff Viewer + 1-click Lineage Compare ("So sánh với bản trước")
 *    on desktop and 375x812 mobile viewport (zero horizontal overflow, >= 44px touch targets).
 * 2. Dynamic multi-line .docx Quote Table Editor on /o/$slug/sign/templates:
 *    - Upload .docx containing scalar {{customer_name}} + repeating {{items.*}} table row
 *    - Verify SignQuoteTableEditor renders, hides raw items.* scalar inputs, adds/edits 2 rows,
 *      displays exact decimal.js subtotal/VAT/grand total preview, instantiates cleanly,
 *      and has zero horizontal overflow at 375x812.
 */

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 13b Redline Diff E2E'];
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

function ieeeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries: readonly { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = ieeeCrc32(data);
    const size = data.byteLength;
    const flags = 0x0800;
    const method = 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.byteLength + nameBytes.byteLength + size;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralDir, eocd]);
}

function createQuoteTableDocxBytes(): Buffer {
  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '</Types>',
  ].join('');

  const relsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    '</Relationships>',
  ].join('');

  const documentXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
    '<w:p><w:r><w:t>BAO GIA DICH VU</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>Khach hang: {{customer_name}}</w:t></w:r></w:p>',
    '<w:tbl>',
    '<w:tr><w:tc><w:p><w:r><w:t>STT</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Hang muc</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>SL</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Don gia</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Thanh tien</w:t></w:r></w:p></w:tc></w:tr>',
    '<w:tr><w:tc><w:p><w:r><w:t>{{items.no}}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>{{items.description}}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>{{items.qty}}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>{{items.unit_price}}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>{{items.line_total}}</w:t></w:r></w:p></w:tc></w:tr>',
    '</w:tbl>',
    '<w:p><w:r><w:t>Tong cong: {{items_grand_total}} VND</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>Dai dien ky: {{signature, r1}}</w:t></w:r></w:p>',
    '</w:body></w:document>',
  ].join('');

  return buildStoredZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
  ]);
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

async function assertMinTouchHeight(locator: Locator, minHeight = 44): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 20_000 });
  await locator.scrollIntoViewIfNeeded();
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

test('eSign Slice 13b: Visual Redline Diff, 1-Click Lineage Compare, and Multi-Line .docx Quote Table Editor (#6722)', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-slice13b-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Slice 13b');
  await enableSignApp(page, slug);

  let v2EnvelopeUrl = '';

  await test.step('create v1 envelope and v2 tracked revision, then verify 1-click lineage redline diff on desktop & 375x812 mobile', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-v1.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes([
        'Dieu 1: Pham vi dich vu tu van doanh nghiep.',
        'Dieu 2: Gia tri hop dong 100.000.000 VND thanh toan trong 15 ngay.',
        'Dieu 3: Dai dien Ben B la Nguyen Van A.',
      ]),
    });
    await page.locator('#sign-new-title').fill(`Hop dong v1 S13b ${Date.now()}`);
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`));
    const v1EnvelopeUrl = page.url();

    await expect
      .poll(
        async () => {
          const ok = await page.getByText('PDF đạt chuẩn', { exact: true }).isVisible();
          if (!ok) await page.reload();
          return ok;
        },
        { message: 'v1 PDF inspect to pass', timeout: 60_000, intervals: [1500, 2500, 3500] },
      )
      .toBe(true);

    // Create a tracked revision v2 from v1.
    await page.getByTestId('sign-detail-revision-btn').click();
    await expect(page.getByTestId('sign-revision-dialog')).toBeVisible();
    await page.getByTestId('revision-title-input').fill(`Hop dong v2 S13b ${Date.now()}`);
    await page.getByTestId('revision-file-input').setInputFiles({
      name: 'hop-dong-v2.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes([
        'Dieu 1: Pham vi dich vu tu van doanh nghiep.',
        'Dieu 2: Gia tri hop dong 120.000.000 VND thanh toan trong 30 ngay.',
        'Dieu 3: Dai dien Ben B la Tran Thi B.',
      ]),
    });
    await page.getByTestId('revision-submit-btn').click();
    await expect(page).not.toHaveURL(v1EnvelopeUrl, { timeout: 30_000 });
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`));

    await expect
      .poll(
        async () => {
          const ok = await page.getByText('PDF đạt chuẩn', { exact: true }).isVisible();
          if (!ok) await page.reload();
          return ok;
        },
        { message: 'v2 PDF inspect to pass', timeout: 60_000, intervals: [1500, 2500, 3500] },
      )
      .toBe(true);

    v2EnvelopeUrl = page.url();

    // 1-click compare on desktop via EnvelopeLineageCard.
    await page.getByTestId('sign-detail-tab-obligations').click();
    const compareBtn = page.getByTestId('lineage-compare-prev-btn');
    await expect(compareBtn).toBeVisible({ timeout: 20_000 });
    await compareBtn.click();

    await expect(page.getByTestId('sign-diff-results')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('diff-mode-inline')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-diff-seg="removed"]').first()).toBeVisible();
    await expect(page.locator('[data-diff-seg="added"]').first()).toBeVisible();

    // Switch to side-by-side 2-column mode.
    await page.getByTestId('diff-mode-side-by-side').click();
    await expect(page.getByTestId('diff-mode-side-by-side')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-testid^="diff-sbs-hunk-"]').first()).toBeVisible();

    // Material filter chip shows material count and filters hunks.
    await expect(page.getByTestId('diff-material-count-badge')).toBeVisible();
    await page.getByTestId('diff-filter-material').click();
    await expect(page.getByTestId('diff-filter-material')).toHaveAttribute('aria-pressed', 'true');

    // 1-click copy summary button.
    await page.getByTestId('diff-copy-summary-btn').click();

    // Close desktop diff dialog and verify 375x812 mobile viewport on the same authenticated page.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('sign-diff-results')).toHaveCount(0);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(v2EnvelopeUrl);
    await page.getByTestId('sign-detail-tab-obligations').click();
    const mobileCompareBtn = page.getByTestId('lineage-compare-prev-btn');
    await assertMinTouchHeight(mobileCompareBtn);
    await assertNoHorizontalOverflow(page);

    await mobileCompareBtn.click();
    await expect(page.getByTestId('sign-diff-results')).toBeVisible({ timeout: 30_000 });
    await assertMinTouchHeight(page.getByTestId('diff-mode-inline'));
    await assertMinTouchHeight(page.getByTestId('diff-mode-side-by-side'));
    await assertMinTouchHeight(page.getByTestId('diff-filter-material'));
    await assertMinTouchHeight(page.getByTestId('diff-copy-summary-btn'));
    await assertNoHorizontalOverflow(page);

    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1366, height: 768 });
  });

  await test.step('upload .docx quote table template, edit multi-line rows on 375x812 mobile, and instantiate cleanly', async () => {
    await page.goto(`/o/${slug}/sign/templates`);
    await page.getByTestId('sign-tpl-new-btn').click();
    await expect(page.getByRole('dialog', { name: 'Tạo mẫu tài liệu ký kết' })).toBeVisible();

    const tplTitle = `Mau bao gia da dong S13b ${Date.now()}`;
    await page.locator('#sign-tpl-create-file').setInputFiles({
      name: 'bao-gia-da-dong-s13b.docx',
      mimeType: DOCX_MIME,
      buffer: createQuoteTableDocxBytes(),
    });
    await expect(page.getByTestId('sign-docx-converted-ready')).toBeVisible({ timeout: 60_000 });
    await page.locator('#sign-tpl-create-title').fill(tplTitle);

    const createTplPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/create') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-create-submit-btn').click();
    const createTplRes = await createTplPromise;
    expect(createTplRes.status()).toBe(200);
    const {
      json: { templateId },
    } = (await createTplRes.json()) as { json: { templateId: string } };

    await expect(page.getByText('Đang kiểm tra tệp PDF nguồn...')).toHaveCount(0, { timeout: 60_000 });
    await page.getByTestId('sign-tpl-add-role-btn').click();
    const rolesRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/roles_set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-save-roles-btn').click();
    expect((await rolesRespPromise).status()).toBe(200);

    const activateBtn = page.getByTestId('sign-tpl-activate-btn');
    await expect(activateBtn).toBeEnabled({ timeout: 30_000 });
    const activatePromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/update') && res.request().method() === 'POST',
    );
    await activateBtn.click();
    expect((await activatePromise).status()).toBe(200);

    // Test multi-line Quote Table Editor & instantiation at 375x812 mobile viewport on the same authenticated page.
    await page.setViewportSize({ width: 375, height: 812 });
    const tplItem = page.getByTestId(`sign-tpl-item-${templateId}`);
    await expect(tplItem).toBeVisible({ timeout: 20_000 });
    await tplItem.click();

    const instBtn = page.getByTestId('sign-tpl-instantiate-btn');
    await expect(instBtn).toBeVisible({ timeout: 15_000 });
    await instBtn.click();

    await expect(page.getByTestId('sign-quote-table-editor')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('sign-tpl-merge-var-input-customer_name')).toBeVisible();
    await expect(page.getByTestId('sign-tpl-merge-var-input-items.description')).toHaveCount(0);

    await page.getByTestId('sign-tpl-merge-var-input-customer_name').fill('Cong ty Minh Anh E2E');

    // Row 0: 2 * 1,500,000 - 10% = 2,700,000 + 8% VAT (216,000) = 2,916,000
    await page.getByTestId('quote-row-0-description').fill('Thiet ke website');
    await page.getByTestId('quote-row-0-unit').fill('Goi');
    await page.getByTestId('quote-row-0-quantity').fill('2');
    await page.getByTestId('quote-row-0-unit-price').fill('1500000');
    await page.getByTestId('quote-row-0-discount').fill('10');
    await page.getByTestId('quote-row-0-vat').fill('8');

    // Add Row 1: 1 * 500,000 + 10% VAT (50,000) = 550,000
    const addRowBtn = page.getByTestId('quote-table-add-row-btn');
    await assertMinTouchHeight(addRowBtn);
    await addRowBtn.click();
    await page.getByTestId('quote-row-1-description').fill('Bao tri he thong');
    await page.getByTestId('quote-row-1-unit').fill('Thang');
    await page.getByTestId('quote-row-1-quantity').fill('1');
    await page.getByTestId('quote-row-1-unit-price').fill('500000');
    await page.getByTestId('quote-row-1-discount').fill('0');
    await page.getByTestId('quote-row-1-vat').fill('10');

    await expect(page.getByTestId('quote-table-subtotal')).toContainText('3.200.000 VND');
    await expect(page.getByTestId('quote-table-vat')).toContainText('266.000 VND');
    await expect(page.getByTestId('quote-table-grand-total')).toContainText('3.466.000 VND');
    await assertNoHorizontalOverflow(page);

    await page.locator('#sign-tpl-inst-name-r1').fill('Nguyen Van Khach');
    const instRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/instantiate') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-inst-submit-btn').click();
    const instResp = await instRespPromise;
    expect(instResp.status()).toBe(200);
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`));
  });
});
