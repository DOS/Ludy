// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { deflateSync } from 'node:zlib';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 10b (#6411):
 * 1. Custom branding settings in /o/$slug/sign/settings: low-contrast check, curated preset + custom logo + greeting + footer,
 *    side-by-side live preview, save persistence across reload, and reset to default.
 * 2. Branded public pages on 375x812 mobile viewport: Public Hub (/-/sign/p/$slug), Direct Link (/-/sign/d#),
 *    and Signing Ceremony (/-/sign#) with >= 44px touch targets and zero horizontal overflow.
 * 3. Vy Invite Copy Composer on envelope detail: AI-off pre-click disabled state + deterministic tainted draft apply.
 */

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBytes = Buffer.alloc(4);
  lenBytes.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBytes, typeBytes, data, crcBytes]);
}

function createSolidPngBuffer(width = 16, height = 16): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = 30;
      raw[px + 1] = 58;
      raw[px + 2] = 138;
      raw[px + 3] = 255;
    }
  }

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Branding E2E'];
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

test('eSign Slice 10b: custom branding settings, branded public ceremony/direct/hub, Vy invite composer, mobile 44px (#6411)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-brand-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Brand');
  await enableSignApp(page, slug);

  const brandName = `Minh Khang E2E ${Date.now()}`;
  const greetingText = 'Kinh chao Quy khach, vui long xem va ky tai lieu ben duoi.';
  const footerText = 'Ho tro phap ly: legal@minhkhang.example · MST 0101234567';

  await test.step('configure custom branding in Sign Settings with live preview and contrast validation', async () => {
    await page.goto(`/o/${slug}/sign/settings`);
    const card = page.getByTestId('sign-branding-card');
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('sign-branding-status-badge')).toContainText('Mặc định Ludy');

    // Low-contrast hex must warn and disable Save.
    await page.getByTestId('sign-brand-accent-input').fill('#949494');
    await expect(page.getByTestId('sign-brand-accent-error')).toBeVisible();
    await expect(page.getByTestId('sign-brand-save-btn')).toBeDisabled();

    // Select curated accessible preset + upload raster PNG logo + enter copy.
    await page.getByTestId('sign-brand-preset-navy').click();
    await expect(page.getByTestId('sign-brand-accent-error')).toHaveCount(0);
    await expect(page.getByTestId('sign-brand-contrast-badge')).toBeVisible();

    await page.getByTestId('sign-brand-display-name-input').fill(brandName);
    await page.getByTestId('sign-brand-logo-file-input').setInputFiles({
      name: 'brand-logo.png',
      mimeType: 'image/png',
      buffer: createSolidPngBuffer(),
    });
    await expect(page.getByTestId('sign-brand-logo-thumbnail')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('sign-brand-greeting-input').fill(greetingText);
    await page.getByTestId('sign-brand-footer-input').fill(footerText);

    // Side-by-side live preview updates immediately.
    await expect(page.getByTestId('sign-branding-preview-ceremony')).toContainText(brandName);
    await expect(page.getByTestId('sign-branding-preview-ceremony')).toContainText(footerText);
    await expect(page.getByTestId('sign-branding-preview-email')).toContainText(brandName);
    await expect(page.getByTestId('sign-branding-preview-email')).toContainText(greetingText);

    const savePromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/branding/save') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-brand-save-btn').click();
    expect((await savePromise).status()).toBe(200);
    await expect(page.getByTestId('sign-branding-status-badge')).toContainText('Đang dùng thương hiệu riêng');

    await page.reload();
    await expect(page.getByTestId('sign-brand-display-name-input')).toHaveValue(brandName);
    await expect(page.getByTestId('sign-brand-logo-thumbnail')).toBeVisible();
    await expect(page.getByTestId('sign-brand-footer-input')).toHaveValue(footerText);
  });

  let directUrl = '';
  let publicHubUrl = '';
  const templateTitle = `Mau Thuong Hieu ${Date.now()}`;

  await test.step('create active 1-role template with Direct Link + Public Hub and verify branded mobile 375x812 views', async () => {
    await page.goto(`/o/${slug}/sign/templates`);
    await page.getByTestId('sign-tpl-new-btn').click();
    await page.locator('#sign-tpl-create-title').fill(templateTitle);
    await page.locator('#sign-tpl-create-file').setInputFiles({
      name: 'mau-branding-e2e.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['THOA THUAN BAO MAT', 'Ben A: Minh Khang', 'Ben B: Doi tac']),
    });
    await page.getByTestId('sign-tpl-create-submit-btn').click();
    await expect(page.getByText('Đang kiểm tra tệp PDF nguồn...')).toHaveCount(0, { timeout: 60_000 });
    await expect(page.getByTestId('sign-tpl-activate-btn')).toBeEnabled({ timeout: 30_000 });

    await page.getByTestId('sign-tpl-add-role-btn').click();
    await page.locator('#sign-tpl-role-label-0').fill('Đối tác ký');
    await page.getByTestId('sign-tpl-save-roles-btn').click();
    await expect(page.locator('#sign-tpl-active-role')).toBeVisible();

    await page.getByTestId('sign-tpl-add-field-signature').click();
    await page.getByTestId('sign-tpl-save-fields-btn').click();
    await page.getByTestId('sign-tpl-activate-btn').click();

    const directToggle = page.getByRole('checkbox', { name: 'Bật liên kết ký trực tiếp' });
    await directToggle.click();
    await expect(directToggle).toHaveAttribute('aria-checked', 'true');
    directUrl = await page.getByTestId('sign-tpl-direct-url-box').locator('input').inputValue();
    expect(directUrl).toContain('/-/sign/d#');

    const publicHubToggle = page.getByRole('checkbox', { name: 'Hiển thị trên cổng biểu mẫu công khai' });
    await publicHubToggle.click();
    await expect(publicHubToggle).toHaveAttribute('aria-checked', 'true');
    publicHubUrl = await page.getByTestId('sign-tpl-public-hub-url-box').locator('input').inputValue();
    expect(publicHubUrl).toContain(`/-/sign/p/${slug}`);

    const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mobilePage = await mobileCtx.newPage();
    try {
      // 1. Public Hub
      await mobilePage.goto(publicHubUrl);
      await expect(mobilePage.getByTestId('sign-public-hub-directory')).toBeVisible({ timeout: 30_000 });
      await expect(mobilePage.getByTestId('sign-branded-header')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-brand-logo-img')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-brand-display-name')).toContainText(brandName);
      await expect(mobilePage.getByTestId('sign-brand-accent-bar')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-brand-footer-text')).toContainText(footerText);
      await expect(mobilePage.getByTestId('sign-brand-ludy-badge')).toBeVisible();
      const hubOpenBtn = mobilePage.locator('[data-testid^="sign-public-hub-open-"]').first();
      await expect(hubOpenBtn).toHaveAttribute('data-sign-branded-cta', 'true');
      await assertMinTouchHeight(hubOpenBtn);
      await assertNoHorizontalOverflow(mobilePage);

      // 2. Direct Signing Link
      await mobilePage.goto(directUrl);
      await expect(mobilePage.getByTestId('sign-direct-ready')).toBeVisible({ timeout: 30_000 });
      await expect(mobilePage.getByTestId('sign-branded-header')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-brand-logo-img')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-brand-footer-text')).toContainText(footerText);
      const startBtn = mobilePage.getByTestId('direct-start-btn');
      await expect(startBtn).toHaveAttribute('data-sign-branded-cta', 'true');
      await assertMinTouchHeight(startBtn);
      await assertNoHorizontalOverflow(mobilePage);

      // 3. Signing Ceremony
      await mobilePage.getByTestId('direct-recipient-name-input').fill('Tran Van Binh');
      await startBtn.click();
      await expect(mobilePage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
      await expect(mobilePage.getByTestId('sign-branded-header')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-brand-logo-img')).toBeVisible();
      await expect(mobilePage.getByTestId('sign-brand-footer-text')).toContainText(footerText);
      const submitBtn = mobilePage.getByTestId('ceremony-submit-btn');
      await expect(submitBtn).toHaveAttribute('data-sign-branded-cta', 'true');
      await assertMinTouchHeight(submitBtn);
      await assertNoHorizontalOverflow(mobilePage);
    } finally {
      await mobileCtx.close();
    }
  });

  await test.step('verify Vy invite copy composer AI-off guard & explicit Apply on envelope detail', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-vy-composer.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['HOP DONG DICH VU', 'Dieu khoan 1']),
    });
    const envTitle = `Ho so Vy Composer ${Date.now()}`;
    await page.locator('#sign-new-title').fill(envTitle);
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`));

    const vyInviteBtn = page.getByTestId('sign-env-vy-invite-btn');
    await expect(vyInviteBtn).toBeVisible({ timeout: 20_000 });
    await expect(vyInviteBtn).toHaveAttribute('aria-disabled', 'true');
    await expect(vyInviteBtn).toHaveAttribute('data-ai-blocked', 'off');

    // Manual subject/message editing still works when AI is off.
    await page.locator('#env-subject-input').fill('Tieu de thu cong');
    await expect(page.locator('#env-subject-input')).toHaveValue('Tieu de thu cong');

    // Enable AI meter in browser route to exercise real /api/rpc/sign/ai/draft_invite + ProposalSurface + Apply.
    await page.route('**/api/rpc/ai/meter', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            aiOn: true,
            state: 'ok',
            percent: 10,
            scope: null,
            resetAt: '2027-01-01T00:00:00.000Z',
          },
        }),
      });
    });

    await page.reload();
    await expect(page.getByTestId('sign-env-vy-invite-btn')).not.toHaveAttribute('aria-disabled', 'true');

    await page.getByTestId('sign-env-vy-invite-tone-select').selectOption('friendly');
    await page.getByTestId('sign-env-vy-invite-language-select').selectOption('en');

    const draftPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/ai/draft_invite') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-env-vy-invite-btn').click();
    expect((await draftPromise).status()).toBe(200);

    const proposal = page.getByTestId('sign-env-vy-invite-proposal');
    await expect(proposal).toBeVisible();
    const proposedSubject = (await page.getByTestId('sign-env-vy-invite-subject').innerText()).trim();
    const proposedMessage = (await page.getByTestId('sign-env-vy-invite-message').innerText()).trim();
    expect(proposedSubject.length).toBeGreaterThan(0);
    expect(proposedMessage.length).toBeGreaterThan(0);

    await page.getByTestId('sign-env-vy-invite-apply-btn').click();
    await expect(page.locator('#env-subject-input')).toHaveValue(proposedSubject);
    await expect(page.locator('#env-message-input')).toHaveValue(proposedMessage);
  });

  await test.step('reset custom branding to Ludy default and verify public hub restores default header', async () => {
    await page.goto(`/o/${slug}/sign/settings`);
    await page.getByTestId('sign-brand-reset-btn').click();
    const resetPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/branding/reset') && res.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Khôi phục mặc định' }).last().click();
    expect((await resetPromise).status()).toBe(200);
    await expect(page.getByTestId('sign-branding-status-badge')).toContainText('Mặc định Ludy');

    const checkCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const checkPage = await checkCtx.newPage();
    try {
      await checkPage.goto(publicHubUrl);
      await expect(checkPage.getByTestId('sign-public-hub-directory')).toBeVisible({ timeout: 30_000 });
      await expect(checkPage.getByTestId('sign-branded-header')).toHaveCount(0);
      await expect(checkPage.getByTestId('sign-branded-footer')).toHaveCount(0);
    } finally {
      await checkCtx.close();
    }
  });
});
