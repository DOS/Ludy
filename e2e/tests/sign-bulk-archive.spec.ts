// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E for eSign Wave 5 Package P (Slice 33, #7854):
//   Owner opens Tools menu -> Bulk archive signed PDFs -> adds 2 sample PDFs ->
//   edits title inline -> archives sequentially into Contract Vault ->
//   sees post-archive summary & Vy extraction CTA -> closes dialog ->
//   verifies both archived contracts appear in the envelope list.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function createMinimalPdfBytes(title: string): Buffer {
  const safeTitle = title.replace(/[^\x20-\x7e]/g, ' ').replace(/[()\\]/g, '');
  const commands = `BT\n/F1 12 Tf\n50 760 Td\n(${safeTitle}) Tj\nET`;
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
  const xrefRows = offsets.map((pos) => `${String(pos).padStart(10, '0')} 00000 n \n`).join('');
  chunks.push(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xrefRows}` +
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`,
  );
  return Buffer.from(chunks.join(''), 'latin1');
}

test('Slice 33: bulk archive 2 legacy paper-signed PDFs into Contract Vault and verify in list', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-s33-bulk');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign S33 Bulk');

  await page.goto(`/o/${slug}/sign/envelopes`);
  await expect(page.getByTestId('sign-tools-menu-btn')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('sign-tools-menu-btn').click();

  const bulkTrigger = page.getByTestId('sign-open-bulk-archive-btn');
  await expect(bulkTrigger).toBeVisible({ timeout: 10_000 });
  await bulkTrigger.click();

  const dialog = page.getByTestId('sign-bulk-archive-dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });

  await page.getByTestId('sign-bulk-archive-file-input').setInputFiles([
    {
      name: 'hop-dong-thue-kho-2026.pdf',
      mimeType: 'application/pdf',
      buffer: createMinimalPdfBytes('Hop dong thue kho 2026 90000000 VND'),
    },
    {
      name: 'hop-dong-dich-vu-it-2026.pdf',
      mimeType: 'application/pdf',
      buffer: createMinimalPdfBytes('Hop dong dich vu IT 2026 45000000 VND'),
    },
  ]);

  const rows = dialog.getByTestId('sign-bulk-archive-row');
  await expect(rows).toHaveCount(2);

  const firstTitleInput = rows.nth(0).getByTestId('sign-bulk-archive-title-input');
  await firstTitleInput.fill('Hợp đồng thuê kho Q1 2026');
  const secondTitleInput = rows.nth(1).getByTestId('sign-bulk-archive-title-input');
  await secondTitleInput.fill('Hợp đồng dịch vụ IT 2026');

  await page.getByTestId('sign-bulk-archive-default-date').fill('2026-06-10');
  await page.getByTestId('sign-bulk-archive-apply-defaults-btn').click();

  await page.getByTestId('sign-bulk-archive-submit-btn').click();

  const summaryBanner = page.getByTestId('sign-bulk-archive-summary-banner');
  await expect(summaryBanner).toBeVisible({ timeout: 45_000 });
  await expect(summaryBanner).toContainText('2/2', { timeout: 45_000 });
  await expect(page.getByTestId('sign-bulk-archive-vy-extract-btn')).toBeVisible();

  await dialog.getByRole('button', { name: /^(Đóng|Close|Hủy|Cancel)$/i }).first().click();
  await expect(dialog).not.toBeVisible({ timeout: 10_000 });

  await expect(page.getByText('Hợp đồng thuê kho Q1 2026')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Hợp đồng dịch vụ IT 2026')).toBeVisible({ timeout: 30_000 });
});
