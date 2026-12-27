// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { MAILPIT_URL } from '../lib/mail.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 7c-3 (#6092):
 * 2-way self-serve public .docx intake (direct link + Public Hub) with internal countersign.
 *
 * Scenario 1: Upload .docx with merge variables + {{signature, r1}} + {{signature, r2}},
 * click 1-click "Tôi ký đối ứng sau khi khách ký" preset, enable email OTP on r1 + direct link,
 * open /-/sign/d#<token> on 375x812 mobile viewport, verify Mailpit OTP, fill merge variables
 * including brace injection attempt (`{{signature, r2}}`), handle preparing -> ready handshake,
 * sign as external r1, countersign via Hôm nay item + "Ký đối ứng ngay" button as r2,
 * and verify sealed PDF SHA-256 + certificate evidence.
 *
 * Scenario 2: Enable Public Hub without OTP on a 2-way .docx template, verify "Ký 2 bên" badge
 * on /-/sign/p/<orgSlug>, fill merge variables, sign as r1 on mobile, countersign as r2, and seal.
 */

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

interface MailpitMessage {
  ID: string;
  Subject: string;
  Text: string;
  HTML: string;
}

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

function buildStoredZip(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = ieeeCrc32(data);
    const size = data.byteLength;
    const flags = 0x0800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0, 8);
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
    central.writeUInt16LE(0, 10);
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
    offset += local.byteLength + nameBytes.byteLength + data.byteLength;
  }

  const centralSize = centrals.reduce((acc, part) => acc + part.byteLength, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function createTwoWayDocxBytes(title: string): Buffer {
  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>';
  const relsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';

  const paragraphs = [
    [title],
    ['Bên B (Khách hàng): ', '{{ten_', 'cong_ty}}'],
    ['Giá trị dịch vụ: ', '{{gia_tri}}'],
    ['Đại diện Khách hàng ký: {{signature, r1}}'],
    ['Đại diện Công ty ký đối ứng: {{signature, r2}}'],
  ];
  const body = paragraphs
    .map((runs) => `<w:p>${runs.map((text) => `<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`).join('')}</w:p>`)
    .join('');

  return buildStoredZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(relsXml, 'utf8') },
    {
      name: 'word/document.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
        'utf8',
      ),
    },
  ]);
}

async function latestMailTo(recipient: string): Promise<MailpitMessage | null> {
  const searchRes = await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${recipient}"`)}`);
  if (!searchRes.ok) throw new Error(`Mailpit search failed: ${searchRes.status}`);
  const listed = (await searchRes.json()) as { messages?: Array<{ ID: string; Subject: string }> | null };
  const hit = listed.messages?.[0];
  if (!hit) return null;
  const msgRes = await fetch(`${MAILPIT_URL}/api/v1/message/${hit.ID}`);
  if (!msgRes.ok) throw new Error(`Mailpit message failed: ${msgRes.status}`);
  return (await msgRes.json()) as MailpitMessage;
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
  const canvas = page.getByTestId('pdf-canvas-viewer').locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => canvas.evaluate((el) => (el as HTMLCanvasElement).width > 0 && (el as HTMLCanvasElement).height > 0), { timeout: 30_000 })
    .toBe(true);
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

