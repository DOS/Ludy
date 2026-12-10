// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Wave 4B / Slice 28 (#7839):
// Sender adds passcode-protected signer -> sends envelope -> signer opens public link ->
// sees passcode prompt + hint -> wrong PIN rejected -> correct PIN unlocks signing ceremony.
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function createMinimalPdfBytes(): Buffer {
  const commands = 'BT /F1 12 Tf 50 760 Td (Ludy eSign Slice 28 Passcode Test) Tj ET';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(commands, 'latin1')} >>\nstream\n${commands}\nendstream\nendobj\n`,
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

async function enableSignApp(page: Page, slug: string): Promise<void> {
  await page.goto(`/o/${slug}/settings/apps`);
  const sw = page.getByTestId('org-app-sign').getByRole('switch');
  await expect(sw).toBeVisible({ timeout: 20_000 });
  if (!(await sw.isChecked())) {
    await sw.click();
  }
  await expect(sw).toBeChecked();
}

test('Slice 28 passcode gate blocks ceremony until correct PIN is entered (#7839)', async ({ page, browser }) => {
  await page.goto('/');
  await signInNewUser(page, newEmail('sign-s28'));
  const slug = await createOrg(page, 'Ludy Sign Passcode E2E');
  await enableSignApp(page, slug);

  // Create a new envelope with a minimal PDF
  await page.goto(`/o/${slug}/sign/envelopes`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: 'passcode-contract.pdf',
    mimeType: 'application/pdf',
    buffer: createMinimalPdfBytes(),
  });
  await page.locator('#sign-new-title').fill('Hop dong bao mat PIN');
  await page.getByTestId('sign-create-submit-btn').click();

  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 20_000 });

  // Wait for PDF inspect to pass
  await expect
    .poll(
      async () => {
        const badgeVisible = await page.getByText('PDF đạt chuẩn', { exact: true }).isVisible();
        if (!badgeVisible) await page.reload();
        return badgeVisible;
      },
      { message: 'PDF inspect status to become passed', timeout: 60_000, intervals: [1500, 2500, 3500] },
    )
    .toBe(true);

  // Add signer with passcode + hint
  const form = page.getByTestId('add-signer-form');
  await form.locator('#signer-name').fill('Nguyen Van A');
  await form.locator('#signer-delivery').selectOption('link');
  await form.getByTestId('signer-passcode-toggle').click();
  await form.getByTestId('signer-passcode-input').fill('2580');
  await form.getByTestId('signer-passcode-hint-input').fill('4 so cuoi SDT');
  await form.getByRole('button', { name: /Thêm người nhận|Add recipient/i }).click();

  await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van A', { timeout: 15_000 });
  await expect(page.getByTestId('signer-list')).toContainText(/Có mã PIN|PIN protected/i);

  // Place a signature field and save
  await page.getByTestId('palette-add-signature').click();
  await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);
  await page.getByTestId('sign-save-fields-btn').click();
  await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

  // Send envelope through human-gated confirmation dialog
  await page.getByTestId('sign-send-open-btn').click();
  const confirmDialog = page.getByRole('dialog', { name: /Xác nhận gửi yêu cầu ký|Confirm sending/i });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: /Gửi yêu cầu ký|Send/i }).click();
  await expect(page.getByText('Đã gửi', { exact: true })).toBeVisible({ timeout: 20_000 });

  const linkCard = page.getByTestId('minted-zalo-links-card');
  const linkInput = linkCard.locator('[data-slot="copy-field"] input').first();
  await expect(linkInput).toBeVisible({ timeout: 20_000 });
  const signingUrl = await linkInput.inputValue();
  expect(signingUrl).toContain('/-/sign#');

  // Open signing link in a fresh unauthenticated context
  const signerContext = await browser.newContext();
  const signerPage = await signerContext.newPage();
  try {
    await signerPage.goto(signingUrl);

    // Passcode gate appears with hint; ceremony is NOT visible yet
    await expect(signerPage.getByTestId('sign-ceremony-passcode')).toBeVisible({ timeout: 20_000 });
    await expect(signerPage.getByTestId('passcode-hint')).toContainText('4 so cuoi SDT');

    // Wrong PIN shows remaining attempts error
    await signerPage.getByTestId('passcode-input').fill('0000');
    await signerPage.getByTestId('passcode-unlock-btn').click();
    await expect(signerPage.getByTestId('passcode-error')).toBeVisible({ timeout: 10_000 });
    await expect(signerPage.getByTestId('sign-ceremony-passcode')).toBeVisible();

    // Correct PIN unlocks full signing ceremony
    await signerPage.getByTestId('passcode-input').fill('2580');
    await signerPage.getByTestId('passcode-unlock-btn').click();
    await expect(signerPage.getByTestId('sign-ceremony-passcode')).toBeHidden({ timeout: 15_000 });
    await expect(signerPage.getByText('Hop dong bao mat PIN')).toBeVisible({ timeout: 15_000 });
  } finally {
    await signerContext.close();
  }
});
