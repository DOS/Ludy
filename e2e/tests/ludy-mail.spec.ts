// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 3b & 4c (#13558, #13579, Refs #13355) Playwright E2E:
// - Opens /$slug/mail, verifies 1-click AppRail pin
// - Connects a local Sandbox mailbox with seeded HTML + remote image + XML invoice attachment
// - Verifies synced thread renders inside <iframe sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer">
//   pointing at /api/mail/message-preview?ticket=..., with remote images blocked by default and explicit per-message opt-in
// - Verifies AI-off parity (zero Vy AI summary/draft triggers when AI is off)
// - Executes Pane 3 cross-app superpowers: Send Invoice Attachment to Finance (stamped badge + persisted Finance chip),
//   Create Teamwork Task (persisted Task chip), and Link CRM dialog
// - Verifies Hosted Domains tab in MailSettingsDialog mounts MailHostedDomainsCard for org owners
// - Edits the mailbox's sender name and signature in settings and sees the signature in the composer (#13645)
// - Checks Attachment Finder view
// - Composes & sends a reply with AI off through explicit human R2 confirmation dialog
// - Checks responsive layout (zero horizontal overflow) & axe WCAG AA in Light and Dark modes at 1440px and 375px
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((mode) => {
    document.documentElement.classList.toggle('dark', mode === 'dark');
    try {
      window.localStorage.setItem('ludy-theme', mode);
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }, theme);
}

async function assertNoOverflowAndAxeClean(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return doc.scrollWidth - doc.clientWidth;
  });
  expect(overflow, `${label}: horizontal overflow`).toBeLessThanOrEqual(1);

  const scan = await new AxeBuilder({ page })
    .withTags(WCAG_TAGS)
    .exclude('iframe[data-testid="mail-message-iframe"]')
    .analyze();
  const serious = scan.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  expect(serious, `${label}: axe violations`).toEqual([]);
}