async function createAndActivateTwoWayDocxTemplate(
  page: Page,
  slug: string,
  title: string,
  opts: { requireGuestOtp: boolean; listPublicHub: boolean },
): Promise<{ templateId: string; directUrl: string; publicHubUrl: string }> {
  await page.goto(`/${slug}/sign/templates`);
  await page.getByTestId('sign-tpl-new-btn').click();
  const dialog = page.getByRole('dialog', { name: 'Tạo mẫu tài liệu ký kết' });
  await expect(dialog).toBeVisible();

  await page.locator('#sign-tpl-create-file').setInputFiles({
    name: 'mau-2way-7c3.docx',
    mimeType: DOCX_MIME,
    buffer: createTwoWayDocxBytes(title.toUpperCase()),
  });

  await expect(page.getByTestId('sign-docx-converted-ready')).toBeVisible({ timeout: 60_000 });
  await page.locator('#sign-tpl-create-title').fill(title);

  const createRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/template/create') && res.request().method() === 'POST',
  );
  await page.getByTestId('sign-tpl-create-submit-btn').click();
  const createResp = await createRespPromise;
  expect(createResp.status()).toBe(200);
  const {
    json: { templateId },
  } = (await createResp.json()) as { json: { templateId: string } };

  const activateBtn = page.getByTestId('sign-tpl-activate-btn');
  await expect(page.getByText('Đang kiểm tra tệp PDF nguồn...')).toHaveCount(0, { timeout: 60_000 });
  await expect(activateBtn).toBeEnabled({ timeout: 30_000 });

  // Use 1-click preset "Tôi ký đối ứng sau khi khách ký" and save roles + sequential mode atomically.
  const presetBtn = page.getByTestId('sign-tpl-two-way-preset-btn');
  await expect(presetBtn).toBeVisible();
  await presetBtn.click();
  await expect(page.locator('#sign-tpl-meta-routing')).toHaveValue('sequential');
  await expect(page.locator('#sign-tpl-role-key-1')).toBeVisible();

  if (opts.requireGuestOtp) {
    await page.locator('label[for="sign-tpl-role-otp-0"]').click();
  }

  const rolesPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/template/roles_set') && res.request().method() === 'POST',
  );
  await page.getByTestId('sign-tpl-save-roles-btn').click();
  expect((await rolesPromise).status()).toBe(200);

  await expect(page.getByTestId('sign-tpl-detected-tags-banner')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('sign-tpl-apply-detected-tags-btn').click();
  await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(2);

  const fieldsPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/template/fields_set') && res.request().method() === 'POST',
  );
  await page.getByTestId('sign-tpl-save-fields-btn').click();
  expect((await fieldsPromise).status()).toBe(200);

  const activatePromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/template/update') && res.request().method() === 'POST',
  );
  await activateBtn.click();
  expect((await activatePromise).status()).toBe(200);

  const directToggle = page.getByRole('checkbox', { name: 'Bật liên kết ký trực tiếp' });
  await expect(directToggle).toBeVisible();
  const enablePromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/template/direct_link_set') && res.request().method() === 'POST',
  );
  await directToggle.click();
  expect((await enablePromise).status()).toBe(200);

  const directUrl = await page.getByTestId('sign-tpl-direct-url-box').locator('input').inputValue();
  expect(directUrl).toContain('/-/sign/d#');

  if (opts.listPublicHub) {
    const hubCheckbox = page.getByTestId('sign-tpl-direct-public-hub-checkbox');
    await expect(hubCheckbox).toBeVisible();
    const hubPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/direct_link_set') && res.request().method() === 'POST',
    );
    await hubCheckbox.click();
    expect((await hubPromise).status()).toBe(200);
  }

  const publicHubUrl = opts.listPublicHub ? await page.getByTestId('sign-tpl-public-hub-url-box').locator('input').inputValue() : '';
  return { templateId, directUrl, publicHubUrl };
}

