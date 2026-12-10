// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Wave 5 Package N / Slice 31 (#7852):
// Per-installment auto-remind toggle (default off), 1-tap Remind dialog (Email & Zalo OA tabs),
// and reminder count badge update after human-approved confirmation.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function minimalPdfBytes(): Buffer {
  const body =
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>\nendobj\n' +
    '4 0 obj\n<< /Length 49 >>\nstream\nBT /F1 12 Tf 50 750 Td (Installment Remind E2E) Tj ET\nendstream\nendobj\n' +
    'xref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000192 00000 n \n' +
    'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n290\n%%EOF\n';
  return Buffer.from(body, 'latin1');
}

test('eSign Slice 31: toggles installment auto-remind and records human-approved Zalo OA payment reminder', async ({
  page,
}) => {
  await signInNewUser(page, newEmail('sign-inst-rem'));
  const slug = await createOrg(page, `Installment Remind E2E ${Date.now()}`);

  await page.goto(`/o/${slug}/sign/envelopes`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: 'installment-remind.pdf',
    mimeType: 'application/pdf',
    buffer: minimalPdfBytes(),
  });
  await page.locator('#sign-new-title').fill('Hop dong nhac thanh toan dot E2E');
  await page.getByTestId('sign-create-submit-btn').click();
  await page.waitForURL(new RegExp(`/o/${slug}/sign/envelopes/[0-9a-f-]+`));

  await page.getByTestId('sign-detail-tab-actions').click();
  await expect(page.getByTestId('sign-installments-card')).toBeVisible();

  await page.getByTestId('sign-installments-total-input').fill('10000000');
  await page.getByTestId('sign-installments-preset-50_50').click();
  await expect(page.getByTestId('sign-installment-row-1')).toBeVisible();

  const autoRemindCheckbox = page.getByTestId('sign-installment-auto-remind-1');
  await expect(autoRemindCheckbox).not.toBeChecked();
  await autoRemindCheckbox.check();
  await expect(autoRemindCheckbox).toBeChecked();

  await page.getByTestId('sign-installment-remind-1').click();
  await expect(page.getByTestId('sign-installment-remind-dialog')).toBeVisible();

  await page.getByTestId('sign-installment-remind-tab-zalo').click();
  await expect(page.getByTestId('sign-installment-remind-copy-zalo')).toBeVisible();
  await page.getByTestId('sign-installment-remind-submit').click();

  await expect(page.getByTestId('sign-installment-remind-dialog')).toBeHidden();
  await expect(page.getByTestId('sign-installment-reminded-badge-1')).toBeVisible();
});
