// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E coverage for eSign Wave 5 Package Q / Slice 34 (#7855):
// 1. 375x812 mobile signing ceremony:
//    - Passcode PIN ergonomics: show/hide toggle (>= 44px), inputMode="numeric", autoComplete="one-time-code",
//      remaining attempts feedback on invalid PIN, zero horizontal overflow.
//    - 1-tap Quick Key-Terms Preview mobile sheet (ceremony-mobile-terms-btn -> ceremony-mobile-terms-sheet)
//      with deterministic fallback, zero horizontal overflow, while preserving ceremony-mobile-* dock.
// 2. Post-seal Verification QR receipt via Zalo OA on completed & sealed envelope detail:
//    - sign-zalo-verify-qr-card with SVG QR, certificateCode, Copy Verification Link, Download QR PNG,
//      Copy Zalo message, and /-/sign/verify#code= URL in the Zalo completion draft.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function createMinimalPdfBytes(): Buffer {
  const commands = 'BT /F1 12 Tf 50 760 Td (Ludy eSign Slice 34 Mobile & Zalo Receipt E2E) Tj ET';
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

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

async function assertMinTouchHeight(locator: Locator, minHeight = 44): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await expect(locator).toBeVisible();
  await expect
    .poll(async () => (await locator.boundingBox())?.height ?? 0, { timeout: 5_000 })
    .toBeGreaterThanOrEqual(minHeight);
}

async function enableApps(page: Page, slug: string, appIds: readonly string[]): Promise<void> {
  await page.goto(`/o/${slug}/settings/apps`);
  for (const appId of appIds) {
    const sw = page.getByTestId(`org-app-${appId}`).getByRole('switch');
    await expect(sw).toBeVisible({ timeout: 20_000 });
    if (!(await sw.isChecked())) {
      await sw.click();
    }
    await expect(sw).toBeChecked();
  }
}