test('Ludy Mail 3-pane flow: Sandbox connect, sandboxed HTML preview, remote-image opt-in, reply (AI off), AppRail pin, and 1440px/375px Light+Dark axe (#13558)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInNewUser(page, newEmail('ludy-mail'));
  const slug = await createOrg(page, 'Công ty Ludy Mail');

  // 1. Open /$slug/mail and verify zero-setup empty state + 1-click AppRail visibility toggle (pinned by default as standalone app #13691).
  await page.goto(`/${slug}/mail`);
  await expect(page.getByTestId('mail-empty-onboarding')).toBeVisible({ timeout: 20_000 });
  const emptyPinBtn = page.getByTestId('mail-empty-pin-rail-btn');
  await expect(emptyPinBtn).toBeVisible();
  await expect(emptyPinBtn).toHaveAttribute('aria-pressed', 'true');
  await emptyPinBtn.click();
  await expect(emptyPinBtn).toHaveAttribute('aria-pressed', 'false');
  await emptyPinBtn.click();
  await expect(emptyPinBtn).toHaveAttribute('aria-pressed', 'true');

  // 2. Connect a Sandbox mailbox via Settings/Connect dialog (seeded with HTML + remote image + XML invoice).
  await page.getByTestId('mail-empty-connect-btn').click();
  await expect(page.getByTestId('mail-settings-dialog')).toBeVisible();
  await page.getByTestId('mail-connect-sandbox-submit').click();
  await expect(page.getByTestId('mail-settings-dialog')).toBeHidden({ timeout: 15_000 });

  // 3. Wait for Sandbox worker sync to populate the seeded HTML thread in Pane 2.
  const workspace = page.getByTestId('mail-workspace');
  await expect(workspace).toBeVisible({ timeout: 20_000 });
  await expect(workspace).toHaveAttribute('data-ai-enabled', 'false');

  const seededThreadText = page.getByTestId('mail-thread-list-pane').getByText('Báo giá Q1 và hóa đơn điện tử mẫu');
  await expect(async () => {
    const syncBtn = page.getByTestId('mail-sync-now-btn');
    if (await syncBtn.isVisible() && await syncBtn.isEnabled()) {
      await syncBtn.click();
    }
    await expect(seededThreadText).toBeVisible({ timeout: 4_000 });
  }).toPass({ timeout: 45_000 });

  // Select the thread and verify sandboxed HTML preview iframe + remote-image default block + opt-in toggle.
  await seededThreadText.click();
  const iframe = page.getByTestId('mail-message-iframe');
  await expect(iframe).toBeVisible({ timeout: 20_000 });
  await expect(iframe).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  await expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
  const initialSrc = (await iframe.getAttribute('src')) ?? '';
  expect(initialSrc).toContain('/api/mail/message-preview?ticket=');

  // Remote images blocked by default; clicking opt-in switches to allowed note and refreshes ticket.
  await expect(page.getByTestId('mail-remote-images-banner')).toBeVisible();
  await page.getByTestId('mail-show-remote-images-btn').click();
  await expect(page.getByTestId('mail-remote-images-allowed-note')).toBeVisible();
  await expect(async () => {
    const nextSrc = (await iframe.getAttribute('src')) ?? '';
    expect(nextSrc).toContain('/api/mail/message-preview?ticket=');
    expect(nextSrc).not.toBe(initialSrc);
  }).toPass({ timeout: 10_000 });

  // 3b. Verify AI-off parity in Pane 3 (zero Vy AI summary/draft triggers rendered when AI is off).
  await expect(page.getByTestId('mail-ai-summarize-btn')).toHaveCount(0);
  await expect(page.getByTestId('mail-reader-ai-draft-btn')).toHaveCount(0);
  await expect(page.getByTestId('mail-ai-summary-card')).toHaveCount(0);

  // 3c. Execute Cross-App Superpowers in Pane 3:
  // (a) 1-click Send Invoice Attachment to Finance on hoa-don-mau.xml -> stamps badge + persisted Finance link chip.
  const sendFinanceBtn = page
    .getByTestId('mail-attachments-strip')
    .locator('button[data-testid^="mail-attachment-finance-"]')
    .first();
  await expect(sendFinanceBtn).toBeVisible({ timeout: 10_000 });
  await sendFinanceBtn.click();
  await expect(
    page.getByTestId('mail-attachments-strip').locator('[data-testid^="mail-attachment-finance-sent-"]').first(),
  ).toBeVisible({ timeout: 15_000 });
  await expect(sendFinanceBtn).toHaveCount(0);
  await expect(
    page.getByTestId('mail-thread-links-strip').locator('[data-testid^="mail-thread-link-finance_document-"]').first(),
  ).toBeVisible({ timeout: 15_000 });

  // (b) Create Teamwork Task from thread -> persists Task link chip on thread.
  await page.getByTestId('mail-action-create-task-btn').click();
  await expect(page.getByTestId('mail-create-task-dialog')).toBeVisible();
  await page.getByTestId('mail-create-task-title-input').fill('Đối chiếu hóa đơn Q1 từ email');
  await expect(page.getByTestId('mail-create-task-assignee-select')).toBeVisible();
  await page.getByTestId('mail-create-task-due-input').fill('15/01/2030');
  await page.getByTestId('mail-create-task-submit-btn').click();
  await expect(page.getByTestId('mail-create-task-dialog')).toBeHidden({ timeout: 15_000 });
  const taskChip = page
    .getByTestId('mail-thread-links-strip')
    .locator('[data-testid^="mail-thread-link-task-"]')
    .first();
  await expect(taskChip).toBeVisible({ timeout: 15_000 });
  // The chip opens the task, and the due date chosen in Mail is on it (#13952).
  const taskPage = await page.context().newPage();
  await taskPage.goto((await taskChip.getAttribute('href')) ?? '');
  await expect(taskPage.getByTestId('task-detail-due-input')).toHaveValue('15/01/2030', { timeout: 15_000 });
  await taskPage.close();

  // (c) Open Link CRM dialog and confirm deterministic match lookup renders cleanly.
  await page.getByTestId('mail-action-link-crm-btn').click();
  await expect(page.getByTestId('mail-link-crm-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('mail-link-crm-dialog')).toBeHidden({ timeout: 10_000 });

  // 3d. Verify Hosted Domains tab in MailSettingsDialog mounts MailHostedDomainsCard for org owners.
  await page.getByTestId('mail-settings-btn').click();
  await expect(page.getByTestId('mail-settings-dialog')).toBeVisible();
  await page.getByTestId('mail-settings-tab-domains').click();
  await expect(page.getByTestId('mail-hosted-domains-root')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('mail-hosted-register-form')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('mail-settings-dialog')).toBeHidden({ timeout: 10_000 });

  // 3e. Edit the connected mailbox's sender name and signature; the composer uses the new signature without a reload (#13645).
  await page.getByTestId('mail-settings-btn').click();
  await page.getByTestId('mail-settings-tab-mailboxes').click();
  const prefsEditBtn = page.locator('[data-testid^="mail-prefs-edit-"]').first();
  await prefsEditBtn.click();
  const prefsForm = page.locator('[data-testid^="mail-prefs-form-"]');
  await expect(prefsForm).toBeVisible();
  await prefsForm.locator('[data-testid^="mail-prefs-name-"]').fill('Phòng Kinh doanh');
  await prefsForm.locator('[data-testid^="mail-prefs-signature-"]').fill('Trân trọng,\nPhòng Kinh doanh 0900 000 000');
  await assertNoOverflowAndAxeClean(page, 'mailbox settings form');
  await prefsForm.locator('[data-testid^="mail-prefs-save-"]').click();
  await expect(prefsForm).toBeHidden({ timeout: 15_000 });
  await expect(prefsEditBtn).toBeFocused();
  await expect(page.locator('[data-testid^="mail-settings-mailbox-"]').first()).toContainText('Phòng Kinh doanh');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('mail-settings-dialog')).toBeHidden({ timeout: 10_000 });

  // 4. Verify Attachment Finder displays the synced XML invoice attachment.
  await page.getByTestId('mail-attachments-nav-btn').click();
  await expect(page.getByTestId('mail-attachments-panel')).toBeVisible();
  await expect(page.getByTestId('mail-attachments-panel').getByText('hoa-don-mau.xml')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('mail-attachments-back-btn').click();
  await expect(page.getByTestId('mail-reader-subject')).toBeVisible();

  // 5. Compose & send a reply with AI off via explicit human R2 confirmation dialog.
  await page.getByTestId('mail-reader-reply-btn').click();
  await expect(page.getByTestId('mail-composer')).toBeVisible();
  await expect(page.getByTestId('mail-composer-ai-draft-btn')).toHaveCount(0);
  await expect(page.getByTestId('mail-composer-signature-preview')).toContainText('Phòng Kinh doanh 0900 000 000');
  await page.getByTestId('mail-composer-body-input').fill('Cảm ơn đối tác, bên mình đã nhận được báo giá và hóa đơn mẫu.');
  await expect(page.getByTestId('mail-composer-quote-toggle')).toBeChecked();
  await page.getByTestId('mail-composer-quote-show-btn').click();
  await expect(page.getByTestId('mail-composer-quote-preview')).toContainText('> ');
  await page.getByTestId('mail-composer-send-btn').click();

  await expect(page.getByTestId('mail-send-confirm-dialog')).toBeVisible();
  await page.getByTestId('mail-send-confirm-btn').click();
  await expect(page.getByTestId('mail-send-confirm-dialog')).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId('mail-composer')).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId('mail-undo-send-toast')).toBeVisible({ timeout: 5_000 });
  await page.getByTestId('mail-undo-send-now-btn').click();
  await expect(page.getByTestId('mail-undo-send-toast')).toBeHidden({ timeout: 5_000 });
  await expect(page.getByTestId('mail-live-region')).toContainText(/hàng đợi|queued/i, { timeout: 15_000 });

  // 6. Verify 1440px Light & Dark mode responsive + axe checks.
  await setTheme(page, 'light');
  await assertNoOverflowAndAxeClean(page, '1440px light');

  await setTheme(page, 'dark');
  await assertNoOverflowAndAxeClean(page, '1440px dark');

  // 7. Verify 375px mobile responsive drill-down + Light & Dark axe checks.
  await page.setViewportSize({ width: 375, height: 812 });
  await setTheme(page, 'light');
  await assertNoOverflowAndAxeClean(page, '375px light');

  await setTheme(page, 'dark');
  await assertNoOverflowAndAxeClean(page, '375px dark');

  // 8. On a phone, Back returns from an email to the list, and a link opens the email itself (#13657).
  await page.goto(`/${slug}/mail`);
  await expect(workspace).toHaveAttribute('data-mobile-pane', 'list', { timeout: 20_000 });
  await seededThreadText.first().click();
  await expect(workspace).toHaveAttribute('data-mobile-pane', 'reader');
  await expect(page).toHaveURL(/[?&]thread=/);
  const linked = new URL(page.url());
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/${slug}/mail(?!.*thread=)`));
  await expect(workspace).toHaveAttribute('data-mobile-pane', 'list');

  // The app's own back button steps back too, so the next Back does not land on the email again.
  await seededThreadText.first().click();
  await expect(page).toHaveURL(/[?&]thread=/);
  await page.getByTestId('mail-reader-back-btn').click();
  await expect(page).not.toHaveURL(/thread=/);
  await expect(workspace).toHaveAttribute('data-mobile-pane', 'list');

  // Links from chat, tasks and CRM carry only the mailbox and the thread.
  linked.searchParams.delete('folder');
  await page.goto(linked.toString());
  await expect(workspace).toHaveAttribute('data-mobile-pane', 'reader', { timeout: 20_000 });
  await expect(page.getByTestId('mail-reader-subject')).toContainText('Báo giá Q1');

  // An email that does not exist says so; no other email opens in its place.
  linked.searchParams.set('thread', '00000000-0000-4000-8000-000000000000');
  await page.goto(linked.toString());
  await expect(page.getByTestId('mail-reader-unavailable')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('mail-reader-subject')).toHaveCount(0);
});
