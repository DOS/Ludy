// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 12b (#6668):
 * 1. Authenticated /o/$slug/sign/templates at 375x812 mobile viewport:
 *    - 1-tap install of "Hợp đồng dịch vụ" and "Hợp đồng thuê văn phòng / nhà ở" via SignStarterGallery,
 *      verifying created templates have 2 pre-placed roles & 6 fields, zero horizontal overflow, and >= 44px touch targets.
 * 2. Public /-/sign#<token> at 375x812 mobile viewport:
 *    - Verifies ceremony-mobile-dock progress bar + "Trường tiếp theo" jump,
 *      signing via responsive bottom-sheet SignaturePadModal, consent guardrail (no bypass),
 *      clean completion submit, zero horizontal overflow, and >= 44px touch targets.
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 12b Mobile Ceremony E2E'];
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

test('eSign Slice 12b: SME starter template gallery 1-tap install & mobile 375px signing ceremony bottom dock (#6668)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-slice12b-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Starter Mobile');
  await enableSignApp(page, slug);

  await test.step('install Service Agreement and Office/House Lease starter templates at 375x812 mobile viewport', async () => {
    const storageState = await page.context().storageState();
    const mobileCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
      storageState,
    });
    const mobilePage = await mobileCtx.newPage();
    try {
      await mobilePage.goto(`/o/${slug}/sign/templates`);
      await expect(mobilePage.getByTestId('sign-starter-gallery')).toBeVisible({ timeout: 20_000 });

      await assertMinTouchHeight(mobilePage.getByTestId('starter-install-service_agreement'));
      await assertMinTouchHeight(mobilePage.getByTestId('starter-customize-service_agreement'));
      await assertMinTouchHeight(mobilePage.getByTestId('starter-install-office_house_lease'));
      await assertNoHorizontalOverflow(mobilePage);

      const installServicePromise = mobilePage.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/template/installStarter') && res.request().method() === 'POST',
      );
      await mobilePage.getByTestId('starter-install-service_agreement').click();
      const serviceRes = await installServicePromise;
      expect(serviceRes.status()).toBe(200);
      const servicePayload = (await serviceRes.json()) as {
        json?: { templateId?: string; rolesCount?: number; fieldsCount?: number };
      };
      expect(servicePayload.json?.rolesCount).toBe(2);
      expect(servicePayload.json?.fieldsCount).toBe(6);
      const serviceTemplateId = servicePayload.json?.templateId ?? '';
      expect(serviceTemplateId.length).toBeGreaterThan(0);

      const serviceItem = mobilePage.getByTestId(`sign-tpl-item-${serviceTemplateId}`);
      await expect(serviceItem).toBeVisible({ timeout: 20_000 });
      await expect(serviceItem).toContainText('2');
      await expect(serviceItem).toContainText('6');
      await assertNoHorizontalOverflow(mobilePage);

      // Expand the collapsible starter gallery above the list and install Office & House Lease.
      const toggleBtn = mobilePage.getByTestId('sign-starter-gallery-toggle');
      await assertMinTouchHeight(toggleBtn);
      await toggleBtn.click();
      await expect(mobilePage.getByTestId('starter-install-office_house_lease')).toBeVisible();

      const installLeasePromise = mobilePage.waitForResponse(
        (res) => res.url().includes('/api/rpc/sign/template/installStarter') && res.request().method() === 'POST',
      );
      await mobilePage.getByTestId('starter-install-office_house_lease').click();
      const leaseRes = await installLeasePromise;
      expect(leaseRes.status()).toBe(200);
      const leasePayload = (await leaseRes.json()) as {
        json?: { templateId?: string; rolesCount?: number; fieldsCount?: number };
      };
      expect(leasePayload.json?.rolesCount).toBe(2);
      expect(leasePayload.json?.fieldsCount).toBe(6);
      const leaseTemplateId = leasePayload.json?.templateId ?? '';
      expect(leaseTemplateId.length).toBeGreaterThan(0);

      const leaseItem = mobilePage.getByTestId(`sign-tpl-item-${leaseTemplateId}`);
      await expect(leaseItem).toBeVisible({ timeout: 20_000 });
      await expect(leaseItem).toContainText('2');
      await expect(leaseItem).toContainText('6');
      await assertNoHorizontalOverflow(mobilePage);
    } finally {
      await mobileCtx.close();
    }
  });

  let signingToken = '';

  await test.step('create and send an envelope with signature + text fields and mint public signing link', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-mobile-ceremony.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['HOP DONG DICH VU MOBILE', 'Ben A: Cong ty E2E', 'Ben B: Doi tac Di dong']),
    });
    await page.locator('#sign-new-title').fill(`Ho so Mobile Ceremony ${Date.now()}`);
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
    await form.locator('#signer-name').fill('Nguyen Van Mobile');
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van Mobile');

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

  await test.step('complete public /-/sign#<token> ceremony on 375x812 mobile using bottom dock and signature sheet', async () => {
    const publicMobileCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
    });
    const publicPage = await publicMobileCtx.newPage();
    try {
      await publicPage.goto(`/-/sign#${signingToken}`);
      await expect(publicPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 25_000 });

      const dock = publicPage.getByTestId('ceremony-mobile-dock');
      await expect(dock).toBeVisible();
      await expect(publicPage.getByTestId('ceremony-mobile-progress')).toHaveAttribute('role', 'progressbar');
      await expect(publicPage.getByTestId('ceremony-mobile-counter')).toContainText('0/2');
      await assertMinTouchHeight(publicPage.getByTestId('ceremony-mobile-next-btn'));
      await assertNoHorizontalOverflow(publicPage);

      // Jump to next field via bottom dock.
      await publicPage.getByTestId('ceremony-mobile-next-btn').click();

      // Open responsive bottom-sheet SignaturePadModal and apply typed signature.
      const signBtn = publicPage.locator('[data-testid^="ceremony-sign-btn-"]').first();
      await assertMinTouchHeight(signBtn);
      await signBtn.click();
      await expect(publicPage.getByTestId('signature-pad-dialog')).toBeVisible();
      await publicPage.getByRole('tab', { name: 'Gõ tên' }).click();
      await publicPage.locator('#typed-signature-input').fill('Nguyen Van Mobile');
      await assertMinTouchHeight(publicPage.getByTestId('signature-pad-apply'));
      await publicPage.getByTestId('signature-pad-apply').click();
      await expect(publicPage.getByTestId('ceremony-mobile-counter')).toContainText('1/2');

      // Fill remaining required text field.
      const textInput = publicPage.locator('input[id^="ceremony-field-input-"]').first();
      await textInput.fill('Giam doc');

      // Bottom dock switches to Finish CTA once all required fields are complete.
      const finishBtn = publicPage.getByTestId('ceremony-mobile-finish-btn');
      await assertMinTouchHeight(finishBtn);
      await expect(publicPage.getByTestId('ceremony-mobile-counter')).toContainText('2/2');

      // Clicking Finish before consent must NOT submit (consent guardrail).
      await finishBtn.click();
      await expect(publicPage.getByTestId('ceremony-submit-btn')).toBeDisabled();

      // Check consent and submit via mobile dock Finish CTA.
      await publicPage.getByTestId('ceremony-consent-checkbox').click();
      await expect(publicPage.getByTestId('ceremony-submit-btn')).toBeEnabled();

      const submitPromise = publicPage.waitForResponse(
        (res) => res.url().includes('/api/sign/submit') && res.request().method() === 'POST',
      );
      await finishBtn.click();
      expect((await submitPromise).status()).toBe(200);

      await expect(publicPage.getByText('Bạn đã hoàn tất phần ký')).toBeVisible({ timeout: 20_000 });
      await assertNoHorizontalOverflow(publicPage);
    } finally {
      await publicMobileCtx.close();
    }
  });
});
