// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E for eSign Slice 29 (#7833):
//   Owner opens "Lưu hợp đồng đã ký ngoài" dialog -> uploads wet-signed PDF ->
//   fills title & signed date -> submits -> lands on detail page showing
//   external-archived badge & banner -> clicks Vy obligation-extract CTA ->
//   opens Obligations & Renewals section.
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

test('Slice 29: archive externally signed paper PDF into Contract Vault and open Vy obligation extract', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-s29-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign S29');

  await page.goto(`/o/${slug}/sign/envelopes`);
  await expect(page.getByTestId('sign-archive-external-btn')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('sign-archive-external-btn').click();

  const pdfInput = page.getByTestId('sign-archive-external-pdf-input');
  await expect(pdfInput).toBeVisible();
  await pdfInput.setInputFiles({
    name: 'hop-dong-thue-van-phong-2026.pdf',
    mimeType: 'application/pdf',
    buffer: createMinimalPdfBytes('Hop dong thue van phong 2026 120000000 VND'),
  });

  await page.getByTestId('sign-archive-external-title-input').fill('Hợp đồng thuê văn phòng Q1 2026');
  await page.getByTestId('sign-archive-external-date-input').fill('2026-06-15');
  await page.getByTestId('sign-archive-external-submit-btn').click();

  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[0-9a-f-]+$`), { timeout: 30_000 });
  await expect(page.getByTestId('sign-external-archived-badge')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('sign-external-archived-banner')).toBeVisible();

  await page.getByTestId('sign-external-extract-obligations-btn').click();
  await expect(page.getByTestId('sign-detail-obligations-section')).toBeVisible({ timeout: 15_000 });
});