test('eSign Slice 34: 375px PIN & key-terms mobile sheet + post-seal Verification QR receipt via Zalo OA (#7855)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  await page.goto('/');
  await signInNewUser(page, newEmail('sign-s34'));
  const slug = await createOrg(page, 'E2E eSign Slice 34');
  await enableApps(page, slug, ['sign', 'social']);

  let envelopeUrl = '';
  let signingUrl = '';

  await test.step('create and send passcode-protected envelope', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'slice34-mobile-receipt.pdf',
      mimeType: 'application/pdf',
      buffer: createMinimalPdfBytes(),
    });
    await page.locator('#sign-new-title').fill('Hop dong Slice 34 Mobile');
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 20_000 });
    envelopeUrl = page.url();

    await expect
      .poll(
        async () => {
          const ok = await page.getByText('PDF đạt chuẩn', { exact: true }).isVisible();
          if (!ok) await page.reload();
          return ok;
        },
        { message: 'PDF inspect status to pass', timeout: 60_000, intervals: [1500, 2500, 3500] },
      )
      .toBe(true);

    const form = page.getByTestId('add-signer-form');
    await form.locator('#signer-name').fill('Nguyen Van Mobile');
    await form.locator('#signer-delivery').selectOption('link');
    await form.getByTestId('signer-passcode-toggle').click();
    await form.getByTestId('signer-passcode-input').fill('2580');
    await form.getByTestId('signer-passcode-hint-input').fill('4 so cuoi SDT');
    await form.getByRole('button', { name: /Thêm người nhận|Add recipient/i }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Nguyen Van Mobile', { timeout: 15_000 });

    await page.getByTestId('palette-add-signature').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);
    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: /Xác nhận gửi yêu cầu ký|Confirm sending/i });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: /Gửi yêu cầu ký|Send/i }).click();
    await expect(page.getByText('Đã gửi', { exact: true })).toBeVisible({ timeout: 20_000 });

    const linkInput = page.getByTestId('minted-zalo-links-card').locator('[data-slot="copy-field"] input').first();
    await expect(linkInput).toBeVisible({ timeout: 20_000 });
    signingUrl = await linkInput.inputValue();
    expect(signingUrl).toContain('/-/sign#');
  });

  await test.step('375x812 mobile ceremony: PIN ergonomics, Quick Key-Terms Preview sheet, and signing completion', async () => {
    const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mobilePage = await mobileCtx.newPage();
    try {
      await mobilePage.goto(signingUrl);
      await expect(mobilePage.getByTestId('sign-ceremony-passcode')).toBeVisible({ timeout: 25_000 });
      await assertNoHorizontalOverflow(mobilePage);

      const pinInput = mobilePage.getByTestId('passcode-input');
      const toggleBtn = mobilePage.getByTestId('passcode-visibility-toggle');
      await expect(pinInput).toHaveAttribute('type', 'password');
      await expect(pinInput).toHaveAttribute('inputmode', 'numeric');
      await expect(pinInput).toHaveAttribute('autocomplete', 'one-time-code');
      await assertMinTouchHeight(toggleBtn);
      await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');

      // Toggle PIN visibility on and off
      await pinInput.fill('0000');
      await toggleBtn.click();
      await expect(pinInput).toHaveAttribute('type', 'text');
      await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');

      // Wrong PIN displays remaining attempts feedback
      await mobilePage.getByTestId('passcode-unlock-btn').click();
      await expect(mobilePage.getByTestId('passcode-error')).toBeVisible({ timeout: 15_000 });
      await expect(mobilePage.getByTestId('passcode-remaining-attempts')).toBeVisible();
      await assertNoHorizontalOverflow(mobilePage);

      // Unlock with correct PIN
      await pinInput.fill('2580');
      await mobilePage.getByTestId('passcode-unlock-btn').click();
      await expect(mobilePage.getByTestId('sign-ceremony-ready')).toBeVisible({ timeout: 25_000 });
      await assertNoHorizontalOverflow(mobilePage);

      // 1-tap Quick Key-Terms Preview mobile sheet
      const termsBtn = mobilePage.getByTestId('ceremony-mobile-terms-btn');
      await assertMinTouchHeight(termsBtn);
      await termsBtn.click();
      const termsSheet = mobilePage.getByTestId('ceremony-mobile-terms-sheet');
      await expect(termsSheet).toBeVisible();
      await expect(mobilePage.getByTestId('ceremony-mobile-terms-fallback')).toContainText('Hop dong Slice 34 Mobile');
      await assertNoHorizontalOverflow(mobilePage);
      await mobilePage.getByTestId('ceremony-mobile-terms-close-btn').click();
      await expect(termsSheet).toBeHidden();

      // Existing mobile dock preserved; verify >= 44px touch target on sign button before dock jumps & opens pad
      await expect(mobilePage.getByTestId('ceremony-mobile-dock')).toBeVisible();
      await expect(mobilePage.getByTestId('ceremony-mobile-progress')).toHaveAttribute('role', 'progressbar');
      await expect(mobilePage.getByTestId('ceremony-mobile-counter')).toContainText('0/1');
      const signBtn = mobilePage.locator('[data-testid^="ceremony-sign-btn-"]').first();
      await assertMinTouchHeight(signBtn);

      await mobilePage.getByTestId('ceremony-mobile-next-btn').click();
      await expect(mobilePage.getByTestId('signature-pad-dialog')).toBeVisible();
      await mobilePage.getByRole('tab', { name: /Gõ tên|Type/i }).click();
      await mobilePage.locator('#typed-signature-input').fill('Nguyen Van Mobile');
      await mobilePage.getByTestId('signature-pad-apply').click();

      const finishBtn = mobilePage.getByTestId('ceremony-mobile-finish-btn');
      await expect(finishBtn).toBeVisible();
      const consentCheckbox = mobilePage.getByTestId('ceremony-consent-checkbox');
      await consentCheckbox.scrollIntoViewIfNeeded();
      await consentCheckbox.click();
      await expect(mobilePage.getByTestId('ceremony-submit-btn')).toBeEnabled();
      await finishBtn.click();
      await expect(mobilePage.getByTestId('sign-ceremony-completed')).toBeVisible({ timeout: 25_000 });
    } finally {
      await mobileCtx.close();
    }
  });

  await test.step('verify Post-Seal Verification QR Receipt card in completed Zalo OA panel', async () => {
    const mockThreadId = '01900000-0000-7000-8000-000000007899';
    await page.route('**/api/rpc/conversations/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            conversations: [
              {
                id: mockThreadId,
                kind: 'direct',
                status: 'open',
                channel: { provider: 'zalo_oa', displayName: 'Zalo OA Slice 34' },
                lastMessageAt: new Date().toISOString(),
                replyWindowUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                contact: { partyName: 'Nguyen Van Mobile', displayName: 'Nguyen Van Mobile', idTail: '3401' },
              },
            ],
          },
        }),
      });
    });
    await page.route('**/api/rpc/conversations/get**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            conversation: {
              id: mockThreadId,
              replyWindowUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
              contact: { partyName: 'Nguyen Van Mobile', displayName: 'Nguyen Van Mobile' },
            },
            reply: { allowed: true, reason: null },
          },
        }),
      });
    });

    await page.goto(envelopeUrl);
    await expect
      .poll(
        async () => {
          const visible = await page.getByTestId('sign-zalo-verify-qr-card').isVisible();
          if (!visible) await page.reload();
          return visible;
        },
        { message: 'Envelope seal & Post-Seal Verification QR card', timeout: 90_000, intervals: [2000, 3000, 4000] },
      )
      .toBe(true);

    await expect(page.getByTestId('sign-zalo-handoff')).toHaveAttribute('data-zalo-mode', 'completed');
    await expect(page.getByTestId('sign-zalo-verify-qr-svg')).toBeVisible();
    const certCode = (await page.getByTestId('sign-zalo-verify-code').innerText()).trim();
    expect(certCode.length).toBeGreaterThan(4);
    await assertMinTouchHeight(page.getByTestId('sign-zalo-copy-verify-link-btn'));
    await assertMinTouchHeight(page.getByTestId('sign-zalo-download-qr-btn'));
    await assertMinTouchHeight(page.getByTestId('sign-zalo-copy-message-btn'));
    await expect(page.getByTestId('sign-zalo-preview')).toHaveValue(
      new RegExp(`/-/sign/verify#code=${certCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    );
  });
});
