// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 8b (#6297):
 * Eligible active 1-external-role template -> "Gửi hàng loạt" -> 5-step wizard
 * -> in-browser CSV import -> AI-off deterministic check + disabled Vy trigger
 * -> batch creation -> live progress view -> on-demand link mint -> mobile 44px & ARIA checks.
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Bulk Send E2E'];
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

test('eSign Slice 8b: template -> bulk send wizard -> CSV import -> AI-off check -> progress & link mint -> mobile 44px (#6297)', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-bulk-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Bulk');
  await enableSignApp(page, slug);

  const templateTitle = `Mau Gui Hang Loat ${Date.now()}`;

  await test.step('create and activate eligible 1-role PDF template', async () => {
    await page.goto(`/o/${slug}/sign/templates`);
    await page.getByTestId('sign-tpl-new-btn').click();
    await expect(page.getByRole('dialog', { name: 'Tạo mẫu tài liệu ký kết' })).toBeVisible();

    await page.locator('#sign-tpl-create-title').fill(templateTitle);
    await page.locator('#sign-tpl-create-file').setInputFiles({
      name: 'mau-bulk-e2e.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes([
        'THOA THUAN BAO MAT THONG TIN (NDA)',
        'Ben A: Cong ty TNHH Ludy Viet Nam',
        'Ben B: Doi tac / Khach hang ky',
      ]),
    });
    const createRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/create') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-create-submit-btn').click();
    expect((await createRespPromise).status()).toBe(200);

    await expect(page.getByText('Đang kiểm tra tệp PDF nguồn...')).toHaveCount(0, { timeout: 60_000 });
    await expect(page.getByTestId('sign-tpl-activate-btn')).toBeEnabled({ timeout: 30_000 });

    await page.getByTestId('sign-tpl-add-role-btn').click();
    await page.locator('#sign-tpl-role-label-0').fill('Khách hàng ký');
    const rolesPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/roles_set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-save-roles-btn').click();
    expect((await rolesPromise).status()).toBe(200);
    await expect(page.locator('#sign-tpl-active-role')).toBeVisible();

    await page.getByTestId('sign-tpl-add-field-signature').click();
    const fieldsPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/fields_set') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-save-fields-btn').click();
    expect((await fieldsPromise).status()).toBe(200);

    const activatePromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/update') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-tpl-activate-btn').click();
    expect((await activatePromise).status()).toBe(200);
  });

  await test.step('launch bulk send wizard from template and verify 5-step flow', async () => {
    const bulkBtn = page.getByTestId('sign-tpl-bulk-send-btn');
    await expect(bulkBtn).toBeVisible({ timeout: 15_000 });
    await bulkBtn.click();

    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/bulk\\?templateId=`));
    await expect(page.getByTestId('sign-bulk-wizard')).toBeVisible();
    await expect(
      page.getByTestId('sign-bulk-stepper').locator('[data-slot="stepper-item"]').nth(0).locator('[data-slot="stepper-trigger"]'),
    ).toHaveAttribute('aria-current', 'step');
    await expect(page.getByTestId('sign-bulk-template-eligibility')).toContainText('Đủ điều kiện gửi hàng loạt');

    await page.getByTestId('sign-bulk-next-btn').click();
    await expect(
      page.getByTestId('sign-bulk-stepper').locator('[data-slot="stepper-item"]').nth(1).locator('[data-slot="stepper-trigger"]'),
    ).toHaveAttribute('aria-current', 'step');

    const csvPayload = [
      'Họ và tên,Email,Số điện thoại',
      'Nguyễn Văn An,an.bulk@example.com,0901234567',
      'Trần Thị Bình,binh.bulk@example.com,0912345678',
    ].join('\n');
    await page.getByTestId('sign-bulk-file-input').setInputFiles({
      name: 'danh-sach-nguoi-ky.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(`\uFEFF${csvPayload}`, 'utf8'),
    });
    await expect(page.getByTestId('sign-bulk-file-loaded')).toContainText('2');

    await page.getByTestId('sign-bulk-next-btn').click();
    await expect(
      page.getByTestId('sign-bulk-stepper').locator('[data-slot="stepper-item"]').nth(2).locator('[data-slot="stepper-trigger"]'),
    ).toHaveAttribute('aria-current', 'step');
    await expect(page.getByTestId('sign-bulk-preview-row-1')).toContainText('Nguyễn Văn An');
    await expect(page.getByTestId('sign-bulk-preview-row-2')).toContainText('Trần Thị Bình');

    // Verify AI trigger is visibly disabled pre-click with aria-disabled when AI is off.
    const vyBtn = page.getByTestId('sign-bulk-vy-check-btn');
    await expect(vyBtn).toBeDisabled();
    await expect(vyBtn).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('sign-bulk-vy-disabled-reason')).toBeVisible();

    // Keyboard navigation: focus Next button and activate via Enter.
    const nextBtn = page.getByTestId('sign-bulk-next-btn');
    await nextBtn.focus();
    await page.keyboard.press('Enter');
    await expect(
      page.getByTestId('sign-bulk-stepper').locator('[data-slot="stepper-item"]').nth(3).locator('[data-slot="stepper-trigger"]'),
    ).toHaveAttribute('aria-current', 'step');

    await page.getByTestId('sign-bulk-delivery-mode-select').selectOption('link');
    await page.getByTestId('sign-bulk-confirm-checkbox').check();
    await page.getByTestId('sign-bulk-next-btn').click();
    await expect(
      page.getByTestId('sign-bulk-stepper').locator('[data-slot="stepper-item"]').nth(4).locator('[data-slot="stepper-trigger"]'),
    ).toHaveAttribute('aria-current', 'step');

    const createBatchPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/bulk/create') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-bulk-launch-btn').click();
    const createBatchRes = await createBatchPromise;
    expect(createBatchRes.status()).toBe(200);

    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/bulk/[0-9a-f-]+$`), { timeout: 20_000 });
  });

  await test.step('verify live batch progress, on-demand link minting, and mobile 44px touch targets', async () => {
    await expect(page.getByTestId('sign-bulk-detail-summary')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('sign-bulk-batch-status')).toHaveText('Hoàn tất', { timeout: 60_000 });
    await expect(page.getByTestId('sign-bulk-recipient-row-1')).toContainText('Đã gửi');
    await expect(page.getByTestId('sign-bulk-recipient-row-2')).toContainText('Đã gửi');
    const mintBtn1 = page.getByTestId('sign-bulk-mint-link-1');
    const mintBtn2 = page.getByTestId('sign-bulk-mint-link-2');
    await expect(mintBtn1).toBeVisible();
    await expect(mintBtn2).toBeVisible();

    const mintPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/bulk/mint_link') && res.request().method() === 'POST',
    );
    await mintBtn1.click();
    expect((await mintPromise).status()).toBe(200);
    await expect(page.getByTestId('sign-bulk-minted-link-box').locator('input')).toHaveValue(/\/-\/sign#/);

    await page.setViewportSize({ width: 375, height: 812 });
    await assertNoHorizontalOverflow(page);
    await assertMinTouchHeight(page.getByTestId('sign-bulk-export-all-csv-btn'));
    await assertMinTouchHeight(page.getByTestId('sign-bulk-mint-link-1'));
    await assertMinTouchHeight(page.getByTestId('sign-bulk-open-envelope-1'));
    await assertMinTouchHeight(page.getByTestId('sign-bulk-back-list-link'));
  });
});
