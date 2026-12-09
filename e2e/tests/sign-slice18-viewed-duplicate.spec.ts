// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 18 (#7722):
 * - 1-click envelope duplicate from detail action menu and list ... row menu
 * - Saved Signer Directory quick-pick pre-filling Name / Email / Phone on a fresh draft
 * - Standalone 1-tap Zalo reminder copy working without Social installed + "Chưa mở" viewed status
 */

function createMinimalPdfBytes(title: string): Buffer {
  const safe = title.replace(/[^\x20-\x7e]/g, ' ').replace(/[()\\]/g, ' ');
  const stream = `BT\n/F1 12 Tf\n50 780 Td\n(${safe}) Tj\nET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  const header = '%PDF-1.4\n';
  const chunks = [header];
  let offset = Buffer.byteLength(header, 'latin1');
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(offset);
    chunks.push(obj);
    offset += Buffer.byteLength(obj, 'latin1');
  }
  const xref = offsets.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('');
  chunks.push(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`,
  );
  return Buffer.from(chunks.join(''), 'latin1');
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

test('eSign Slice 18: 1-click duplicate, saved signer directory pick, and standalone Zalo reminder copy', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  await signInNewUser(page, newEmail('sign-18'));
  const slug = await createOrg(page, 'Ludy Sign 18 Studio');
  await enableSignApp(page, slug);

  // 1. Create an initial envelope with a signer so the signer directory is populated
  await page.goto(`/o/${slug}/sign/envelopes`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: 'hop-dong-slice18.pdf',
    mimeType: 'application/pdf',
    buffer: createMinimalPdfBytes('Hop dong dich vu slice 18'),
  });
  await page.getByLabel(/Tên hồ sơ|Envelope title/i).fill('Hợp đồng dịch vụ Slice 18');
  await page.getByTestId('sign-create-submit-btn').click();
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[0-9a-f-]+`), { timeout: 20_000 });
  const firstEnvelopeId = page.url().split('/').pop()!;

  await expect(page.getByTestId('add-signer-form')).toBeVisible({ timeout: 20_000 });
  await page.locator('#signer-name').fill('Nguyễn Minh Khôi');
  await page.locator('#signer-email').fill('khoi@example.com');
  await page.locator('#signer-phone').fill('0900000001');
  await page.locator('#signer-delivery').selectOption('link');
  await page.getByRole('button', { name: 'Thêm người nhận' }).click();
  await expect(page.getByTestId('signer-list')).toContainText('Nguyễn Minh Khôi', { timeout: 15_000 });

  // 2. 1-click duplicate from detail action menu
  await page.getByTestId('sign-detail-more-menu-btn').click();
  await page.getByTestId('sign-duplicate-envelope-btn').click();
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/(?!${firstEnvelopeId})[0-9a-f-]+`), {
    timeout: 20_000,
  });
  await expect(page.getByRole('heading', { level: 1 })).toContainText('(Bản sao)', { timeout: 15_000 });
  await expect(page.getByTestId('signer-list')).toContainText('Nguyễn Minh Khôi');

  // 3. Saved signer directory quick-pick pre-fills Name / Email / Phone
  await expect(page.getByTestId('signer-directory-toggle')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('signer-directory-toggle').click();
  await expect(page.getByTestId('signer-directory-panel')).toBeVisible();
  await page.getByTestId('signer-directory-option-0').click();
  await expect(page.locator('#signer-name')).toHaveValue('Nguyễn Minh Khôi');
  await expect(page.locator('#signer-email')).toHaveValue('khoi@example.com');
  await expect(page.locator('#signer-phone')).toHaveValue('0900000001');

  // 4. Wait for PDF inspection, place signature field, send (without Social enabled), and verify standalone Zalo reminder copy + Chưa mở status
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

  await page.getByTestId('palette-add-signature').click();
  await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);
  await page.getByTestId('sign-save-fields-btn').click();
  await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled({ timeout: 15_000 });

  await page.getByTestId('sign-send-open-btn').click();
  const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
  await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

  await expect(page.locator('[data-testid^="signer-not-opened-"]').first()).toContainText('Chưa mở');
  const standaloneZaloRemindBtn = page.locator('[data-testid^="signer-copy-zalo-reminder-"]').first();
  await expect(standaloneZaloRemindBtn).toBeVisible();
  await standaloneZaloRemindBtn.click();
  await expect(page.getByText('Đã chép tin nhắn nhắc ký kèm link cho Zalo.')).toBeVisible({ timeout: 15_000 });
  const copiedReminder = await page.evaluate(() => navigator.clipboard.readText());
  expect(copiedReminder).toContain('Nguyễn Minh Khôi');
  expect(copiedReminder).toContain('/-/sign#');

  // 5. Verify 1-click duplicate and standalone Zalo reminder in list ... row menu
  const sentDuplicateId = page.url().split('/').pop()!;
  await page.goto(`/o/${slug}/sign/envelopes`);
  await expect(page.getByTestId('sign-envelope-list')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId(`sign-row-menu-${sentDuplicateId}`).click();
  await expect(page.getByTestId(`sign-row-zalo-remind-${sentDuplicateId}`)).toBeVisible();
  await expect(page.getByTestId('sign-duplicate-envelope-btn')).toBeVisible();
  await page.getByTestId('sign-duplicate-envelope-btn').click();
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/(?!${sentDuplicateId})[0-9a-f-]+`), {
    timeout: 20_000,
  });
});
