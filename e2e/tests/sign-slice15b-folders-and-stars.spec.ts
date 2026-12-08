// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 15b (#7483):
 * - Documenso horizontal Folders bar: create, filter, breadcrumb clear, delete (preserving envelopes unfiled)
 * - Starred toggle on row + ★ Đã gắn sao filter pill
 * - 5-column Documents table with recipient initials avatar + ... row menu + Move-to-Folder dialog
 * - Mobile 375x812 zero horizontal overflow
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

test('eSign Slice 15b: Folders, Starred filter, 5-column Documents table, Move-to-Folder & 375px mobile', async ({
  page,
}) => {
  test.setTimeout(120_000);

  await signInNewUser(page, newEmail('sign-15b'));
  const slug = await createOrg(page, 'Ludy Sign 15b Studio');
  await enableSignApp(page, slug);

  await page.goto(`/o/${slug}/sign/envelopes`);
  await expect(page.getByTestId('sign-folders-bar')).toBeVisible({ timeout: 15_000 });

  // 1. Create a folder from the empty Documenso dashed CTA
  await page.getByTestId('sign-create-folder-btn').click();
  await expect(page.getByTestId('sign-folder-form-dialog')).toBeVisible();
  await page.getByTestId('sign-folder-name-input').fill('Thuê mặt bằng');
  await page.getByTestId('sign-folder-form-submit-btn').click();
  await expect(page.getByTestId('sign-folder-form-dialog')).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId('sign-folders-bar')).toContainText('Thuê mặt bằng');

  // 2. Create an envelope and add one signer so recipient initials avatar renders in table
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: 'hop-dong-thue-van-phong.pdf',
    mimeType: 'application/pdf',
    buffer: createMinimalPdfBytes('Hop dong thue mat bang van phong'),
  });
  await page.getByLabel(/Tên hồ sơ|Envelope title/i).fill('Hợp đồng thuê văn phòng Q1');
  await page.getByTestId('sign-create-submit-btn').click();
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[0-9a-f-]+`), { timeout: 20_000 });
  const envelopeId = page.url().split('/').pop()!;

  // Add signer so recipient initials avatar appears on the list
  await expect(page.getByTestId('add-signer-form')).toBeVisible({ timeout: 20_000 });
  await page.locator('#signer-name').fill('Nguyễn Văn An');
  await page.locator('#signer-delivery').selectOption('link');
  await page.getByRole('button', { name: 'Thêm người nhận' }).click();
  await expect(page.getByTestId('signer-list')).toContainText('Nguyễn Văn An', { timeout: 15_000 });

  // Return to envelopes workspace
  await page.goto(`/o/${slug}/sign/envelopes`);
  await expect(page.getByTestId('sign-envelope-list')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('sign-envelope-list')).toContainText('Hợp đồng thuê văn phòng Q1');
  await expect(page.getByTestId('sign-recipient-avatars')).toContainText('NA');
  await expect(page.getByTestId('sign-envelope-list')).toContainText('0/1');

  // 3. Toggle star on row and verify ★ Đã gắn sao filter pill
  const starBtn = page.getByTestId(`sign-row-star-${envelopeId}`);
  await expect(starBtn).toHaveAttribute('aria-pressed', 'false');
  await starBtn.click();
  await expect(starBtn).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });

  const starredFilterBtn = page.getByTestId('sign-filter-starred-btn');
  await starredFilterBtn.click();
  await expect(starredFilterBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('sign-envelope-list')).toContainText('Hợp đồng thuê văn phòng Q1');
  await starredFilterBtn.click();
  await expect(starredFilterBtn).toHaveAttribute('aria-pressed', 'false');

  // 4. Move envelope to folder via ... overflow menu + deterministic suggestion
  await page.getByTestId(`sign-row-menu-${envelopeId}`).click();
  await page.getByTestId(`sign-row-move-folder-${envelopeId}`).click();
  await expect(page.getByTestId('sign-move-folder-dialog')).toBeVisible();
  await expect(page.getByTestId('sign-folder-suggestion-card')).toContainText('Thuê mặt bằng');
  await page.getByTestId('sign-folder-use-suggestion-btn').click();
  await page.getByTestId('sign-folder-move-submit-btn').click();
  await expect(page.getByTestId('sign-move-folder-dialog')).toBeHidden({ timeout: 15_000 });

  // 5. Filter by folder tile and clear via breadcrumb
  const folderTile = page.locator('[data-testid^="sign-folder-tile-"]').first();
  await folderTile.click();
  await expect(page.getByTestId('sign-folder-breadcrumb')).toBeVisible();
  await expect(page.getByTestId('sign-envelope-list')).toContainText('Hợp đồng thuê văn phòng Q1');
  await page.getByTestId('sign-clear-folder-filter-btn').click();
  await expect(page.getByTestId('sign-folder-breadcrumb')).toBeHidden();

  // 6. Delete folder and confirm envelope is preserved unfiled
  await page.locator('[data-testid^="sign-folder-menu-"]').first().click();
  await page.locator('[data-testid^="sign-folder-delete-"]').first().click();
  await expect(page.getByTestId('sign-folder-delete-dialog')).toBeVisible();
  await page.getByTestId('sign-folder-delete-confirm-btn').click();
  await expect(page.getByTestId('sign-folder-delete-dialog')).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId('sign-envelope-list')).toContainText('Hợp đồng thuê văn phòng Q1');

  // 7. Mobile 375x812 zero horizontal overflow check
  await page.setViewportSize({ width: 375, height: 812 });
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
});
