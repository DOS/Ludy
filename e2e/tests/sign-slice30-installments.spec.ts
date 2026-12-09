// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Wave 4B Slice 30 (#7840):
// Multi-installment payment schedule presets (50/50, 30/40/30, 30/70), per-milestone VietQR
// toggle + CK-<code> code, and 1-click mark-paid flow.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function minimalPdfBytes(): Buffer {
  const body =
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>\nendobj\n' +
    '4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 50 750 Td (Installment E2E) Tj ET\nendstream\nendobj\n' +
    'xref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000192 00000 n \n' +
    'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n285\n%%EOF\n';
  return Buffer.from(body, 'latin1');
}

test('eSign Slice 30: applies 50/50 preset, shows VietQR, and marks milestone paid', async ({ page }) => {
  await signInNewUser(page, newEmail('sign-inst'));
  const slug = await createOrg(page, `Installment E2E ${Date.now()}`);

  // Configure default VietQR bank profile in eSign Settings first.
  await page.goto(`/o/${slug}/sign/settings`);
  const bankCard = page.getByTestId('sign-deposit-profile-card');
  if (await bankCard.isVisible().catch(() => false)) {
    const accountInput = bankCard.locator('input').nth(1);
    if (await accountInput.isVisible().catch(() => false)) {
      await accountInput.fill('0123456789');
    }
  }

  // Create a new signing envelope from /sign/envelopes.
  await page.goto(`/o/${slug}/sign/envelopes`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: 'installment-contract.pdf',
    mimeType: 'application/pdf',
    buffer: minimalPdfBytes(),
  });
  await page.locator('#sign-new-title').fill('Hop dong thanh toan nhieu dot E2E');
  await page.getByTestId('sign-create-submit-btn').click();
  await page.waitForURL(new RegExp(`/o/${slug}/sign/envelopes/[0-9a-f-]+`));

  await page.getByTestId('sign-detail-tab-actions').click();

  const card = page.getByTestId('sign-installments-card');
  await expect(card).toBeVisible();

  await page.getByTestId('sign-installments-total-input').fill('10000000');
  await page.getByTestId('sign-installments-preset-50_50').click();

  await expect(page.getByTestId('sign-installment-row-1')).toBeVisible();
  await expect(page.getByTestId('sign-installment-row-2')).toBeVisible();
  await expect(page.getByTestId('sign-installment-row-1')).toContainText('CK-');

  await page.getByTestId('sign-installment-mark-paid-1').click();
  await expect(page.getByTestId('sign-installment-mark-paid-1')).toBeHidden();
});
