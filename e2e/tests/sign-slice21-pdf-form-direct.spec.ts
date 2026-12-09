// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E for Slice 21 (#7736):
// Upload any PDF template -> 1-click "Tạo Form & Link ký nhanh" -> open /-/sign/d#<token> ->
// fill Step 1 PDF form fields -> proceed to Step 2 /-/sign#<token> with pre-filled answers -> sign.
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function buildMinimalPdfBuffer(label: string): Buffer {
  const safe = label.replace(/[()\\]/g, '');
  const stream = `BT /F1 14 Tf 50 760 Td (${safe}) Tj ET`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    body += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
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

test('Slice 21: 1-click PDF Form & Direct Link -> Step 1 form -> Step 2 pre-filled signature', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const email = newEmail('sign-s21');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Cong ty S21 Form');
  await enableSignApp(page, slug);

  await page.goto(`/o/${slug}/sign/templates`);
  await page.getByTestId('sign-tpl-new-btn').click();
  const dialog = page.getByRole('dialog', { name: 'Tạo mẫu tài liệu ký kết' });
  await expect(dialog).toBeVisible();

  await page.locator('#sign-tpl-create-file').setInputFiles({
    name: 'phieu-dang-ky-s21.pdf',
    mimeType: 'application/pdf',
    buffer: buildMinimalPdfBuffer('Phieu Dang Ky Dich Vu S21'),
  });
  await page.locator('#sign-tpl-create-title').fill('Phiếu đăng ký PDF S21');

  const createRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/template/create') && res.request().method() === 'POST',
  );
  await page.getByTestId('sign-tpl-create-submit-btn').click();
  const createResp = await createRespPromise;
  expect(createResp.status()).toBe(200);

  await expect(page.getByText('Đang kiểm tra tệp PDF nguồn...')).toHaveCount(0, { timeout: 60_000 });

  const quickBtn = page.getByTestId('template-quick-direct-form-btn');
  await expect(quickBtn).toBeVisible({ timeout: 20_000 });

  const dlRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/template/direct_link_set') && res.request().method() === 'POST',
  );
  await quickBtn.click();
  const dlResp = await dlRespPromise;
  expect(dlResp.status()).toBe(200);
  const dlJson = (await dlResp.json()) as { json: { token?: string } };
  const directToken = dlJson.json.token;
  expect(directToken).toBeTruthy();

  const guestCtx = await browser.newContext();
  const guestPage = await guestCtx.newPage();
  try {
    await guestPage.goto(`/-/sign/d#${directToken}`);
    await expect(guestPage.getByTestId('sign-direct-ready')).toBeVisible({ timeout: 30_000 });
    await expect(guestPage.getByTestId('direct-pdf-form-fields')).toBeVisible();

    await guestPage.getByTestId('direct-recipient-name-input').fill('Trần Văn Khách');
    await guestPage.getByTestId('direct-recipient-email-input').fill('khach.s21@example.com');

    const formInputs = guestPage.locator('[data-testid^="direct-form-field-"]');
    const count = await formInputs.count();
    expect(count).toBeGreaterThanOrEqual(4);
    await formInputs.nth(0).fill('Trần Văn Khách');
    await formInputs.nth(1).fill('0900000001');
    await formInputs.nth(2).fill('001200000001');
    await formInputs.nth(3).fill('2026-12-09');

    await guestPage.getByTestId('direct-start-btn').click();

    await expect(guestPage.getByTestId('pdf-page-surface')).toBeVisible({ timeout: 30_000 });
    await expect(guestPage.locator('[data-testid="pdf-page-surface"] > .z-20')).toHaveCount(0, { timeout: 30_000 });
    // Step 2 has pre-filled form values on the ceremony canvas; complete typed signature
    await guestPage.locator('[data-testid^="ceremony-sign-btn-"]', { hasText: 'Bấm để ký' }).first().click();
    await guestPage
      .getByRole('tab', { name: 'Gõ tên' })
      .or(guestPage.getByRole('button', { name: 'Gõ tên' }))
      .click();
    await guestPage.locator('#typed-signature-input').fill('Trần Văn Khách');
    await guestPage.getByTestId('signature-pad-apply').click();

    await guestPage.getByTestId('ceremony-consent-checkbox').check();
    await guestPage.getByTestId('ceremony-submit-btn').click();
    await expect(guestPage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
  } finally {
    await guestCtx.close();
  }
});
