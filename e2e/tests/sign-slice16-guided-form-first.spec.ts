// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 16 (#7354):
 * 1. Desktop (1366x768) SignWell guided signing bar on /-/sign#<token>:
 *    - Sticky ceremony-desktop-guided-bar with "Bắt đầu ký" -> "Tiếp theo: ..." -> "Đến bước xác nhận & gửi"
 *    - Spotlight ring on active field card + consent guardrail highlight when Finish is clicked before consent
 *    - Clean signing completion after checking consent
 * 2. Mobile (375x812) DocuSeal 2-step Form-First Direct Link on /-/sign/d#<token>:
 *    - 2-step stepper header (1. Điền thông tin -> 2. Xem & Ký)
 *    - Zero horizontal overflow, >= 44px touch targets, collapsible PDF preview toggle
 *    - Polite non-blocking placeholder hint on blur, then clean handoff into /-/sign ceremony
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 16 Guided Signing E2E'];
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

test('eSign Slice 16: desktop guided signing bar & mobile 375px Direct Link 2-step Form-First flow (#7354)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-slice16-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Slice 16');
  await enableSignApp(page, slug);

  let signingToken = '';

  await test.step('create and send an envelope with signature + text fields for desktop guided signing', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-guided-desktop.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['HOP DONG DICH VU GUIDED', 'Ben A: Cong ty E2E', 'Ben B: Doi tac Desktop']),
    });
    await page.locator('#sign-new-title').fill(`Ho so Guided Desktop ${Date.now()}`);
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
    await form.locator('#signer-name').fill('Nguyen Van Desktop');
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van Desktop');

    await page.getByTestId('palette-add-signature').click();
    await page.getByTestId('palette-add-text').click();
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
    const sendRes = await sendPromise;
    expect(sendRes.status()).toBe(200);
    const sendPayload = (await sendRes.json()) as {
      json?: { links?: Array<{ token?: string }> };
    };
    signingToken = sendPayload.json?.links?.[0]?.token ?? '';
    expect(signingToken.length).toBeGreaterThan(20);
  });

  await test.step('complete desktop /-/sign#<token> using SignWell sticky guided bar', async () => {
    const publicDesktopCtx = await browser.newContext({
      viewport: { width: 1366, height: 768 },
    });
    const publicPage = await publicDesktopCtx.newPage();
    try {
      await publicPage.goto(`/-/sign#${signingToken}`);
      await expect(publicPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 25_000 });

      const guidedBar = publicPage.getByTestId('ceremony-desktop-guided-bar');
      await expect(guidedBar).toBeVisible();
      await expect(publicPage.getByTestId('ceremony-desktop-next-btn')).toContainText('Bắt đầu ký');

      // Click Start signing -> spotlights active field, then open signature pad if not already open.
      await publicPage.getByTestId('ceremony-desktop-next-btn').click();
      await expect(publicPage.locator('[data-testid^="ceremony-field-card-"][data-active="true"]')).toBeVisible();
      const padDialog = publicPage.getByTestId('signature-pad-dialog');
      if (!(await padDialog.isVisible())) {
        await publicPage.locator('[data-testid^="ceremony-sign-btn-"]').first().click();
      }
      await expect(padDialog).toBeVisible();
      await publicPage.getByRole('tab', { name: 'Gõ tên' }).click();
      await publicPage.locator('#typed-signature-input').fill('Nguyen Van Desktop');
      await publicPage.getByTestId('signature-pad-apply').click();
      await expect(padDialog).toBeHidden();

      // Guided bar advances to Next: ... (còn 1).
      await expect(publicPage.getByTestId('ceremony-desktop-next-btn')).toContainText('Tiếp theo:');
      await publicPage.getByTestId('ceremony-desktop-next-btn').click();

      const textInput = publicPage.locator('input[id^="ceremony-field-input-"]').first();
      await textInput.fill('0101234567');
      await textInput.press('Enter');

      // All required fields completed -> Finish button appears.
      const finishBtn = publicPage.getByTestId('ceremony-desktop-finish-btn');
      await expect(finishBtn).toBeVisible();

      // Clicking Finish before consent focuses consent input and does NOT submit.
      await finishBtn.click();
      await expect(publicPage.getByTestId('ceremony-consent-checkbox')).toBeVisible();

      await publicPage.getByTestId('ceremony-consent-checkbox').click();
      await finishBtn.click();
      await expect(publicPage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 25_000 });
    } finally {
      await publicDesktopCtx.close();
    }
  });

  let directUrl = '';

  await test.step('create 1-role template, run Vy intake check, and enable Direct Link', async () => {
    await page.goto(`/o/${slug}/sign/templates`);
    await page.getByTestId('sign-tpl-new-btn').click();
    await page.locator('#sign-tpl-create-title').fill(`Mau Direct Form-First ${Date.now()}`);
    await page.locator('#sign-tpl-create-file').setInputFiles({
      name: 'mau-direct-form-first.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['HOP DONG DIRECT FORM FIRST', 'Ben ky: Doi tac']),
    });
    await page.getByTestId('sign-tpl-create-submit-btn').click();
    await expect(page.getByTestId('sign-tpl-activate-btn')).toBeEnabled({ timeout: 60_000 });

    await page.getByTestId('sign-tpl-add-role-btn').click();
    await page.getByTestId('sign-tpl-save-roles-btn').click();
    await page.getByTestId('sign-tpl-add-field-signature').click();
    await page.getByTestId('sign-tpl-save-fields-btn').click();
    await page.getByTestId('sign-tpl-activate-btn').click();
    await expect(page.getByTestId('sign-tpl-direct-link-card')).toBeVisible({ timeout: 15_000 });

    const intakeBtn = page.getByTestId('sign-tpl-intake-check-btn');
    await expect(intakeBtn).toBeVisible();
    await expect(intakeBtn).toHaveAttribute('aria-disabled', 'true', { timeout: 10_000 });
    await expect(intakeBtn).toHaveAttribute('data-ai-blocked', 'off');

    const directToggle = page.locator('#sign-tpl-direct-enabled');
    await directToggle.click();
    const directUrlInput = page.locator('#sign-tpl-direct-url');
    await expect(directUrlInput).toBeVisible({ timeout: 15_000 });
    directUrl = await directUrlInput.inputValue();
    expect(directUrl).toContain('/-/sign/d#');
  });

  await test.step('open /-/sign/d#<token> at 375x812 mobile viewport with Form-First 2-step layout', async () => {
    const publicMobileCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
    });
    const publicPage = await publicMobileCtx.newPage();
    try {
      await publicPage.goto(directUrl);
      await expect(publicPage.getByTestId('sign-direct-ready')).toBeVisible({ timeout: 25_000 });
      await expect(publicPage.getByTestId('sign-direct-stepper')).toBeVisible();
      await expect(publicPage.getByTestId('sign-direct-stepper')).toContainText('1. Điền thông tin');
      await expect(publicPage.getByTestId('sign-direct-stepper')).toContainText('2. Xem & Ký');

      await assertNoHorizontalOverflow(publicPage);
      await assertMinTouchHeight(publicPage.getByTestId('sign-direct-pdf-toggle-btn'));
      await assertMinTouchHeight(publicPage.getByTestId('direct-start-btn'));

      // Polite placeholder hint on blur (non-blocking), then real name -> hands off to /-/sign.
      const nameInput = publicPage.getByTestId('direct-recipient-name-input');
      await nameInput.fill('test');
      await nameInput.blur();
      await expect(publicPage.getByTestId('direct-recipient-name-hint')).toBeVisible();

      await nameInput.fill('Trần Thị Mobile');
      await expect(publicPage.getByTestId('direct-recipient-name-hint')).toBeHidden();

      await publicPage.getByTestId('direct-start-btn').click();
      await expect(publicPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 25_000 });
    } finally {
      await publicMobileCtx.close();
    }
  });
});
