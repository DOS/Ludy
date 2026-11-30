// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 7a (DOS/Ludy #5582).
 *
 * Test 1 covers Slice 7a-1: pure-JS .docx upload with split-run merge variables
 * (`{{ten_cong_ty}}`, `{{gia_tri}}`) plus `{{signature, r1}}`, detected variable badges
 * on /sign/templates, direct-link & Public Hub rejection for parameterized templates,
 * deterministic CRM contact auto-fill (AI off) alongside zero-width brace injection
 * neutralization (`{\u200b{signature, r2}\u200b}` -> zero `r2` tag), isolated
 * unauthenticated 375x812 mobile ceremony (`Referrer-Policy: no-referrer`, fragment
 * scrubbing), and sealed PDF download & SHA-256 verification.
 *
 * Test 2 covers Slice 7a-2: multi-document template bundle (Doc 1 .docx + Doc 2 .docx),
 * SignTemplatePacketManager tabs, document reorder control, direct-link block when
 * docCount > 1, per-document field placement, bundle instantiation filling all variables,
 * multi-doc envelope verification, isolated 375x812 mobile ceremony, and unified SHA-256
 * sealing with certificate.json and PDF /Outlines bookmark inspection.
 */

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function ieeeCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    c = (CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

/**
 * Pure-JS minimal ZIP builder (STORE method 0, IEEE 802.3 CRC-32, UTF-8 names)
 * matching apps/extract/src/zip.ts central directory, local header, and EOCD checks.
 */
function buildStoredZip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = ieeeCrc32(data);
    const size = data.byteLength;
    const flags = 0x0800; // UTF-8 filename flag
    const method = 0; // STORE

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

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

type DocxParagraphSpec = string | readonly string[];

function createMinimalDocxBytes(input: { title: string; paragraphs: readonly DocxParagraphSpec[] }): Buffer {
  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.relationships+xml"/>',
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

  const renderParagraph = (spec: DocxParagraphSpec): string => {
    const runs = typeof spec === 'string' ? [spec] : spec;
    return `<w:p>${runs.map((r) => `<w:r><w:t xml:space="preserve">${escapeXml(r)}</w:t></w:r>`).join('')}</w:p>`;
  };

  const bodyParagraphs = [
    `<w:p><w:r><w:rPr><w:b/><w:sz w:val="28"/></w:rPr><w:t>${escapeXml(input.title)}</w:t></w:r></w:p>`,
    ...input.paragraphs.map(renderParagraph),
  ].join('');

  const documentXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    `<w:body>${bodyParagraphs}</w:body>`,
    '</w:document>',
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

async function completeTypedSignature(page: Page, signerName: string): Promise<void> {
  await page.locator('[data-testid^="ceremony-sign-btn-"]', { hasText: 'Bấm để ký' }).first().click();
  await page
    .getByRole('tab', { name: 'Gõ tên' })
    .or(page.getByRole('button', { name: 'Gõ tên' }))
    .click();
  await page.locator('#typed-signature-input').fill(signerName);
  await page.getByTestId('signature-pad-apply').click();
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

interface SealedPdfInspection {
  pages: Array<{ dict: string; text: string }>;
  bookmarks: Array<{ title: string; pageIndex: number }>;
}

/**
 * Inspects a pdf-lib sealed packet binary (including FlateDecode /ObjStm and /Contents streams)
 * to verify physical page order, A4 page sizing, and /Outlines bookmarks.
 */
function inspectSealedMultiDocPdf(pdfBytes: Buffer): SealedPdfInspection {
  const latin = pdfBytes.toString('latin1');
  const objects = new Map<number, { dict: string; stream?: Buffer }>();
  const objRe = /(\d+)\s+0\s+obj\b/g;
  let match: RegExpExecArray | null;

  while ((match = objRe.exec(latin)) !== null) {
    const id = Number(match[1]);
    let pos = objRe.lastIndex;
    while (pos < latin.length && /\s/.test(latin[pos] ?? '')) pos += 1;
    const endObjPos = latin.indexOf('endobj', pos);
    const streamKwPos = latin.indexOf('stream', pos);

    if (streamKwPos !== -1 && (endObjPos === -1 || streamKwPos < endObjPos)) {
      const dict = latin.slice(pos, streamKwPos).trim();
      let sStart = streamKwPos + 6;
      if (latin[sStart] === '\r' && latin[sStart + 1] === '\n') sStart += 2;
      else if (latin[sStart] === '\n') sStart += 1;
      const directLen = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
      const endStreamPos = latin.indexOf('endstream', sStart);
      const streamLen = directLen
        ? Number(directLen[1])
        : Math.max(0, (endStreamPos === -1 ? sStart : endStreamPos) - sStart);
      const rawStream = pdfBytes.subarray(sStart, sStart + streamLen);
      let stream = rawStream;
      if (/\/FlateDecode\b/.test(dict)) {
        try {
          stream = zlib.inflateSync(rawStream);
        } catch {
          stream = rawStream;
        }
      }
      objects.set(id, { dict, stream });

      if (/\/Type\s*\/ObjStm\b/.test(dict)) {
        const firstMatch = /\/First\s+(\d+)/.exec(dict);
        if (firstMatch) {
          const first = Number(firstMatch[1]);
          const header = stream
            .subarray(0, first)
            .toString('latin1')
            .trim()
            .split(/\s+/)
            .map(Number);
          const body = stream.subarray(first).toString('latin1');
          for (let k = 0; k + 1 < header.length; k += 2) {
            const embId = header[k]!;
            const off = header[k + 1]!;
            const nextOff = k + 3 < header.length ? header[k + 3]! : body.length;
            objects.set(embId, { dict: body.slice(off, nextOff).trim() });
          }
        }
      }
    } else if (endObjPos !== -1) {
      objects.set(id, { dict: latin.slice(pos, endObjPos).trim() });
    }
  }

  const rootMatch = [...latin.matchAll(/\/Root\s+(\d+)\s+0\s+R/g)].pop();
  if (!rootMatch) throw new Error('Missing /Root catalog reference in sealed PDF');
  const catalog = objects.get(Number(rootMatch[1]))?.dict ?? '';
  const pagesRootMatch = /\/Pages\s+(\d+)\s+0\s+R/.exec(catalog);
  if (!pagesRootMatch) throw new Error('Missing /Pages reference in sealed PDF catalog');

  const pageIds: number[] = [];
  const walkPages = (pid: number) => {
    const dict = objects.get(pid)?.dict ?? '';
    const kids = /\/Kids\s*\[([^\]]+)\]/.exec(dict);
    if (kids) {
      for (const rm of kids[1]!.matchAll(/(\d+)\s+0\s+R/g)) walkPages(Number(rm[1]));
    } else if (/\/Type\s*\/Page\b/.test(dict)) {
      pageIds.push(pid);
    }
  };
  walkPages(Number(pagesRootMatch[1]));

  const pages = pageIds.map((pid) => {
    const dict = objects.get(pid)?.dict ?? '';
    const refs: number[] = [];
    const cArr = /\/Contents\s*\[([^\]]+)\]/.exec(dict);
    if (cArr) {
      for (const rm of cArr[1]!.matchAll(/(\d+)\s+0\s+R/g)) refs.push(Number(rm[1]));
    } else {
      const cOne = /\/Contents\s+(\d+)\s+0\s+R/.exec(dict);
      if (cOne) refs.push(Number(cOne[1]));
    }
    const text = refs.map((cid) => objects.get(cid)?.stream?.toString('latin1') ?? '').join('\n');
    return { dict, text };
  });

  const bookmarks: Array<{ title: string; pageIndex: number }> = [];
  const outlinesRefM = /\/Outlines\s+(\d+)\s+0\s+R/.exec(catalog);
  if (outlinesRefM) {
    const outlinesDict = objects.get(Number(outlinesRefM[1]))?.dict ?? '';
    let cur = /\/First\s+(\d+)\s+0\s+R/.exec(outlinesDict)?.[1];
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const itemDict = objects.get(Number(cur))?.dict ?? '';
      const hexTitle = /\/Title\s*<([0-9A-Fa-f]+)>/.exec(itemDict);
      let title = '';
      if (hexTitle) {
        const hb = Buffer.from(hexTitle[1]!, 'hex');
        if (hb[0] === 0xfe && hb[1] === 0xff) {
          const codeUnits: number[] = [];
          for (let j = 2; j + 1 < hb.length; j += 2) {
            codeUnits.push((hb[j]! << 8) | hb[j + 1]!);
          }
          title = String.fromCharCode(...codeUnits);
        } else {
          title = hb.toString('latin1');
        }
      }
      const destRef = /\/Dest\s*\[\s*(\d+)\s+0\s+R/.exec(itemDict);
      bookmarks.push({
        title,
        pageIndex: destRef ? pageIds.indexOf(Number(destRef[1])) + 1 : -1,
      });
      cur = /\/Next\s+(\d+)\s+0\s+R/.exec(itemDict)?.[1];
    }
  }

  return { pages, bookmarks };
}

test.describe('eSign Slice 7a E2E', () => {
  test('Slice 7a-1: .docx split-run merge variables, direct-link block, deterministic CRM auto-fill, zero-width brace neutralization, and mobile ceremony', async ({
    page,
    browser,
  }) => {
    const email = newEmail('esign-s7a1');
    await signInNewUser(page, email);
    const slug = await createOrg(page, 'E2E eSign S7a1');

    // 1. Ensure both `sign` and `crm` apps are enabled on the org.
    await page.goto(`/o/${slug}/settings/apps`);
    const signSwitch = page.getByTestId('org-app-sign').getByRole('switch');
    const crmSwitch = page.getByTestId('org-app-crm').getByRole('switch');
    await expect(signSwitch).toBeVisible({ timeout: 20_000 });
    await expect(crmSwitch).toBeVisible({ timeout: 20_000 });
    if (!(await signSwitch.isChecked())) {
      await signSwitch.click();
    }
    if (!(await crmSwitch.isChecked())) {
      await crmSwitch.click();
    }
    await expect(signSwitch).toBeChecked();
    await expect(crmSwitch).toBeChecked();

    // 2. Create a CRM company contact so deterministic CRM auto-fill can pick it.
    const crmCompanyName = 'Công ty TNHH Ánh Dương';
    await page.goto(`/o/${slug}/companies`);
    await page.getByRole('button', { name: 'Thêm công ty', exact: true }).click();
    const panel = page.getByTestId('add-contact-panel');
    await expect(panel).toBeVisible();
    await panel.getByLabel('Tên', { exact: true }).fill(crmCompanyName);
    await panel.getByLabel('Mã số thuế').fill('0312345678');
    await panel.getByRole('button', { name: 'Lưu', exact: true }).click();
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Mở ${crmCompanyName}`, exact: true })).toBeVisible();

    // 3. Navigate to /sign/templates and upload a pure-JS .docx with split-run merge variables + {{signature, r1}}.
    await page.goto(`/o/${slug}/sign/templates`);
    await page.getByTestId('sign-tpl-new-btn').click();
    const createDialog = page.getByRole('dialog', { name: 'Tạo mẫu tài liệu ký kết' });
    await expect(createDialog).toBeVisible();

    const templateTitle = `Mau hop dong bien S7a1 ${Date.now()}`;
    await page.locator('#sign-tpl-create-file').setInputFiles({
      name: 'hop-dong-bien-s7a1.docx',
      mimeType: DOCX_MIME,
      buffer: createMinimalDocxBytes({
        title: 'HỢP ĐỒNG DỊCH VỤ CÓ BIẾN TRỘN',
        paragraphs: [
          ['Bên B (Khách hàng): ', '{{ten_', 'cong_ty}}'],
          ['Giá trị hợp đồng: ', '{{gia', '_tri}}'],
          'Đại diện Bên B ký tên: {{signature, r1}}',
        ],
      }),
    });

    await expect(page.getByTestId('sign-docx-converted-ready')).toBeVisible({ timeout: 60_000 });
    await page.locator('#sign-tpl-create-title').fill(templateTitle);

    const createTplRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/create') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-create-submit-btn').click();
    const createTplResp = await createTplRespPromise;
    expect(createTplResp.status()).toBe(200);
    const {
      json: { templateId },
    } = (await createTplResp.json()) as { json: { templateId: string } };

    // Wait for template PDF inspection to finish and detected variable badges to render cleanly.
    const activateBtn = page.getByTestId('sign-tpl-activate-btn');
    await expect(page.getByText('Đang kiểm tra tệp PDF nguồn...')).toHaveCount(0, { timeout: 60_000 });
    await expect(activateBtn).toBeEnabled({ timeout: 30_000 });

    const mergeVarsCard = page.getByTestId('sign-tpl-merge-variables');
    await expect(mergeVarsCard).toBeVisible();
    await expect(mergeVarsCard).toContainText('{{ten_cong_ty}}');
    await expect(mergeVarsCard).toContainText('{{gia_tri}}');
    await expect(page.getByTestId(`sign-tpl-item-${templateId}`)).toContainText('2 biến Word');

    // Configure role r1, apply {{signature, r1}} detected tag, save fields, and activate template.
    await page.getByTestId('sign-tpl-add-role-btn').click();
    const rolesRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/roles_set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-save-roles-btn').click();
    expect((await rolesRespPromise).status()).toBe(200);

    await expect(page.getByTestId('sign-tpl-detected-tags-banner')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('sign-tpl-apply-detected-tags-btn').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);

    const fieldsRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/fields_set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-save-fields-btn').click();
    expect((await fieldsRespPromise).status()).toBe(200);

    const activateRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/update') && res.request().method() === 'POST',
    );
    await activateBtn.click();
    expect((await activateRespPromise).status()).toBe(200);

    // 4. Verify direct-link / Public Hub toggles are blocked when merge_variables_json is non-empty.
    const directLinkCard = page.getByTestId('sign-tpl-direct-link-card');
    await expect(directLinkCard).toBeVisible();
    await expect(directLinkCard).toContainText(
      'Mẫu Word có chứa biến trộn không hỗ trợ liên kết ký trực tiếp hay cổng công khai',
    );
    await expect(page.locator('#sign-tpl-direct-enabled')).toHaveCount(0);
    await expect(page.getByTestId('sign-tpl-direct-public-hub-checkbox')).toHaveCount(0);

    const session = await storedSession(page);
    const directLinkRejectRes = await page.request.post('/api/rpc/sign/template/direct_link_set', {
      headers: {
        authorization: `Bearer ${session?.access_token ?? ''}`,
        'x-ludy-org': slug,
      },
      data: {
        json: {
          templateId,
          enabled: true,
          listedOnPublicHub: true,
        },
      },
    });
    expect(directLinkRejectRes.status()).toBe(422);

    // 5. Instantiate 1-by-1 via wizard using deterministic CRM auto-fill (AI off) + adversarial zero-width braces.
    await page.getByTestId('sign-tpl-instantiate-btn').click();
    const instMergeSection = page.getByTestId('sign-tpl-inst-merge-section');
    await expect(instMergeSection).toBeVisible();
    await expect(page.locator('#sign-tpl-inst-autosend')).toBeDisabled();
    await expect(page.getByText('Mẫu có biến trộn cần tạo hồ sơ nháp để xuất PDF và kiểm tra lại trước khi gửi ký.')).toBeVisible();

    const contactSelect = page.getByTestId('sign-tpl-crm-contact-select');
    await expect(contactSelect).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(
        () =>
          contactSelect.evaluate((el, target) => {
            const sel = el as HTMLSelectElement;
            const opt = Array.from(sel.options).find((o) => o.textContent?.includes(target));
            return opt?.value ?? '';
          }, crmCompanyName),
        { timeout: 15_000 },
      )
      .not.toBe('');

    const contactOptionValue = await contactSelect.evaluate((el, target) => {
      const sel = el as HTMLSelectElement;
      const opt = Array.from(sel.options).find((o) => o.textContent?.includes(target));
      return opt?.value ?? '';
    }, crmCompanyName);
    await contactSelect.selectOption(contactOptionValue);

    const prefillRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/prefill') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-prefill-btn').click();
    expect((await prefillRespPromise).status()).toBe(200);

    await expect(page.getByTestId('sign-tpl-prefill-ai-badge')).toHaveCount(0);
    await expect(page.getByTestId('sign-tpl-merge-var-input-ten_cong_ty')).toHaveValue(crmCompanyName);

    const adversarialValue = '50.000.000 VND {\u200b{signature, r2}\u200b}';
    await page.getByTestId('sign-tpl-merge-var-input-gia_tri').fill(adversarialValue);

    const signerName = 'Nguyen Van An';
    const instTitle = `Ho so Word bien S7a1 ${Date.now()}`;
    await page.locator('#sign-tpl-inst-title').fill(instTitle);
    await page.locator('#sign-tpl-inst-name-r1').fill(signerName);
    await page.getByTestId('sign-tpl-inst-submit-btn').click();

    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
    const envelopeId = new URL(page.url()).pathname.split('/').pop() ?? '';

    // 6. Wait for merge worker + inspection to complete; verify ONLY r1 tag/field exists (no injected r2 tag).
    await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await waitForPdfViewerReady(page);
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);

    const envDetailRes = await page.request.post('/api/rpc/sign/envelope/get', {
      headers: {
        authorization: `Bearer ${session?.access_token ?? ''}`,
        'x-ludy-org': slug,
      },
      data: { json: { envelopeId } },
    });
    expect(envDetailRes.status()).toBe(200);
    const envDetailBody = (await envDetailRes.json()) as {
      json: {
        envelope: {
          inspectStatus: string;
          detectedTags?: Array<{ fieldType: string; roleKey: string }>;
        };
        fields: Array<{ id: string; fieldType: string; signerId: string }>;
        signers: Array<{ id: string; roleKey: string | null }>;
      };
    };
    const r1Signer = envDetailBody.json.signers.find((s) => s.roleKey === 'r1');
    expect(r1Signer).toBeTruthy();
    expect(envDetailBody.json.fields).toHaveLength(1);
    expect(envDetailBody.json.fields[0]!.signerId).toBe(r1Signer!.id);
    const detectedTags = envDetailBody.json.envelope.detectedTags ?? [];
    expect(detectedTags.map((t) => [t.fieldType, t.roleKey])).toEqual([['signature', 'r1']]);

    // 7. Send envelope, mint link, and complete ceremony on an isolated unauthenticated 375x812 mobile context.
    await page.getByTestId('sign-send-open-btn').click();
    const sendConfirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(sendConfirmDialog).toBeVisible();
    await sendConfirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

    const linkCard = page.getByTestId('minted-zalo-links-card');
    const urlInput = linkCard.locator('[data-testid^="zalo-link-input-"]').first();
    const mintResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/signer/create_link') && res.request().method() === 'POST',
    );
    await page.locator('[data-testid^="signer-row-"]').first().getByRole('button', { name: 'Chép link Zalo' }).click();
    expect((await mintResp).status()).toBe(200);
    await expect(linkCard).toBeVisible({ timeout: 15_000 });
    const mintedLink = await urlInput.inputValue();
    expect(mintedLink).toContain('/-/sign#');
    expect(mintedLink).not.toContain(`/o/${slug}`);

    const mobileCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
    });
    const mobilePage = await mobileCtx.newPage();

    try {
      const ceremonyDocResp = await mobilePage.goto(mintedLink);
      expect(ceremonyDocResp?.headers()['referrer-policy']).toBe('no-referrer');
      await expect(mobilePage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => new URL(mobilePage.url()).hash).toBe('');
      expect(mobilePage.url()).not.toContain(`/o/${slug}`);
      const storageKeys = await mobilePage.evaluate(() => Object.keys(window.localStorage));
      expect(storageKeys).not.toContain('ludy-auth');
      await waitForPdfViewerReady(mobilePage);
      await assertNoHorizontalOverflow(mobilePage);

      await completeTypedSignature(mobilePage, signerName);

      const consentCheckbox = mobilePage.getByTestId('ceremony-consent-checkbox');
      await expect(consentCheckbox).toBeEnabled();
      await consentCheckbox.check();
      const submitBtn = mobilePage.getByTestId('ceremony-submit-btn');
      await expect(submitBtn).toBeEnabled({ timeout: 30_000 });
      await submitBtn.click();

      await expect(mobilePage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
    } finally {
      await mobileCtx.close();
    }

    // 8. Verify SHA-256 sealing and sealed PDF download on host detail.
    await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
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

  test('Slice 7a-2: multi-document template bundle (Doc 1 + Doc 2 .docx), tabs/reorder, direct-link block, per-doc fields, mobile ceremony, and unified SHA-256 sealing', async ({
    page,
    browser,
  }) => {
    const email = newEmail('esign-s7a2');
    await signInNewUser(page, email);
    const slug = await createOrg(page, 'E2E eSign S7a2');

    // 1. Navigate to /sign/templates and create Doc 1 (.docx) template.
    await page.goto(`/o/${slug}/sign/templates`);
    await page.getByTestId('sign-tpl-new-btn').click();
    await expect(page.getByRole('dialog', { name: 'Tạo mẫu tài liệu ký kết' })).toBeVisible();

    const doc1Title = `Hop dong chinh S7a2 ${Date.now()}`;
    await page.locator('#sign-tpl-create-file').setInputFiles({
      name: 'hop-dong-chinh-s7a2.docx',
      mimeType: DOCX_MIME,
      buffer: createMinimalDocxBytes({
        title: 'HỢP ĐỒNG CHÍNH BỘ TÀI LIỆU',
        paragraphs: [
          'Khách hàng: {{ten_khach_hang}}',
          'Điều khoản chung áp dụng cho toàn bộ phụ lục đính kèm.',
          'Đại diện ký Doc 1: {{signature, r1}}',
        ],
      }),
    });
    await expect(page.getByTestId('sign-docx-converted-ready')).toBeVisible({ timeout: 60_000 });
    await page.locator('#sign-tpl-create-title').fill(doc1Title);

    const createTplRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/create') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-create-submit-btn').click();
    const createTplResp = await createTplRespPromise;
    expect(createTplResp.status()).toBe(200);
    const {
      json: { templateId },
    } = (await createTplResp.json()) as { json: { templateId: string } };

    await expect(page.getByText('Đang kiểm tra tệp PDF nguồn...')).toHaveCount(0, { timeout: 60_000 });
    await expect(page.getByTestId('sign-tpl-activate-btn')).toBeEnabled({ timeout: 30_000 });

    // 2. Attach Doc 2 (.docx appendix with {{so_hop_dong}} + {{signature, r1}}) via SignTemplatePacketManager.
    const doc2FilenameStem = 'phu-luc-dinh-kem-s7a2';
    const addDocRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/document/add') && res.request().method() === 'POST',
      { timeout: 60_000 },
    );
    await page.getByTestId('sign-tpl-packet-file-input').setInputFiles({
      name: `${doc2FilenameStem}.docx`,
      mimeType: DOCX_MIME,
      buffer: createMinimalDocxBytes({
        title: 'PHỤ LỤC HỢP ĐỒNG',
        paragraphs: [
          'Số hợp đồng tham chiếu: {{so_hop_dong}}',
          'Xác nhận phụ lục đính kèm.',
          'Đại diện ký Doc 2: {{signature, r1}}',
        ],
      }),
    });
    expect((await addDocRespPromise).status()).toBe(200);

    // Wait for worker inspection of Doc 2 to complete, then add & save role r1 (which also refreshes template detail).
    const session = await storedSession(page);
    await expect
      .poll(
        async () => {
          const res = await page.request.post('/api/rpc/sign/template/get', {
            headers: {
              authorization: `Bearer ${session?.access_token ?? ''}`,
              'x-ludy-org': slug,
            },
            data: { json: { templateId } },
          });
          if (res.status() !== 200) return false;
          const body = (await res.json()) as {
            json: {
              documents?: Array<{ inspectStatus: string }>;
            };
          };
          const docs = body.json.documents ?? [];
          return docs.length === 2 && docs.every((d) => d.inspectStatus === 'passed');
        },
        { timeout: 60_000 },
      )
      .toBe(true);

    await page.getByTestId('sign-tpl-add-role-btn').click();
    const rolesRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/roles_set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-save-roles-btn').click();
    expect((await rolesRespPromise).status()).toBe(200);

    // Verify packet counters, variable union, tabs, reorder control, and direct-link block when docCount > 1.
    const packetManager = page.getByTestId('sign-tpl-packet-manager');
    await expect(packetManager).toBeVisible();
    await expect(page.getByTestId('sign-tpl-packet-counters')).toContainText('2/5 tệp');
    await expect(page.getByTestId('sign-tpl-packet-counters')).toContainText('2/200 trang');
    await expect(packetManager.getByText('Đang kiểm tra PDF')).toHaveCount(0, { timeout: 15_000 });

    const mergeVarsCard = page.getByTestId('sign-tpl-merge-variables');
    await expect(mergeVarsCard).toContainText('{{ten_khach_hang}}');
    await expect(mergeVarsCard).toContainText('{{so_hop_dong}}');

    await expect(page.getByTestId('sign-packet-tabs')).toBeVisible();
    await expect(page.getByTestId('sign-packet-tab-1')).toContainText(doc1Title);
    await expect(page.getByTestId('sign-packet-tab-2')).toContainText(doc2FilenameStem);

    const directLinkCard = page.getByTestId('sign-tpl-direct-link-card');
    await expect(directLinkCard).toContainText('Bộ mẫu nhiều tài liệu không hỗ trợ liên kết ký trực tiếp hay cổng công khai');
    await expect(page.locator('#sign-tpl-direct-enabled')).toHaveCount(0);

    // Verify document reorder control swaps Doc 1 and Doc 2, then restores original order.
    const reorderUpResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/document/reorder') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-packet-move-up-2').click();
    expect((await reorderUpResp).status()).toBe(200);
    await expect(page.getByTestId('sign-tpl-packet-doc-row-1')).toContainText(doc2FilenameStem, { timeout: 15_000 });
    await expect(page.getByTestId('sign-tpl-packet-doc-row-2')).toContainText(doc1Title);
    await expect(page.getByTestId('sign-packet-tab-1')).toContainText(doc2FilenameStem);
    await expect(page.getByTestId('sign-packet-tab-2')).toContainText(doc1Title);

    const reorderDownResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/document/reorder') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-packet-move-down-1').click();
    expect((await reorderDownResp).status()).toBe(200);
    await expect(page.getByTestId('sign-tpl-packet-doc-row-1')).toContainText(doc1Title, { timeout: 15_000 });
    await expect(page.getByTestId('sign-tpl-packet-doc-row-2')).toContainText(doc2FilenameStem);

    // 3. Place per-document fields: Doc 1 gets detected {{signature, r1}} + text field; Doc 2 gets detected {{signature, r1}}.
    await page.getByTestId('sign-packet-tab-1').click();
    await waitForPdfViewerReady(page);
    await expect(page.getByTestId('sign-tpl-detected-tags-banner')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('sign-tpl-apply-detected-tags-btn').click();
    await page.getByTestId('sign-tpl-add-field-text').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(2);

    await page.getByTestId('sign-packet-tab-2').click();
    await waitForPdfViewerReady(page);
    await expect(page.getByTestId('sign-tpl-detected-tags-banner')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('sign-tpl-apply-detected-tags-btn').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);

    await expect(page.getByTestId('sign-tpl-packet-doc-row-1')).toContainText('2 ô');
    await expect(page.getByTestId('sign-tpl-packet-doc-row-2')).toContainText('1 ô');

    const fieldsRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/fields_set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-save-fields-btn').click();
    expect((await fieldsRespPromise).status()).toBe(200);

    const activateRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/update') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-activate-btn').click();
    expect((await activateRespPromise).status()).toBe(200);

    // Verify direct_link_set API also rejects multi-doc template bundles.
    const directLinkRejectRes = await page.request.post('/api/rpc/sign/template/direct_link_set', {
      headers: {
        authorization: `Bearer ${session?.access_token ?? ''}`,
        'x-ludy-org': slug,
      },
      data: {
        json: {
          templateId,
          enabled: true,
        },
      },
    });
    expect(directLinkRejectRes.status()).toBe(422);

    // 4. Instantiate multi-doc bundle filling all bundle variables.
    await page.getByTestId('sign-tpl-instantiate-btn').click();
    const bundleSummary = page.getByTestId('sign-tpl-inst-bundle-summary');
    await expect(bundleSummary).toBeVisible();
    await expect(bundleSummary).toContainText('2 tài liệu · 2 trang');

    await page.getByTestId('sign-tpl-merge-var-input-ten_khach_hang').fill('Cong ty Co phan Hoa Sen');
    await page.getByTestId('sign-tpl-merge-var-input-so_hop_dong').fill('HD-2026-07A2');

    const signerName = 'Tran Minh Tuan';
    const envelopeTitle = `Bo ho so da tai lieu S7a2 ${Date.now()}`;
    await page.locator('#sign-tpl-inst-title').fill(envelopeTitle);
    await page.locator('#sign-tpl-inst-name-r1').fill(signerName);
    await page.getByTestId('sign-tpl-inst-submit-btn').click();

    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });

    // 5. Verify resulting multi-doc envelope carries both documents and per-doc fields intact.
    await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('sign-packet-counters')).toContainText('2/5 tệp', { timeout: 20_000 });
    await expect(page.getByTestId('sign-packet-manager').getByText('Đang kiểm tra PDF')).toHaveCount(0, {
      timeout: 60_000,
    });
    await expect(page.getByTestId('sign-packet-counters')).toContainText('2/200 trang');

    await expect(page.getByTestId('sign-packet-doc-row-1')).toContainText(doc1Title);
    await expect(page.getByTestId('sign-packet-doc-row-1')).toContainText('2 ô');
    await expect(page.getByTestId('sign-packet-doc-row-2')).toContainText(doc2FilenameStem);
    await expect(page.getByTestId('sign-packet-doc-row-2')).toContainText('1 ô');

    await page.getByTestId('sign-packet-tab-1').click();
    await waitForPdfViewerReady(page);
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(2);

    await page.getByTestId('sign-packet-tab-2').click();
    await waitForPdfViewerReady(page);
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);

    // Send envelope and mint signing link.
    await page.getByTestId('sign-send-open-btn').click();
    const sendConfirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(sendConfirmDialog).toBeVisible();
    await sendConfirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

    const linkCard = page.getByTestId('minted-zalo-links-card');
    const urlInput = linkCard.locator('[data-testid^="zalo-link-input-"]').first();
    const mintResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/signer/create_link') && res.request().method() === 'POST',
    );
    await page.locator('[data-testid^="signer-row-"]').first().getByRole('button', { name: 'Chép link Zalo' }).click();
    expect((await mintResp).status()).toBe(200);
    await expect(linkCard).toBeVisible({ timeout: 15_000 });
    const mintedLink = await urlInput.inputValue();
    expect(mintedLink).toContain('/-/sign#');
    expect(mintedLink).not.toContain(`/o/${slug}`);

    // 6. Complete signing in an isolated unauthenticated 375x812 mobile context.
    const mobileCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
    });
    const mobilePage = await mobileCtx.newPage();

    try {
      const ceremonyDocResp = await mobilePage.goto(mintedLink);
      expect(ceremonyDocResp?.headers()['referrer-policy']).toBe('no-referrer');
      await expect(mobilePage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => new URL(mobilePage.url()).hash).toBe('');
      expect(mobilePage.url()).not.toContain(`/o/${slug}`);
      await waitForPdfViewerReady(mobilePage);
      await assertNoHorizontalOverflow(mobilePage);

      await expect(mobilePage.getByTestId('sign-packet-tabs')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-packet-tab-1')).toContainText(doc1Title);
      await expect(mobilePage.getByTestId('sign-packet-tab-2')).toContainText(doc2FilenameStem);

      const multiDocConsent = mobilePage.getByTestId('ceremony-multi-doc-consent-note');
      await expect(multiDocConsent).toBeVisible();
      await expect(multiDocConsent).toContainText('2 tài liệu');

      // Inspect Doc 2 tab on mobile as well.
      await mobilePage.getByTestId('sign-packet-tab-2').click();
      await waitForPdfViewerReady(mobilePage);
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.getByPlaceholder('Nhập nội dung...').first().fill('Xac nhan ky bo 2 tai lieu S7a2');
      await completeTypedSignature(mobilePage, signerName);
      await completeTypedSignature(mobilePage, signerName);

      const consentCheckbox = mobilePage.getByTestId('ceremony-consent-checkbox');
      await expect(consentCheckbox).toBeEnabled();
      await consentCheckbox.check();
      const submitBtn = mobilePage.getByTestId('ceremony-submit-btn');
      await expect(submitBtn).toBeEnabled({ timeout: 30_000 });
      await submitBtn.click();

      await expect(mobilePage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
    } finally {
      await mobileCtx.close();
    }

    // 7. Assert unified SHA-256 sealing completes cleanly with certificate.json and PDF bookmarks.
    await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });

    const evidenceCard = page.getByTestId('sign-evidence-card');
    await expect(evidenceCard).toBeVisible();
    await expect(evidenceCard).toContainText('SHA-256 bản niêm phong', { timeout: 20_000 });
    await expect(evidenceCard).toContainText('Chuỗi băm toàn vẹn');
    const evidenceText = (await evidenceCard.textContent()) ?? '';
    const certCodeMatch = evidenceText.match(/CS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/);
    expect(certCodeMatch?.[0]).toMatch(/^CS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const certificateCode = certCodeMatch![0];

    const sealedDownloadPromise = page.waitForEvent('download');
    await evidenceCard.getByRole('button', { name: 'Tải bản đã niêm phong' }).click();
    const sealedDownload = await sealedDownloadPromise;
    const sealedPath = await sealedDownload.path();
    expect(sealedPath).toBeTruthy();
    const sealedPdfBytes = await fs.readFile(sealedPath!);
    expect(sealedPdfBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const sealedPdfSha256 = createHash('sha256').update(sealedPdfBytes).digest('hex');
    await expect(evidenceCard).toContainText(sealedPdfSha256);

    const certDownloadPromise = page.waitForEvent('download');
    await evidenceCard.getByRole('button', { name: 'Tải chứng chỉ JSON' }).click();
    const certDownload = await certDownloadPromise;
    const certPath = await certDownload.path();
    expect(certPath).toBeTruthy();
    const certJson = JSON.parse(await fs.readFile(certPath!, 'utf8')) as {
      certificateCode: string;
      envelopeTitle: string;
      sourceSha256: string;
      sealedSha256: string;
      documents?: Array<{
        index: number;
        title: string;
        startPage: number;
        endPage: number;
        pageCount: number;
        sourceSha256: string;
      }>;
    };
    expect(certJson.certificateCode).toBe(certificateCode);
    expect(certJson.envelopeTitle).toBe(envelopeTitle);
    expect(certJson.sealedSha256).toBe(sealedPdfSha256);
    expect(certJson.documents).toHaveLength(2);
    expect(certJson.documents![0]).toMatchObject({
      index: 1,
      title: doc1Title,
      startPage: 1,
      endPage: 1,
      pageCount: 1,
    });
    expect(certJson.documents![1]).toMatchObject({
      index: 2,
      title: doc2FilenameStem,
      startPage: 2,
      endPage: 2,
      pageCount: 1,
    });
    expect(certJson.sourceSha256).toBe(certJson.documents![0]!.sourceSha256);

    const sealedInspection = inspectSealedMultiDocPdf(sealedPdfBytes);
    expect(sealedInspection.pages.length).toBeGreaterThanOrEqual(3);
    expect(sealedInspection.pages[0]!.dict).toContain('595.28');
    expect(sealedInspection.pages[0]!.dict).toContain('841.89');
    expect(sealedInspection.pages[1]!.dict).toContain('595.28');
    expect(sealedInspection.pages[1]!.dict).toContain('841.89');
    expect(sealedInspection.bookmarks).toEqual([
      { title: doc1Title, pageIndex: 1 },
      { title: doc2FilenameStem, pageIndex: 2 },
    ]);
  });
});
