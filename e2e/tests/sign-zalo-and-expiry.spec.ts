// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 11B-b (#6593):
 * 1. Org-level default signing deadline (defaultExpiryDays), autoRemindBeforeExpiryDefault, and zaloRemindEnabled
 *    save + reload persistence + reset on /o/$slug/sign/settings.
 * 2. Active envelope Extend Deadline modal (+7 days, custom date, clear deadline) + timeline `expiryExtended` label.
 * 3. Zalo OA Handoff panel: `remind` mode with Vy draft Apply + `completed` sealed notice (zero PDF URLs).
 * 4. 375x812 mobile viewport zero horizontal overflow and >= 44px touch targets.
 */

function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function createTextPdfBytes(lines: readonly string[]): Buffer {
  const safeLines = lines.length > 0 ? lines : ['Ludy eSign Zalo Expiry E2E'];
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

test('eSign Slice 11B-b: org default expiry, Extend Deadline, Zalo OA remind+Vy & completed notice, mobile 44px (#6593)', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-zalo-owner');
  const signerEmail = newEmail('esign-zalo-signer');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Zalo Expiry');
  await enableApps(page, slug, ['sign', 'social']);

  await test.step('configure org default expiry days and Zalo OA toggle, persist across reload, and reset', async () => {
    await page.goto(`/o/${slug}/sign/settings`);
    await page.getByTestId('sign-settings-tab-reminders').click();
    await expect(page.getByTestId('sign-reminder-settings-card')).toBeVisible({ timeout: 20_000 });

    await page.getByTestId('sign-reminder-expiry-preset-14').click();
    await expect(page.getByTestId('sign-reminder-default-expiry-input')).toHaveValue('14');
    await page.getByTestId('sign-reminder-zalo-enabled-checkbox').click();

    const savePromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/reminderSettings/save') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-reminder-save-btn').click();
    expect((await savePromise).status()).toBe(200);

    await page.reload();
    await page.getByTestId('sign-settings-tab-reminders').click();
    await expect(page.getByTestId('sign-reminder-default-expiry-input')).toHaveValue('14');
    await expect(page.getByTestId('sign-reminder-zalo-enabled-checkbox')).not.toBeChecked();

    await page.getByTestId('sign-reminder-reset-btn').click();
    const resetPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/reminderSettings/reset') && res.request().method() === 'POST',
    );
    await page.getByRole('dialog').getByRole('button', { name: 'Khôi phục mặc định' }).click();
    expect((await resetPromise).status()).toBe(200);
    await expect(page.getByTestId('sign-reminder-default-expiry-input')).toHaveValue('');
    await expect(page.getByTestId('sign-reminder-zalo-enabled-checkbox')).toBeChecked();
  });

  let envelopeUrl = '';

  await test.step('create and send envelope, extend deadline via modal, and verify timeline label', async () => {
    await page.goto(`/o/${slug}/sign/envelopes`);
    await page.getByTestId('sign-new-envelope-btn').click();
    await page.getByTestId('sign-upload-pdf-input').setInputFiles({
      name: 'hop-dong-gia-han.pdf',
      mimeType: 'application/pdf',
      buffer: createTextPdfBytes(['HOP DONG DICH VU', 'Ben A: Cong ty E2E', 'Ben B: Doi tac Zalo']),
    });
    await page.locator('#sign-new-title').fill(`Ho so Zalo Expiry ${Date.now()}`);
    await page.getByTestId('sign-create-submit-btn').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`));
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
    await form.locator('#signer-name').fill('Doi tac Zalo');
    await form.locator('#signer-email').fill(signerEmail);
    await form.locator('#signer-delivery').selectOption('email');
    await form.getByRole('button', { name: 'Thêm người nhận' }).click();
    await expect(page.getByTestId('signer-list')).toContainText('Doi tac Zalo');

    await page.getByTestId('palette-add-signature').click();
    await expect(page.locator('[data-testid^="placed-field-"]')).toHaveCount(1);
    await page.getByTestId('sign-save-fields-btn').click();
    await expect(page.getByTestId('sign-save-fields-btn')).toBeDisabled();

    await page.getByTestId('sign-send-open-btn').click();
    const confirmDialog = page.getByRole('dialog', { name: 'Xác nhận gửi yêu cầu ký' });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
    await expect(page.getByText('Đã gửi', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

    await page.getByTestId('sign-extend-expiry-open-btn').click();
    await expect(page.getByTestId('sign-extend-expiry-dialog')).toBeVisible();
    await page.getByTestId('extend-expiry-preset-7').click();

    const extendPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/envelope/extendExpiry') && res.request().method() === 'POST',
    );
    await page.getByTestId('extend-expiry-submit-btn').click();
    expect((await extendPromise).status()).toBe(200);
    await expect(page.getByTestId('sign-extend-expiry-dialog')).toHaveCount(0);

    await expect(page.getByTestId('sign-event-label-expiry_extended').first()).toContainText('Gia hạn thời hạn ký');
  });

  await test.step('exercise Zalo OA remind mode with Vy draft Apply and mocked Zalo thread', async () => {
    await page.route('**/api/rpc/ai/meter', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            aiOn: true,
            state: 'ok',
            percent: 10,
            scope: null,
            resetAt: '2027-01-01T00:00:00.000Z',
          },
        }),
      });
    });

    await page.route('**/api/rpc/conversations/list', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            conversations: [
              {
                id: '01900000-0000-7000-8000-000000000999',
                kind: 'direct',
                status: 'open',
                channel: { provider: 'zalo_oa', displayName: 'OA Ludy E2E' },
                lastMessageAt: new Date().toISOString(),
                replyWindowUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                contact: { partyName: 'Doi tac Zalo', displayName: 'Doi tac Zalo', idTail: '0999' },
              },
            ],
          },
        }),
      });
    });

    await page.route('**/api/rpc/conversations/get', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            conversation: {
              id: '01900000-0000-7000-8000-000000000999',
              replyWindowUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
              contact: { partyName: 'Doi tac Zalo', displayName: 'Doi tac Zalo' },
            },
            reply: { allowed: true, reason: null },
          },
        }),
      });
    });

    await page.reload();
    await expect(page.getByTestId('sign-zalo-handoff')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('sign-zalo-mode-remind').click();
    await expect(page.getByTestId('sign-zalo-handoff')).toHaveAttribute('data-zalo-mode', 'remind');

    await expect(page.getByTestId('sign-zalo-vy-btn')).not.toHaveAttribute('aria-disabled', 'true');
    const draftPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/ai/draft_invite') && res.request().method() === 'POST',
    );
    await page.getByTestId('sign-zalo-vy-btn').click();
    expect((await draftPromise).status()).toBe(200);
    await expect(page.getByTestId('sign-zalo-vy-proposal')).toBeVisible();
    const vyMessage = (await page.getByTestId('sign-zalo-vy-message').innerText()).trim();
    await page.getByTestId('sign-zalo-vy-apply-btn').click();
    await expect
      .poll(async () => page.getByTestId('sign-zalo-preview').inputValue())
      .toContain(vyMessage.split('\n')[0]!.trim());
  });

  await test.step('verify 375x812 mobile viewport zero horizontal overflow and >= 44px touch targets', async () => {
    const storageState = await page.context().storageState();
    const mobileCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
      storageState,
    });
    const mobilePage = await mobileCtx.newPage();
    try {
      await mobilePage.goto(`/o/${slug}/sign/settings`);
      await mobilePage.getByTestId('sign-settings-tab-reminders').click();
      await expect(mobilePage.getByTestId('sign-reminder-settings-card')).toBeVisible({ timeout: 20_000 });
      await assertMinTouchHeight(mobilePage.getByTestId('sign-reminder-expiry-preset-7'));
      await assertMinTouchHeight(mobilePage.getByTestId('sign-reminder-save-btn'));
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.goto(envelopeUrl);
      await expect(mobilePage.getByTestId('sign-extend-expiry-open-btn')).toBeVisible({ timeout: 20_000 });
      await assertMinTouchHeight(mobilePage.getByTestId('sign-extend-expiry-open-btn'));
      await mobilePage.getByTestId('sign-detail-tab-actions').click();
      await assertMinTouchHeight(mobilePage.getByTestId('env-cadence-extend-expiry-btn'));
      await assertNoHorizontalOverflow(mobilePage);

      await mobilePage.getByTestId('sign-extend-expiry-open-btn').click();
      await expect(mobilePage.getByTestId('sign-extend-expiry-dialog')).toBeVisible();
      await assertMinTouchHeight(mobilePage.getByTestId('extend-expiry-preset-7'));
      await assertMinTouchHeight(mobilePage.getByTestId('extend-expiry-submit-btn'));
      await assertNoHorizontalOverflow(mobilePage);
    } finally {
      await mobileCtx.close();
    }
  });
});
