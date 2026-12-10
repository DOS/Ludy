// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Wave 6 Package S / Slice 36 (#7881):
// Portfolio VietQR receivables tab, KPI strip, bucket filters, human-approved batch reminders,
// and 1-click accountant CSV export.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function minimalPdfBytes(): Buffer {
  const body =
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>\nendobj\n' +
    '4 0 obj\n<< /Length 49 >>\nstream\nBT /F1 12 Tf 50 750 Td (Receivables E2E PDF) Tj ET\nendstream\nendobj\n' +
    'xref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000192 00000 n \n' +
    'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n290\n%%EOF\n';
  return Buffer.from(body, 'latin1');
}

test('eSign Slice 36: opens Receivables tab, filters installments, sends batch Zalo OA reminder, and exports accountant CSV', async ({
  page,
}) => {
  await signInNewUser(page, newEmail('sign-recv'));
  const slug = await createOrg(page, `Receivables E2E ${Date.now()}`);

  await page.goto(`/o/${slug}/sign/envelopes`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: 'receivables-e2e.pdf',
    mimeType: 'application/pdf',
    buffer: minimalPdfBytes(),
  });
  await page.locator('#sign-new-title').fill('Hop dong Cong no VietQR E2E');
  await page.getByTestId('sign-create-submit-btn').click();
  await page.waitForURL(new RegExp(`/o/${slug}/sign/envelopes/[0-9a-f-]+`));

  await page.getByTestId('sign-detail-tab-actions').click();
  await expect(page.getByTestId('sign-installments-card')).toBeVisible();
  await page.getByTestId('sign-installments-total-input').fill('12000000');
  await page.getByTestId('sign-installments-preset-50_50').click();
  await expect(page.getByTestId('sign-installment-row-1')).toBeVisible();

  await page.goto(`/o/${slug}/sign/envelopes`);
  await page.getByTestId('sign-tab-receivables').click();
  await expect(page.getByTestId('sign-receivables-panel')).toBeVisible();
  await expect(page.getByTestId('sign-receivables-kpi-strip')).toBeVisible();
  await expect(page.getByText('Hop dong Cong no VietQR E2E').first()).toBeVisible();

  // Filter to overdue (none) then back to all
  await page.getByTestId('sign-receivables-filter-overdue').click();
  await expect(page.getByTestId('sign-receivables-filter-overdue')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('sign-receivables-filter-all').click();
  await expect(page.getByText('Hop dong Cong no VietQR E2E').first()).toBeVisible();

  // Trigger 1-click accountant CSV export and verify download filename
  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('sign-receivables-export-csv-btn').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^ludy-sign-receivables-.*\.csv$/);

  // Select visible unpaid rows and send human-approved batch reminder via Zalo OA
  await page.getByTestId('sign-receivables-select-all').click();
  await page.getByTestId('sign-receivables-batch-remind-btn').click();
  await expect(page.getByTestId('sign-receivables-batch-remind-dialog')).toBeVisible();
  await page.getByTestId('sign-receivables-channel-zalo').click();
  await page.getByTestId('sign-receivables-batch-remind-submit').click();

  await expect(page.getByTestId('sign-receivables-batch-remind-dialog')).toBeHidden();
  await expect(page.getByTestId('sign-receivables-batch-summary')).toBeVisible();
});
