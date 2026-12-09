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
  await signInNewUser(page, newEmail('sign-s28'));
  const slug = await createOrg(page, 'Ludy Sign Passcode E2E');
  await enableSignApp(page, slug);

  // Create a new envelope with a minimal PDF
  await page.goto(`/o/${slug}/sign`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await page.getByTestId('sign-create-title-input').fill('Hop dong bao mat PIN');
  await page.getByTestId('sign-create-file-input').setInputFiles({
    name: 'passcode-contract.pdf',
    mimeType: 'application/pdf',
    buffer: createMinimalPdfBytes(),
  });
  await page.getByTestId('sign-create-submit-btn').click();

  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/`), { timeout: 20_000 });

  // Add signer with passcode + hint
  await page.locator('#signer-name').fill('Nguyen Van A');
  await page.getByTestId('signer-passcode-toggle').click();
  await page.getByTestId('signer-passcode-input').fill('2580');
  await page.getByTestId('signer-passcode-hint-input').fill('4 so cuoi SDT');
  await page.getByRole('button', { name: /Thêm người nhận|Add recipient/i }).click();

  await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van A', { timeout: 15_000 });
  await expect(page.getByTestId('signer-list')).toContainText(/Có mã PIN|PIN protected/i);

  // Send envelope and capture signing URL from link creation / send modal
  await page.getByTestId('sign-send-envelope-btn').click();
  const confirmSend = page.getByTestId('sign-send-confirm-btn');
  if (await confirmSend.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await confirmSend.click();
  }

  const linkInput = page.locator('input[value*="/-/sign#"]').first();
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