test.describe('eSign Slice 7c-3 E2E (#6092)', () => {
  test('Scenario 1: 2-way .docx direct link with Mailpit OTP, merge vars, preparing handshake, Hôm nay countersign, and sealed PDF', async ({
    page,
    browser,
  }) => {
    const ownerEmail = newEmail('s7c3-owner-1');
    const guestEmail = newEmail('s7c3-guest-1');
    await signInNewUser(page, ownerEmail);
    const slug = await createOrg(page, 'Cong ty S7c3 Direct');
    await enableSignApp(page, slug);

    const templateTitle = `Mau 2 ben Direct ${Date.now()}`;
    const { directUrl } = await createAndActivateTwoWayDocxTemplate(page, slug, templateTitle, {
      requireGuestOtp: true,
      listPublicHub: false,
    });

    // External counterparty completes OTP, fills merge variables (with injection probe), and signs on 375x812 mobile.
    const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mobilePage = await mobileCtx.newPage();
    let guestEnvelopeId = '';
    try {
      await mobilePage.goto(directUrl);
      await expect(mobilePage.getByTestId('sign-direct-otp')).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => new URL(mobilePage.url()).hash).toBe('');
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.getByTestId('direct-otp-email-input').fill(guestEmail);
      await mobilePage.getByTestId('direct-otp-request-btn').click();
      let otpCode = '';
      await expect
        .poll(
          async () => {
            const mail = await latestMailTo(guestEmail);
            const match = `${mail?.Text ?? ''} ${mail?.HTML ?? ''}`.match(/\b(\d{6})\b/);
            otpCode = match?.[1] ?? '';
            return otpCode;
          },
          { timeout: 60_000 },
        )
        .toMatch(/^\d{6}$/);

      await mobilePage.getByTestId('direct-otp-code-input').fill(otpCode);
      await mobilePage.getByTestId('direct-otp-verify-btn').click();

      await expect(mobilePage.getByTestId('sign-direct-ready')).toBeVisible({ timeout: 30_000 });
      await expect(mobilePage.getByTestId('direct-countersigner-banner')).toBeVisible();
      await expect(mobilePage.getByTestId('direct-merge-var-ten_cong_ty')).toBeVisible();
      await expect(mobilePage.getByTestId('direct-merge-var-gia_tri')).toBeVisible();
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.getByTestId('direct-recipient-name-input').fill('Nguyen Khach Hang');
      await mobilePage.getByTestId('direct-merge-var-ten_cong_ty').fill('Cong ty {{signature, r2}} Khach');
      await mobilePage.getByTestId('direct-merge-var-gia_tri').fill('55.000.000 VND');

      const startRespPromise = mobilePage.waitForResponse(
        (res) => res.url().includes('/api/sign/direct/start') && res.request().method() === 'POST',
      );
      await mobilePage.getByTestId('direct-start-btn').click();
      const startResp = await startRespPromise;
      expect(startResp.status()).toBe(200);
      guestEnvelopeId = ((await startResp.json()) as { envelopeId: string }).envelopeId;

      // Wait through optional preparing state until ceremony becomes ready.
      await expect(mobilePage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 60_000 });
      await waitForPdfViewerReady(mobilePage);
      await assertNoHorizontalOverflow(mobilePage);

      await completeTypedSignature(mobilePage, 'Nguyen Khach Hang');
      await mobilePage.getByTestId('ceremony-consent-checkbox').check();
      await mobilePage.getByTestId('ceremony-submit-btn').click();
      await expect(mobilePage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
    } finally {
      await mobileCtx.close();
    }

    // Internal countersigner sees the item on Hôm nay (/<slug>) and signs immediately via "Ký đối ứng ngay".
    await page.goto(`/${slug}`);
    const briefToggle = page.getByTestId('vy-brief-toggle');
    await expect(briefToggle).toBeVisible({ timeout: 30_000 });
    if ((await briefToggle.getAttribute('aria-expanded')) === 'false') {
      await briefToggle.click();
    }
    const todayLink = page.getByText('Một hồ sơ ký kết từ cổng công khai đang chờ bạn ký đối ứng').first();
    await expect(todayLink).toBeVisible({ timeout: 30_000 });
    await todayLink.click();

    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/${guestEnvelopeId}$`));
    const selfSignBtn = page.locator('[data-testid^="signer-self-sign-btn-"]').first();
    await expect(selfSignBtn).toBeVisible({ timeout: 20_000 });
    await selfSignBtn.click();

    await expect(page).toHaveURL(/\/-\/sign/);
    await expect(page.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
    await waitForPdfViewerReady(page);
    await completeTypedSignature(page, 'Dai dien Noi bo');
    await page.getByTestId('ceremony-consent-checkbox').check();
    await page.getByTestId('ceremony-submit-btn').click();
    await expect(page.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });

    // Return to envelope detail and verify sealed PDF download & SHA-256 certificate match.
    await page.goto(`/${slug}/sign/envelopes/${guestEnvelopeId}`);
    await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('sign-detail-tab-audit').click();
    const evidenceCard = page.getByTestId('sign-evidence-card');
    await expect(evidenceCard).toBeVisible();
    const downloadPromise = page.waitForEvent('download');
    await evidenceCard.getByRole('button', { name: 'Tải bản đã niêm phong' }).click();
    const download = await downloadPromise;
    const sealedBytes = await fs.readFile((await download.path())!);
    expect(sealedBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const sealedSha = createHash('sha256').update(sealedBytes).digest('hex');
    await expect(evidenceCard).toContainText(sealedSha);
  });

  test('Scenario 2: Public Hub 2-way .docx intake without OTP, 2-way badge, and internal countersign sealing', async ({
    page,
    browser,
  }) => {
    const ownerEmail = newEmail('s7c3-owner-2');
    await signInNewUser(page, ownerEmail);
    const slug = await createOrg(page, 'Cong ty S7c3 Hub');
    await enableSignApp(page, slug);

    const templateTitle = `Mau 2 ben Public Hub ${Date.now()}`;
    const { templateId, publicHubUrl } = await createAndActivateTwoWayDocxTemplate(page, slug, templateTitle, {
      requireGuestOtp: false,
      listPublicHub: true,
    });
    expect(publicHubUrl).toContain(`/-/sign/p/${slug}`);

    const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mobilePage = await mobileCtx.newPage();
    let envelopeId = '';
    try {
      await mobilePage.goto(publicHubUrl);
      await expect(mobilePage.getByTestId('sign-public-hub-directory')).toBeVisible({ timeout: 30_000 });
      const card = mobilePage.getByTestId(`sign-public-hub-item-${templateId}`);
      await expect(card).toContainText('Ký 2 bên');
      await mobilePage.getByTestId(`sign-public-hub-open-${templateId}`).click();

      await expect(mobilePage.getByTestId('sign-direct-ready')).toBeVisible({ timeout: 30_000 });
      await expect(mobilePage.getByTestId('direct-countersigner-banner')).toBeVisible();
      await mobilePage.getByTestId('direct-recipient-name-input').fill('Khach Hub');
      await mobilePage.getByTestId('direct-merge-var-ten_cong_ty').fill('Cong ty Hub 2-Way');
      await mobilePage.getByTestId('direct-merge-var-gia_tri').fill('88.000.000 VND');

      const hubStartPromise = mobilePage.waitForResponse(
        (res) => res.url().includes(`/api/sign/public-hub/${slug}`) && res.request().method() === 'POST',
      );
      await mobilePage.getByTestId('direct-start-btn').click();
      const hubStartResp = await hubStartPromise;
      expect(hubStartResp.status()).toBe(200);
      envelopeId = ((await hubStartResp.json()) as { envelopeId: string }).envelopeId;

      await expect(mobilePage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 60_000 });
      await waitForPdfViewerReady(mobilePage);
      await completeTypedSignature(mobilePage, 'Khach Hub');
      await mobilePage.getByTestId('ceremony-consent-checkbox').check();
      await mobilePage.getByTestId('ceremony-submit-btn').click();
      await expect(mobilePage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
    } finally {
      await mobileCtx.close();
    }

    await page.goto(`/${slug}/sign/envelopes/${envelopeId}`);
    const selfSignBtn = page.locator('[data-testid^="signer-self-sign-btn-"]').first();
    await expect(selfSignBtn).toBeVisible({ timeout: 20_000 });
    await selfSignBtn.click();

    await expect(page.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
    await waitForPdfViewerReady(page);
    await completeTypedSignature(page, 'Chu Doanh Nghiep');
    await page.getByTestId('ceremony-consent-checkbox').check();
    await page.getByTestId('ceremony-submit-btn').click();
    await expect(page.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });

    await page.goto(`/${slug}/sign/envelopes/${envelopeId}`);
    await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  });
});
