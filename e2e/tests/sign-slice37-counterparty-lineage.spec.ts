// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Slice 37 (DOS/Ludy #7882):
// Counterparty contract lineage tab in Contract Vault: partner grouping, master -> addendum chain,
// latest effective terms badge, search, quick actions, and 375px mobile zero-overflow check.
import { expect, test, type Browser, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 37 E2E'];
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

async function waitForPdfViewerReady(page: Page): Promise<void> {
  const surface = page.getByTestId('pdf-page-surface');
  await expect(surface).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid="pdf-page-surface"] > .z-20')).toHaveCount(0, { timeout: 30_000 });
  const canvas = page.getByTestId('pdf-canvas-viewer').locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(
      () => canvas.evaluate((el) => (el as HTMLCanvasElement).width > 0 && (el as HTMLCanvasElement).height > 0),
      { timeout: 30_000 },
    )
    .toBe(true);
}

async function sendMintSignAndSeal(page: Page, browser: Browser, signerName: string): Promise<void> {
  await page.getByTestId('sign-send-open-btn').click();
  const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
  await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

  const linkCard = page.getByTestId('minted-zalo-links-card');
  const urlInput = linkCard.locator('[data-slot="copy-field"] input').first();
  const mintRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/signer/create_link') && res.request().method() === 'POST',
  );
  await page.locator('[data-testid^="signer-row-"]').first().getByRole('button', { name: 'Chép link Zalo' }).click();
  expect((await mintRespPromise).status()).toBe(200);
  await expect(linkCard).toBeVisible({ timeout: 15_000 });
  const signingUrl = await urlInput.inputValue();

  const signerCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const signerPage = await signerCtx.newPage();
  try {
    await signerPage.goto(signingUrl);
    await expect(signerPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
    await waitForPdfViewerReady(signerPage);
    await signerPage.locator('[data-testid^="ceremony-sign-btn-"]', { hasText: 'Bấm để ký' }).first().click();
    await signerPage
      .getByRole('tab', { name: 'Gõ tên' })
      .or(signerPage.getByRole('button', { name: 'Gõ tên' }))
      .click();
    await signerPage.locator('#typed-signature-input').fill(signerName);
    await signerPage.getByTestId('signature-pad-apply').click();
    await signerPage.getByTestId('ceremony-consent-checkbox').check();
    await signerPage.getByTestId('ceremony-submit-btn').click();
    await expect(signerPage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
  } finally {
    await signerCtx.close();
  }

  await page.reload();
  await expect(page.getByText('Hoàn tất', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
}

test('Counterparties tab displays partner group, master -> addendum chain, and latest effective terms (#7882)', async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  await signInNewUser(page, { name: 'Owner S37', email: newEmail('sign-s37') });
  const slug = await createOrg(page, 'Cong ty Counterparty S37');

  const partnerName = 'Cong ty Minh Anh S37';
  const partnerEmail = `minhanh-s37-${Date.now()}@example.com`;
  const masterTitle = 'Hop dong dich vu Minh Anh S37';

  // 1. Create, sign, and seal master contract
  await page.goto(`/o/${slug}/sign/envelopes`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();
  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: 'master-s37.pdf',
    mimeType: 'application/pdf',
    buffer: createTextPdfBytes(['HOP DONG DICH VU S37', `Doi tac: ${partnerName}`, 'Gia tri: 120000000 VND']),
  });
  await page.locator('#sign-new-title').fill(masterTitle);
  await page.getByTestId('sign-create-submit-btn').click();

  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
  const masterId = new URL(page.url()).pathname.split('/').pop() ?? '';
  expect(masterId).toBeTruthy();

  await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
  await waitForPdfViewerReady(page);

  const form = page.getByTestId('add-signer-form');
  await form.locator('#signer-name').fill(partnerName);
  await form.locator('#signer-email').fill(partnerEmail);
  await form.locator('#signer-delivery').selectOption('link');
  await form.getByRole('button', { name: 'Thêm người nhận' }).click();
  await expect(page.getByTestId('signer-list')).toContainText(partnerName);

  await page.getByTestId('palette-add-signature').click();
  await page.getByTestId('sign-save-fields-btn').click();
  await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

  await sendMintSignAndSeal(page, browser, partnerName);

  // 2. Open Counterparties tab in Contract Vault
  await page.goto(`/o/${slug}/sign/envelopes`);
  await page.getByTestId('sign-tab-counterparties').click();

  const panel = page.getByTestId('sign-counterparty-lineage-panel');
  await expect(panel).toBeVisible({ timeout: 20_000 });

  // Search partner by email
  await page.getByTestId('sign-counterparties-search').fill(partnerEmail);
  const groupCard = page.getByTestId(`counterparty-group-email:${partnerEmail}`);
  await expect(groupCard).toBeVisible({ timeout: 20_000 });
  await expect(groupCard).toContainText(partnerName);
  await expect(groupCard.getByTestId('counterparty-latest-terms')).toBeVisible();
  await expect(groupCard.getByTestId(`counterparty-node-${masterId}`)).toHaveAttribute('data-depth', '0');

  // 3. Create an Addendum follow-up from the Counterparties tab quick action
  await groupCard.getByTestId(`counterparty-addendum-${masterId}`).click();
  const followupDialog = page.getByRole('dialog');
  await expect(followupDialog).toBeVisible({ timeout: 15_000 });
  await expect(followupDialog.getByTestId('followup-relationship-select')).toHaveValue('addendum');
  const createAddendumResp = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/envelope/create_followup') && res.request().method() === 'POST',
  );
  await followupDialog.getByTestId('sign-followup-submit-btn').click();
  const addendumRes = await createAddendumResp;
  expect(addendumRes.status()).toBe(200);

  await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
  const addendumId = new URL(page.url()).pathname.split('/').pop() ?? '';
  expect(addendumId).toBeTruthy();
  expect(addendumId).not.toBe(masterId);

  // 4. Return to Counterparties tab and verify full chain (master -> addendum) + Compare Versions button
  await page.goto(`/o/${slug}/sign/envelopes?tab=counterparties`);
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('sign-counterparties-search').fill(partnerEmail);

  const chain = page.getByTestId(`counterparty-chain-${masterId}`);
  await expect(chain).toBeVisible({ timeout: 20_000 });
  await expect(chain.getByTestId(`counterparty-node-${masterId}`)).toHaveAttribute('data-depth', '0');
  await expect(chain.getByTestId(`counterparty-node-${addendumId}`)).toHaveAttribute('data-depth', '1');
  await expect(chain.getByTestId('counterparty-compare-versions')).toBeVisible();

  // 5. Verify zero horizontal overflow on 375x812 mobile viewport
  await page.setViewportSize({ width: 375, height: 812 });
  await assertNoHorizontalOverflow(page);
});
