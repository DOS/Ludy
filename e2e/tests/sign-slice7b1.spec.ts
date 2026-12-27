// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Browser, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openApp } from '../lib/app-nav.ts';

/**
 * Playwright E2E coverage for eSign Slice 7b-1 (DOS/Ludy #5676):
 * 1-click contract renewal & addendum follow-up chain, EnvelopeLineageCard,
 * auto-cleared renewal alerts on sealing a renewal, non-superseding addenda
 * keeping renewal alerts active, AI-off parity, and 375x812 mobile 44px checks.
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Slice 7b-1 E2E'];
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

function vnDatePlusDaysIso(days: number): string {
  const todayVn = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const parts = todayVn.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]! + days));
  return dt.toISOString().slice(0, 10);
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
  await expect
    .poll(() => surface.evaluate((el) => Boolean((el as HTMLElement).style.width)), { timeout: 30_000 })
    .toBe(true);
  const canvas = page.getByTestId('pdf-canvas-viewer').locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(
      () => canvas.evaluate((el) => (el as HTMLCanvasElement).width > 0 && (el as HTMLCanvasElement).height > 0),
      { timeout: 30_000 },
    )
    .toBe(true);
}

async function completeTypedSignature(page: Page, signerName: string): Promise<void> {
  await page.locator('[data-testid^="ceremony-sign-btn-"]', { hasText: 'Bấm để ký' }).first().click();
  await page
    .getByRole('tab', { name: 'Gõ tên' })
    .or(page.getByRole('button', { name: 'Gõ tên' }))
    .click();
  await page.locator('#typed-signature-input').fill(signerName);
  await page.getByTestId('signature-pad-apply').click();
}

async function sendMintSignAndSeal(
  page: Page,
  browser: Browser,
  slug: string,
  signerName: string,
): Promise<void> {
  await page.getByTestId('sign-send-open-btn').click();
  const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
  await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

  const linkCard = page.getByTestId('minted-zalo-links-card');
  const urlInput = linkCard.locator('[data-slot="copy-field"] input').first();
  const prevUrl = (await urlInput.count()) > 0 ? await urlInput.inputValue() : '';
  const mintRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/signer/create_link') && res.request().method() === 'POST',
  );
  await page.locator('[data-testid^="signer-row-"]').first().getByRole('button', { name: 'Chép link Zalo' }).click();
  expect((await mintRespPromise).status()).toBe(200);
  await expect(linkCard).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => urlInput.inputValue(), { timeout: 15_000 }).not.toBe(prevUrl);

  const signingUrl = await urlInput.inputValue();
  expect(signingUrl).toContain('/-/sign#');
  expect(signingUrl).not.toContain(`/${slug}`);

  const signerCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const signerPage = await signerCtx.newPage();
  try {
    await signerPage.goto(signingUrl);
    await expect(signerPage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => new URL(signerPage.url()).hash).toBe('');
    await waitForPdfViewerReady(signerPage);
    await assertNoHorizontalOverflow(signerPage);

    await completeTypedSignature(signerPage, signerName);

    const consentCheckbox = signerPage.getByTestId('ceremony-consent-checkbox');
    await expect(consentCheckbox).toBeEnabled();
    await consentCheckbox.check();
    const submitBtn = signerPage.getByTestId('ceremony-submit-btn');
    await expect(submitBtn).toBeEnabled({ timeout: 30_000 });
    await submitBtn.click();

    await expect(signerPage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 30_000 });
  } finally {
    await signerCtx.close();
  }

  await page.reload();
  await expect(page.getByText('Hoàn tất', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('Đã niêm phong SHA-256', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
}

async function createParentAndConfirmExpiringObligation(input: {
  page: Page;
  browser: Browser;
  slug: string;
  title: string;
  counterparty: string;
  signerName: string;
  signerEmail: string;
  effectiveDate: string;
  expiryDate: string;
  contractValue: string;
}): Promise<string> {
  const { page, browser, slug, title, counterparty, signerName, signerEmail, effectiveDate, expiryDate, contractValue } =
    input;

  await page.goto(`/${slug}/sign/envelopes`);
  await page.getByTestId('sign-new-envelope-btn').click();
  await expect(page.getByTestId('sign-create-dialog')).toBeVisible();

  await page.getByTestId('sign-upload-pdf-input').setInputFiles({
    name: `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.pdf`,
    mimeType: 'application/pdf',
    buffer: createTextPdfBytes([
      'HOP DONG DICH VU SME',
      `Tieu de: ${title}`,
      `Doi tac: ${counterparty}`,
      `Gia tri: ${contractValue} VND`,
      `Hieu luc: ${effectiveDate} - Het han: ${expiryDate}`,
    ]),
  });
  await page.locator('#sign-new-title').fill(title);
  await page.getByTestId('sign-create-submit-btn').click();

  await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
  const envelopeId = new URL(page.url()).pathname.split('/').pop() ?? '';
  expect(envelopeId).toBeTruthy();

  await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
  await waitForPdfViewerReady(page);

  const form = page.getByTestId('add-signer-form');
  await form.locator('#signer-name').fill(signerName);
  await form.locator('#signer-email').fill(signerEmail);
  await form.locator('#signer-delivery').selectOption('link');
  await form.getByRole('button', { name: 'Thêm người nhận' }).click();
  await expect(page.getByTestId('signer-list')).toContainText(signerName);

  await page.getByTestId('palette-add-signature').click();
  await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);

  await page.getByTestId('sign-save-fields-btn').click();
  await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

  await sendMintSignAndSeal(page, browser, slug, signerName);

  await page.getByTestId('sign-detail-tab-obligations').click();
  const oblCard = page.getByTestId('sign-obligations-card');
  await expect(oblCard).toBeVisible();
  await oblCard.locator('#sign-obl-counterparty').fill(counterparty);
  await oblCard.locator('#sign-obl-effective-date').fill(effectiveDate);
  await oblCard.locator('#sign-obl-expiry-date').fill(expiryDate);
  await oblCard.locator('#sign-obl-notice-days').fill('30');
  await oblCard.locator('#sign-obl-contract-value').fill(contractValue);

  const upsertRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/sign/obligation/upsert') && res.request().method() === 'POST',
  );
  await oblCard.getByTestId('sign-obl-save-btn').click();
  expect((await upsertRespPromise).status()).toBe(200);
  await expect(oblCard.getByTestId('sign-obligation-status-badge')).toHaveText('Đã xác nhận');

  return envelopeId;
}

test('Slice 7b-1: 1-click renewal auto-clears renewal alert, addendum keeps alert active, lineage chain, and mobile 44px dialog', async ({
  page,
  browser,
}) => {
  test.setTimeout(360_000);

  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-s7b1-owner');
  const signer1Email = newEmail('esign-s7b1-r1');
  const signer2Email = newEmail('esign-s7b1-r2');
  const signerName = 'Nguyen Van An';

  const effectiveDate = vnDatePlusDaysIso(-30);
  const expiringDate = vnDatePlusDaysIso(15);
  const renewedExpiryDate = vnDatePlusDaysIso(380);

  const parent1Title = 'Hợp đồng dịch vụ 2026';
  const parent2Title = 'Hợp đồng bảo trì 2026';

  let slug = '';
  let parent1Id = '';
  let renewal1Id = '';
  let parent2Id = '';
  let addendum2Id = '';

  await test.step('sign in, create org, and open eSign via lean nav', async () => {
    await signInNewUser(page, ownerEmail);
    slug = await createOrg(page, 'E2E eSign S7b1');

    const nav = page.getByRole('navigation', { name: 'Menu chính' });
    await openApp(page, 'eSign');
    await nav.getByRole('link', { name: 'Hồ sơ ký', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes$`));

    // Verify the 3 daily eSign screens + bottom-pinned eSign settings link in the left sidebar (#7216, #13301).
    await expect(nav.getByRole('link', { name: 'Hồ sơ ký', exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Mẫu tài liệu', exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Xác minh tệp', exact: true })).toBeVisible();
    const settingsLink = nav.getByTestId('sidebar-app-settings-link');
    await expect(settingsLink).toBeVisible();
    await expect(settingsLink).toHaveAttribute('href', `/${slug}/sign/settings`);
  });

  await test.step('create and seal parent contract 1, confirm expiring obligation, and verify renewals tab', async () => {
    parent1Id = await createParentAndConfirmExpiringObligation({
      page,
      browser,
      slug,
      title: parent1Title,
      counterparty: 'Công ty TNHH Minh Anh',
      signerName,
      signerEmail: signer1Email,
      effectiveDate,
      expiryDate: expiringDate,
      contractValue: '24000000',
    });

    await page.goto(`/${slug}/sign/envelopes`);
    await page.getByTestId('sign-tab-renewals').click();
    const renewalsList = page.getByTestId('sign-renewals-list');
    await expect(renewalsList).toBeVisible({ timeout: 20_000 });
    const parent1Row = renewalsList.locator(`[data-peek-row="${parent1Id}"]`);
    await expect(parent1Row).toBeVisible();
    await expect(parent1Row).toContainText(parent1Title);
    await expect(parent1Row).toContainText('Đang trong hạn báo trước');
  });

  await test.step('create 1-click renewal via FollowupEnvelopeDialog (AI off), verify prefill, and open child draft', async () => {
    const parent1Row = page.getByTestId('sign-renewals-list').locator(`[data-peek-row="${parent1Id}"]`);
    await parent1Row.getByTestId('sign-renewal-followup-btn').click();

    const dialog = page.getByTestId('sign-followup-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('followup-relationship-select')).toHaveValue('renewal');
    await expect(dialog.getByTestId('followup-title-input')).toHaveValue(`Gia hạn hợp đồng - ${parent1Title}`);
    const expectedSmartEffective = vnDatePlusDaysIso(16);
    await expect(dialog.getByTestId('followup-effective-date-input')).toHaveValue(expectedSmartEffective);
    const [effY, effM, effD] = expectedSmartEffective.split('-').map(Number);
    const expectedSmartExpiry = new Date(Date.UTC(effY! + 1, effM! - 1, effD!)).toISOString().slice(0, 10);
    await expect(dialog.getByTestId('followup-new-expiry-input')).toHaveValue(expectedSmartExpiry);
    await expect(dialog.getByTestId('followup-copy-signers-checkbox')).toHaveAttribute('aria-checked', 'true');

    // AI off (#6170): the Vy draft button says so before the click (disabled with its reason), so there is no
    // after-click notice; the renewal is written by hand below, the human path.
    const vyDraft = dialog.getByTestId('followup-vy-draft-btn');
    await expect(vyDraft).toHaveAttribute('aria-disabled', 'true');
    await expect(vyDraft).toHaveAttribute('data-ai-blocked', 'off');
    await expect(dialog.getByTestId('followup-vy-notice')).toHaveCount(0);

    await dialog.getByTestId('followup-new-expiry-input').fill(renewedExpiryDate);
    await dialog
      .locator('#followup-clause-body-0')
      .fill(`Hai ben thong nhat gia han ${parent1Title} them 12 thang den het ngay ${renewedExpiryDate}.`);

    const createFollowupResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/create_followup') && res.request().method() === 'POST',
    );
    await dialog.getByTestId('sign-followup-submit-btn').click();
    const followupRes = await createFollowupResp;
    expect(followupRes.status()).toBe(200);
    const createdRenewal = (await followupRes.json()) as { json: { envelopeId: string } };
    renewal1Id = createdRenewal.json.envelopeId;
    expect(renewal1Id).toBeTruthy();
    expect(renewal1Id).not.toBe(parent1Id);

    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/${renewal1Id}$`), { timeout: 30_000 });
  });

  await test.step('verify EnvelopeLineageCard on child renewal, apply tags, send, sign, and seal', async () => {
    await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await waitForPdfViewerReady(page);

    await page.getByTestId('sign-detail-tab-obligations').click();
    const lineageCard = page.getByTestId('sign-lineage-card');
    await expect(lineageCard).toBeVisible();
    const ancestors = lineageCard.getByTestId('sign-lineage-ancestors');
    await expect(ancestors).toBeVisible();
    await expect(ancestors).toContainText('Hợp đồng gốc');
    await expect(ancestors.getByTestId(`sign-lineage-link-${parent1Id}`)).toContainText(parent1Title);

    await page.getByTestId('sign-detail-tab-documents').click();
    await expect(page.getByTestId('signer-list')).toContainText(signerName);

    await expect(page.getByTestId('sign-detected-tags-banner')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('sign-apply-detected-tags-btn').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(2);

    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    await sendMintSignAndSeal(page, browser, slug, signerName);
  });

  await test.step('return to parent contract 1, verify superseded banner + link, and verify removal from renewals tab', async () => {
    await page.getByTestId('sign-detail-tab-obligations').click();
    await page.getByTestId('sign-lineage-card').getByTestId(`sign-lineage-link-${parent1Id}`).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/${parent1Id}$`), { timeout: 20_000 });

    await page.getByTestId('sign-detail-tab-obligations').click();
    const oblCard = page.getByTestId('sign-obligations-card');
    const supersededBanner = oblCard.getByTestId('sign-obligation-superseded-banner');
    await expect(supersededBanner).toBeVisible({ timeout: 20_000 });
    await expect(supersededBanner).toContainText(`Gia hạn hợp đồng - ${parent1Title}`);
    const supersededLink = supersededBanner.getByTestId('sign-obligation-superseded-link');
    await expect(supersededLink).toBeVisible();
    await expect(supersededLink).toHaveAttribute('href', `/${slug}/sign/envelopes/${renewal1Id}`);

    const descendants = page.getByTestId('sign-lineage-card').getByTestId('sign-lineage-descendants');
    await expect(descendants).toBeVisible();
    await expect(descendants).toContainText('Gia hạn hợp đồng');
    await expect(descendants.getByTestId(`sign-lineage-link-${renewal1Id}`)).toContainText(
      `Gia hạn hợp đồng - ${parent1Title}`,
    );

    await page.goto(`/${slug}/sign/envelopes`);
    await page.getByTestId('sign-tab-renewals').click();
    await expect(page.getByText('Chưa có hợp đồng gia hạn hoặc nghĩa vụ nào')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('sign-renewals-list')).toHaveCount(0);
  });

  await test.step('create and seal second contract + addendum follow-up and verify active renewal alert stays', async () => {
    parent2Id = await createParentAndConfirmExpiringObligation({
      page,
      browser,
      slug,
      title: parent2Title,
      counterparty: 'Công ty Cổ phần Sao Mai',
      signerName,
      signerEmail: signer2Email,
      effectiveDate,
      expiryDate: expiringDate,
      contractValue: '36000000',
    });

    await page.getByTestId('sign-detail-followup-btn').click();
    const dialog = page.getByTestId('sign-followup-dialog');
    await expect(dialog).toBeVisible();

    await dialog.getByTestId('followup-relationship-select').selectOption('addendum');
    await expect(dialog.getByTestId('followup-title-input')).toHaveValue(`Phụ lục sửa đổi - ${parent2Title}`);
    await dialog
      .locator('#followup-clause-body-0')
      .fill(`Bo sung pham vi ho tro ky thuat cho ${parent2Title}, giu nguyen ngay het han cu.`);

    const createAddendumResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/create_followup') && res.request().method() === 'POST',
    );
    await dialog.getByTestId('sign-followup-submit-btn').click();
    const addendumRes = await createAddendumResp;
    expect(addendumRes.status()).toBe(200);
    const createdAddendum = (await addendumRes.json()) as { json: { envelopeId: string } };
    addendum2Id = createdAddendum.json.envelopeId;
    expect(addendum2Id).toBeTruthy();
    expect(addendum2Id).not.toBe(parent2Id);

    await expect(page).not.toHaveURL(new RegExp(`/${slug}/sign/envelopes/${parent2Id}$`), { timeout: 30_000 });
    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/${addendum2Id}$`), { timeout: 30_000 });

    await expect(page.getByText('PDF đạt chuẩn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await waitForPdfViewerReady(page);
    await page.getByTestId('sign-detail-tab-obligations').click();
    await expect(page.getByTestId('sign-lineage-ancestors').getByTestId(`sign-lineage-link-${parent2Id}`)).toContainText(
      parent2Title,
    );

    await page.getByTestId('sign-detail-tab-documents').click();
    await expect(page.getByTestId('sign-detected-tags-banner')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('sign-apply-detected-tags-btn').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(2);
    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    await sendMintSignAndSeal(page, browser, slug, signerName);

    // Return to parent contract 2: non-superseding addendum must NOT supersede the renewal alert.
    await page.getByTestId('sign-detail-tab-obligations').click();
    await page.getByTestId('sign-lineage-card').getByTestId(`sign-lineage-link-${parent2Id}`).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/${parent2Id}$`), { timeout: 20_000 });

    await page.getByTestId('sign-detail-tab-obligations').click();
    await expect(page.getByTestId('sign-obligations-card').getByTestId('sign-obligation-superseded-banner')).toHaveCount(
      0,
    );
    const descendants = page.getByTestId('sign-lineage-card').getByTestId('sign-lineage-descendants');
    await expect(descendants).toContainText('Phụ lục sửa đổi');
    await expect(descendants.getByTestId(`sign-lineage-link-${addendum2Id}`)).toContainText(
      `Phụ lục sửa đổi - ${parent2Title}`,
    );

    await page.goto(`/${slug}/sign/envelopes`);
    await page.getByTestId('sign-tab-renewals').click();
    const renewalsList = page.getByTestId('sign-renewals-list');
    await expect(renewalsList).toBeVisible({ timeout: 20_000 });
    await expect(renewalsList.locator(`[data-peek-row="${parent2Id}"]`)).toBeVisible();
    await expect(renewalsList.locator(`[data-peek-row="${parent1Id}"]`)).toHaveCount(0);
  });

  await test.step('verify mobile 375x812 FollowupEnvelopeDialog >= 44px targets and zero horizontal overflow', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    await assertNoHorizontalOverflow(page);

    const parent2Row = page.getByTestId('sign-renewals-list').locator(`[data-peek-row="${parent2Id}"]`);
    const triggerBtn = parent2Row.getByTestId('sign-renewal-followup-btn');
    await expect(triggerBtn).toBeVisible();
    const triggerBox = await triggerBtn.boundingBox();
    expect(triggerBox).not.toBeNull();
    expect(triggerBox!.height).toBeGreaterThanOrEqual(44);

    await triggerBtn.click();
    const dialog = page.getByTestId('sign-followup-dialog');
    await expect(dialog).toBeVisible();
    await dialog.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await assertNoHorizontalOverflow(page);

    const dialogBox = await dialog.boundingBox();
    expect(dialogBox).not.toBeNull();
    expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(376);

    const touchControls = [
      dialog.getByTestId('followup-relationship-select'),
      dialog.getByTestId('followup-title-input'),
      dialog.getByTestId('followup-source-template-btn'),
      dialog.getByTestId('followup-source-upload-btn'),
      dialog.getByTestId('followup-effective-date-input'),
      dialog.getByTestId('followup-new-expiry-input'),
      dialog.getByTestId('followup-value-input'),
      dialog.locator('#followup-currency'),
      dialog.locator('#followup-vy-prompt'),
      dialog.getByTestId('followup-vy-draft-btn'),
      dialog.locator('#followup-clause-heading-0'),
      dialog.locator('#followup-clause-body-0'),
      dialog.locator('label[for="followup-copy-signers"]'),
      dialog.getByTestId('sign-followup-submit-btn'),
      dialog.getByRole('button', { name: 'Hủy', exact: true }),
      dialog.getByRole('button', { name: 'Đóng', exact: true }),
    ];

    for (const control of touchControls) {
      await control.scrollIntoViewIfNeeded();
      await expect(control).toBeVisible();
      await expect.poll(async () => (await control.boundingBox())?.height ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(44);
    }

    await dialog.getByRole('button', { name: 'Đóng', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
});
