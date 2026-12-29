// SPDX-License-Identifier: AGPL-3.0-only
// Social accessibility verification (#8206) in a real browser:
// 1. Notification rows (unread and read) show a visible focus ring on keyboard Tab.
// 2. Plan export and bulk drafts from media open as modal @ludy/ui Dialogs: focus moves in, Tab stays trapped,
//    axe WCAG 2.2 AA scan passes with zero serious/critical violations, and Escape closes and returns focus.
// 3. Calendar chips (post, occasion and note chips) measure at least 44 px tall on a phone viewport.
// 4. Review approve buttons name the concrete effect ("Duyệt để lên lịch", "Duyệt bước này").
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { connectSandboxChannel, openChannelSettings } from '../lib/social-channels.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64');

async function waitForDialogSettled(dialog: Locator): Promise<void> {
  await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
  await expect.poll(() => dialog.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function assertModalDialogA11y(page: Page, dialog: Locator, selector: string, trigger: Locator): Promise<void> {
  await expect(dialog).toBeVisible();
  await waitForDialogSettled(dialog);
  // Focus moves inside the modal dialog and stays trapped on Tab.
  await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  // Tab past the last control lands on Base UI's focus guard, which hands focus back to the first control on the next
  // animation frame, so each check waits for focus to settle inside the dialog (matching inbox.spec.ts).
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Tab');
    await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  const scan = await new AxeBuilder({ page }).include(selector).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  const severe = scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(severe.map((v) => `${v.impact}:${v.id}`)).toEqual([]);
  // Escape closes the dialog and restores focus to its trigger.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
}

test('verifies notification focus ring, modal dialogs, phone calendar chip targets and review verbs (#8206)', async ({ page }) => {
  const email = newEmail('social-a11y');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Social A11y');

  await openApp(page, 'Marketing');
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Bài đăng', exact: true }).click();
  await page.getByRole('link', { name: 'Kết nối kênh' }).first().click();
  await connectSandboxChannel(page, 'Trang A11y');

  // 1. Seed one unread and one read notification and check keyboard focus ring on both rows.
  exec(
    `INSERT INTO ludy_social.notification (org_id, user_id, kind, event_id, detail, created_at, read_at)
     SELECT t.org_id, u.id, 'decided', gen_random_uuid(), '{"decision":"approved"}'::jsonb, now(), NULL
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email },
  );
  exec(
    `INSERT INTO ludy_social.notification (org_id, user_id, kind, event_id, detail, created_at, read_at)
     SELECT t.org_id, u.id, 'decided', gen_random_uuid(), '{"decision":"approved"}'::jsonb, now() - interval '1 minute', now()
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email },
  );

  await page.goto(`/${slug}/social/notifications`);
  const unreadRow = page.getByRole('button', { name: /chưa đọc/i }).first();
  await expect(unreadRow).toBeVisible();
  const rows = page.getByTestId('social-notification-row');
  await expect(rows).toHaveCount(2);
  // Move keyboard focus via Tab so :focus-visible activates on each notification row.
  await page.getByRole('link', { name: 'Về Bài đăng' }).focus();
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press('Tab');
    const row = rows.nth(i);
    await expect(row).toBeFocused();
    const ring = await row.evaluate((el) => {
      const s = getComputedStyle(el);
      return { shadow: s.boxShadow, outline: s.outlineStyle };
    });
    expect(ring.shadow).not.toBe('none');
  }

  // 2. Plan export opens as a real modal Dialog (focus trap, axe pass, Escape closes and returns focus).
  await page.goto(`/${slug}/social?tab=calendar`);
  const exportTrigger = page.getByRole('button', { name: 'Xuất kế hoạch' });
  await expect(exportTrigger).toBeVisible();
  await exportTrigger.click();
  await assertModalDialogA11y(page, page.getByTestId('plan-export-dialog'), '[data-testid="plan-export-dialog"]', exportTrigger);

  // 3. Bulk drafts from media opens as a real modal Dialog (focus trap, axe pass, Escape closes and returns focus).
  await page.goto(`/${slug}/social?tab=library`);
  await page.locator('input[type="file"]').setInputFiles([{ name: 'a11y-sample.png', mimeType: 'image/png', buffer: PNG }]);
  const pickBox = page.getByRole('checkbox', { name: /a11y-sample\.png/ });
  await expect(pickBox).toBeVisible();
  await pickBox.click();
  const draftsTrigger = page.getByRole('button', { name: 'Tạo bài nháp' });
  await expect(draftsTrigger).toBeVisible();
  await draftsTrigger.click();
  await assertModalDialogA11y(page, page.getByTestId('bulk-drafts-dialog'), '[data-testid="bulk-drafts-dialog"]', draftsTrigger);

  // 4. Review buttons name the effect: standard review shows "Duyệt để lên lịch", 2-step shows "Duyệt bước này".
  await page.goto(`/${slug}/social/new`);
  await page.getByLabel('Nội dung chung').fill('Bài kiểm tra nhãn duyệt');
  await page.getByRole('button', { name: 'Lưu và gửi duyệt' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('button', { name: 'Duyệt để lên lịch', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Duyệt', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Duyệt để lên lịch', exact: true }).click();
  await expect(page.getByText('Lên lịch 1 kênh đã duyệt')).toBeVisible();
  await page.getByRole('button', { name: 'Lên lịch', exact: true }).click();
  await expect(page.getByText('Đã lên lịch', { exact: true })).toBeVisible();
  const scheduledPostId = new URL(page.url()).pathname.split('/').pop() ?? '';
  const scheduledRow = sql<{ day: string }>(
    `SELECT to_char(scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS day FROM ludy_social.post_variant WHERE post_id = :'post' LIMIT 1`,
    { post: scheduledPostId },
  )[0];
  const targetDay = scheduledRow?.day ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(Date.now() + 3_600_000));

  // Switch channel to 2 approvals and verify first step button says "Duyệt bước này".
  await page.goto(`/${slug}/social/channels`);
  const sheet = await openChannelSettings(page, 'Trang A11y');
  await sheet.getByLabel('Duyệt trước khi đăng').selectOption('2');
  await expect(sheet.getByLabel('Duyệt trước khi đăng')).toHaveValue('2');
  await page.keyboard.press('Escape');
  await page.goto(`/${slug}/social/new`);
  await page.getByLabel('Nội dung chung').fill('Bài duyệt hai bước');
  await page.getByRole('button', { name: 'Lưu và gửi duyệt' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('button', { name: 'Duyệt bước này', exact: true })).toBeVisible();

  // 5. Calendar chips measure >= 44 px on a phone viewport (max-md / coarse pointer).
  const targetDayDisplay = targetDay.split('-').reverse().join('/');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/${slug}/social?tab=calendar&view=week&date=${targetDay}`);
  // Add a calendar note on targetDay so a NoteChip is always visible in this week view.
  await page.getByRole('button', { name: 'Thêm ghi chú' }).click();
  await page.getByRole('textbox', { name: 'Ghi chú' }).fill('Đợt mở bán');
  await page.getByLabel('Từ ngày').fill(targetDayDisplay);
  await page.getByLabel('Đến ngày').fill(targetDayDisplay);
  await page.getByRole('button', { name: 'Lưu ghi chú' }).click();
  const noteChip = page.getByTestId('note-chip').first();
  await expect(noteChip).toBeVisible();
  const noteBox = await noteChip.boundingBox();
  expect(noteBox?.height ?? 0).toBeGreaterThanOrEqual(44);

  const postChip = page.getByTestId('calendar-chip').first();
  await expect(postChip).toBeVisible();
  const postBox = await postChip.boundingBox();
  expect(postBox?.height ?? 0).toBeGreaterThanOrEqual(44);

  // Switch to picking mode so the post chip renders as a raw <button>.
  await page.getByRole('button', { name: 'Chọn bài' }).click();
  const pickChip = page.locator('button[data-testid="calendar-chip"]').first();
  await expect(pickChip).toBeVisible();
  const pickBoxRect = await pickChip.boundingBox();
  expect(pickBoxRect?.height ?? 0).toBeGreaterThanOrEqual(44);

  // Navigate to February 2027 (Tết) in month view so an occasion chip is visible and >= 44 px.
  await page.goto(`/${slug}/social?tab=calendar&date=2027-02-01`);
  const occasionChip = page.getByTestId('occasion-chip').first();
  await expect(occasionChip).toBeVisible();
  const occasionBox = await occasionChip.boundingBox();
  expect(occasionBox?.height ?? 0).toBeGreaterThanOrEqual(44);
});
