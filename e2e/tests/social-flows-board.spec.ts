// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Social flows on the board and the calendar, on the offline sandbox channel: ideas turned into drafts, review with
// four-eyes on the board, planning by dropping a draft or an approved post on a day or a queue slot, correcting a published
// post, and the calendar's multi-channel chips. Split from social-flows.spec.ts so the E2E shards stay balanced (#9387).
// Each test has its own users, created confirmed without the sign-up form, and its own org.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openChannelSettings, openPublishingSetting } from '../lib/social-channels.ts';
import { channelCard, compose, connectSandbox, postIdOf, publishOnSandbox, submitApproveSchedule } from '../lib/social-flows.ts';

// The schedule form takes local times; the browser runs in the queue's default zone whatever the machine's zone is.
const TIME_ZONE = 'Asia/Ho_Chi_Minh';
test.use({ timezoneId: TIME_ZONE });

test('turns an idea on the board into a draft, which moves it to Drafted (#701)', async ({ page }) => {
  await signInNewUser(page, newEmail('social-idea'));
  await createOrg(page, 'Công ty Ý Tưởng');
  await connectSandbox(page, 'Trang Ý Tưởng');
  await page.getByRole('link', { name: 'Về Bài đăng' }).click();
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Ý tưởng', exact: true }).click();
  await page.getByRole('button', { name: 'Thêm ý tưởng' }).click();
  await page.getByLabel('Ý tưởng', { exact: true }).fill('Món mới mùa thu');
  await page.getByLabel('Ghi chú (không bắt buộc)').fill('Chụp ở quầy, ánh sáng buổi sáng');
  await page.getByLabel('Liên kết (không bắt buộc)').fill('https://cuahang.vn/thu');
  await page.getByRole('button', { name: 'Lưu', exact: true }).click();
  const fresh = page.getByRole('region', { name: 'Mới' });
  await expect(fresh.getByText('Món mới mùa thu')).toBeVisible();
  await fresh.getByRole('button', { name: 'Lên kế hoạch' }).click();
  const planned = page.getByRole('region', { name: 'Đã lên kế hoạch' });
  await expect(planned.getByText('Món mới mùa thu')).toBeVisible();

  await planned.getByRole('button', { name: 'Viết thành bài nháp' }).click();
  await expect(page.getByText('Đang soạn từ ý tưởng "Món mới mùa thu"')).toBeVisible();
  await expect(page.getByLabel('Nội dung chung')).toHaveValue('Món mới mùa thu\n\nChụp ở quầy, ánh sáng buổi sáng');
  await page.getByRole('button', { name: 'Lưu nháp' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  await expect(page.getByText('Bài này được viết từ ý tưởng')).toBeVisible();
  const saved = sql<{ stage: string; linked: boolean; link_url: string | null }>(
    `SELECT i.stage, i.post_id = p.id AS linked, p.link_url FROM ludy_social.idea i JOIN ludy_social.post p ON p.org_id = i.org_id AND p.id = :'post'`,
    { post: postIdOf(page) },
  );
  expect(saved).toEqual([{ stage: 'drafted', linked: true, link_url: 'https://cuahang.vn/thu' }]);

  await page.getByRole('link', { name: 'Món mới mùa thu' }).click();
  await expect(page.getByRole('region', { name: 'Đã có bài nháp' }).getByRole('link', { name: 'Mở bài nháp' })).toBeVisible();
});

test('moves a draft to review on the board and approves it with four-eyes; an illegal drop sends nothing (#1022)', async ({ page, browser }) => {
  await signInNewUser(page, newEmail('social-board'));
  const slug = await createOrg(page, 'Công ty Bảng Bài');
  await connectSandbox(page, 'Trang Bảng Bài');
  // Four-eyes on the channel (#740): set inside the channel's Settings Sheet; the author approves nothing of their own post there.
  let sheet = await openChannelSettings(page, 'Trang Bảng Bài');
  const fourEyes = () => sheet.getByRole('checkbox', { name: /Người viết bài không tự duyệt bài của mình/ });
  await fourEyes().click();
  await expect(fourEyes()).toBeChecked();
  await page.reload();
  sheet = await openChannelSettings(page, 'Trang Bảng Bài');
  await expect(fourEyes()).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  await compose(page, 'Bài chuyển trên bảng');
  await page.getByRole('button', { name: 'Lưu nháp' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  const postId = postIdOf(page);
  const statuses = () => sql<{ status: string }>(`SELECT status FROM ludy_social.post_variant WHERE post_id = :'post'`, { post: postId }).map((r) => r.status);
  const approvals = () => sql<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_social.post_approval WHERE post_id = :'post'`, { post: postId })[0]?.n;

  // The board's moves that reach the server, so a refused drop can be shown to send nothing.
  const moves: string[] = [];
  page.on('request', (r) => {
    if (/\/api\/rpc\/social\/(posts\/submit|variants\/(decide|schedule|unschedule))/.test(r.url())) moves.push(r.url());
  });
  await page.getByRole('link', { name: 'Về Bài đăng' }).click();
  await page.getByRole('radio', { name: 'Bảng', exact: true }).click();
  await expect(page).toHaveURL(/tab=board/);
  const column = (name: string) => page.getByRole('region', { name, exact: true });
  const card = page.getByTestId('board-card').filter({ hasText: 'Bài chuyển trên bảng' });
  await expect(column('Nháp').getByTestId('board-card')).toHaveCount(1);

  // Dragged from Drafts to In review: sent for review.
  await card.dragTo(column('Chờ duyệt'));
  await expect(page.getByText('Đã gửi duyệt bài.')).toBeVisible();
  await expect(column('Chờ duyệt').getByTestId('board-card')).toHaveCount(1);
  expect(statuses()).toEqual(['in_review']);
  expect(moves).toHaveLength(1);

  // Dropped on Published: refused with the reason, nothing sent, nothing changed.
  await card.dragTo(column('Đã đăng'));
  await expect(page.getByText('Ludy tự đăng bài vào giờ đã hẹn, không chuyển tay sang Đã đăng được.')).toBeVisible();
  await expect(column('Chờ duyệt').getByTestId('board-card')).toHaveCount(1);
  expect(moves).toHaveLength(1);
  expect(statuses()).toEqual(['in_review']);
  expect(approvals()).toBe(0);

  // The author moves it on by keyboard, to Approved: the server refuses under four-eyes and the card stays.
  await card.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('Kênh này cần người khác duyệt bài của bạn')).toBeVisible();
  expect(moves).toHaveLength(2);
  await expect(column('Chờ duyệt').getByTestId('board-card')).toHaveCount(1);
  expect(statuses()).toEqual(['in_review']);
  expect(approvals()).toBe(0);

  // A second person, made an admin of the org, approves it from the same board.
  const reviewer = newEmail('social-board-reviewer');
  const reviewerContext = await browser.newContext({ baseURL: new URL(page.url()).origin, locale: 'vi-VN', timezoneId: TIME_ZONE });
  const reviewerPage = await reviewerContext.newPage();
  await signInNewUser(reviewerPage, reviewer);
  await expect
    .poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: reviewer }).length)
    .toBe(1);
  exec(
    `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
     SELECT t.org_id, u.id, 'admin' FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: reviewer },
  );
  await reviewerPage.goto(`/${slug}/social?tab=board`);
  const reviewerColumn = (name: string) => reviewerPage.getByRole('region', { name, exact: true });
  const reviewerCard = reviewerPage.getByTestId('board-card').filter({ hasText: 'Bài chuyển trên bảng' });
  await expect(reviewerColumn('Chờ duyệt').getByTestId('board-card')).toHaveCount(1);
  await reviewerCard.dragTo(reviewerColumn('Đã duyệt'));
  await expect(reviewerPage.getByText('Đã duyệt bài.')).toBeVisible();
  await expect(reviewerColumn('Đã duyệt').getByTestId('board-card')).toHaveCount(1);
  expect(statuses()).toEqual(['approved']);
  const decided = sql<{ email: string; decision: string }>(
    `SELECT u.email, a.decision FROM ludy_social.post_approval a JOIN ludy_kernel.user_account u ON u.id = a.decided_by WHERE a.post_id = :'post'`,
    { post: postId },
  );
  expect(decided).toEqual([{ email: reviewer.toLowerCase(), decision: 'approved' }]);
  await reviewerContext.close();
});

test('plans an undated draft by dropping it on a day, then moves its time from the chip menu (#1145)', async ({ page }) => {
  await signInNewUser(page, newEmail('social-undated'));
  const slug = await createOrg(page, 'Công ty Lịch Nháp');
  await connectSandbox(page, 'Trang Lịch Nháp');
  await compose(page, 'Bài chưa có ngày');
  await page.getByRole('button', { name: 'Lưu nháp' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  const postId = postIdOf(page);
  const planned = () =>
    sql<{ at: string | null }>(`SELECT to_char(scheduled_at AT TIME ZONE :'zone', 'YYYY-MM-DD HH24:MI') AS at FROM ludy_social.post WHERE id = :'post'`, { post: postId, zone: TIME_ZONE })[0]?.at;
  expect(planned()).toBeNull();
  const updates: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/rpc/social/posts/update')) updates.push(r.url());
  });

  await page.goto(`/${slug}/social?tab=calendar`);
  const draft = page.getByTestId('undated-draft').filter({ hasText: 'Bài chưa có ngày' });
  await expect(page.getByRole('heading', { name: /Chưa có ngày/ })).toBeVisible();
  await expect(draft).toHaveCount(1);
  // Two days ahead is always in the month view (it runs at least four days into the next month): 09:00 that day.
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date(Date.now() + 2 * 86_400_000));
  // The list stays beside the calendar, so neither has to scroll while dragging.
  const cell = page.locator(`[data-day="${day}"]`);
  await cell.scrollIntoViewIfNeeded();
  await expect(draft).toBeInViewport();
  await draft.dragTo(cell);
  await expect(page.getByText('Đã đặt ngày dự kiến:')).toBeVisible();
  await expect(draft).toHaveCount(0);
  expect(planned()).toBe(`${day} 09:00`);
  expect(updates).toHaveLength(1);
  const chip = cell.getByTestId('calendar-chip').filter({ hasText: 'Bài chưa có ngày' });
  await expect(chip).toContainText('09:00');

  // Without dragging: the chip's menu, by keyboard, to 15:30 the same day.
  await page.getByRole('button', { name: 'Đổi ngày dự kiến của bài: Bài chưa có ngày' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Ngày', { exact: true })).toBeFocused();
  await page.getByLabel('Giờ', { exact: true }).fill('15:30');
  await page.keyboard.press('Enter');
  await expect(chip).toContainText('15:30');
  expect(planned()).toBe(`${day} 15:30`);
  expect(updates).toHaveLength(2);
});

test('puts an approved post in an open queue slot by dropping it there, then moves it from the chip menu (#1158)', async ({ page }) => {
  await signInNewUser(page, newEmail('social-slots'));
  const slug = await createOrg(page, 'Công ty Khung Giờ');
  await connectSandbox(page, 'Trang Khung Giờ');
  // A queue posting every day at 19:00, set inside the channel's Settings Sheet.
  const sheet = await openChannelSettings(page, 'Trang Khung Giờ');
  await sheet.getByRole('textbox', { name: 'Giờ' }).fill('19:00');
  await sheet.getByRole('button', { name: 'Thêm cho mọi ngày' }).click();
  await sheet.getByRole('button', { name: 'Lưu hàng đợi' }).click();
  await expect(sheet.getByText(/Khung giờ trống kế tiếp:/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await compose(page, 'Bài vào khung giờ');
  await page.getByRole('button', { name: 'Lưu và gửi duyệt' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  await page.getByRole('button', { name: 'Duyệt để lên lịch', exact: true }).click();
  await expect(page.getByText('Lên lịch 1 kênh đã duyệt')).toBeVisible();
  const postId = postIdOf(page);
  const [channel] = sql<{ id: string }>(`SELECT channel_connection_id AS id FROM ludy_social.post_variant WHERE post_id = :'post'`, { post: postId });
  const slotOf = () =>
    sql<{ status: string; at: string | null }>(
      `SELECT status, to_char(queue_slot_at AT TIME ZONE :'zone', 'YYYY-MM-DD HH24:MI') AS at FROM ludy_social.post_variant WHERE post_id = :'post'`,
      { post: postId, zone: TIME_ZONE },
    )[0];

  // Under the channel filter the calendar draws the queue's open slots; two days ahead is always in the month view.
  await page.goto(`/${slug}/social?tab=calendar&channel=${channel?.id ?? ''}`);
  const dayOf = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date(Date.now() + n * 86_400_000));
  const slotAt = (day: string) => new Date(`${day}T19:00:00+07:00`).toISOString();
  const [day, next] = [dayOf(2), dayOf(3)];
  const slot = page.locator(`[data-slot="${slotAt(day)}"]`);
  await expect(slot).toContainText('19:00 Trống');
  const draft = page.getByTestId('undated-draft').filter({ hasText: 'Bài vào khung giờ' });
  await slot.scrollIntoViewIfNeeded();
  await draft.dragTo(slot);
  await expect(page.getByText('Đã xếp bài vào khung giờ')).toBeVisible();
  expect(slotOf()).toEqual({ status: 'scheduled', at: `${day} 19:00` });
  await expect(slot).toHaveCount(0);
  await expect(draft).toHaveCount(0);

  // Without dragging: the chip's menu offers the open slots, by keyboard, and moves the post to the next day's.
  await page.getByRole('button', { name: 'Xếp vào khung giờ trống: Bài vào khung giờ' }).focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Khung giờ trống của hàng đợi').selectOption(slotAt(next));
  await page.getByRole('button', { name: 'Lên lịch vào giờ này' }).click();
  await expect(page.getByText('Đã xếp bài vào khung giờ')).toBeVisible();
  expect(slotOf()).toEqual({ status: 'scheduled', at: `${next} 19:00` });
  await expect(page.locator(`[data-slot="${slotAt(day)}"]`)).toContainText('Trống');
});

test('corrects a published post on its channel: a blocked word is refused, the text changes and the timeline and versions show before and after, a member is refused (#1223)', async ({ page, browser }) => {
  await signInNewUser(page, newEmail('social-live-edit'));
  const slug = await createOrg(page, 'Quán Phở Sửa Bài');
  const channel = 'Trang Sửa Bài';
  await connectSandbox(page, channel);
  // A blocked word of the org, in Tab 2 (Cài đặt đăng bài) -> Từ cấm và từ nhạy cảm.
  await openPublishingSetting(page, /Từ cấm và từ nhạy cảm/);
  await page.getByLabel('Từ hoặc cụm từ').fill('rẻ nhất');
  await page.getByLabel('Mức', { exact: true }).selectOption('block');
  await page.getByRole('button', { name: 'Thêm từ' }).click();
  await expect(page.getByText('rẻ nhất', { exact: true })).toBeVisible();
  await compose(page, 'Phở bò giá 54.000đ');
  await submitApproveSchedule(page, [channel]);
  const postId = postIdOf(page);
  const postUrl = page.url();
  exec(`UPDATE ludy_social.post_variant SET scheduled_at = now() - interval '1 second' WHERE post_id = :'post'`, { post: postId });
  const card = channelCard(page, channel);
  await expect(card.getByText('Đã đăng', { exact: true })).toBeVisible({ timeout: 45_000 });
  const variantId = sql<{ id: string }>(`SELECT id FROM ludy_social.post_variant WHERE post_id = :'post'`, { post: postId })[0]?.id as string;

  // A blocked word in the new text is refused, with nothing sent.
  await card.getByRole('button', { name: 'Sửa nội dung đã đăng' }).click();
  const text = card.getByLabel('Nội dung mới');
  await expect(text).toHaveValue('Phở bò giá 54.000đ');
  await text.fill('Phở bò rẻ nhất phố: 45.000đ');
  await card.getByRole('button', { name: 'Cập nhật lên kênh' }).click();
  await expect(card.getByText('Bài có từ bị cấm: «rẻ nhất»')).toBeVisible();
  expect(sql<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.external_call WHERE key LIKE :'key'`, { key: `social.publish:${variantId}:%:edit%` })).toEqual([{ n: '0' }]);
  expect(sql<{ edit_state: string | null }>(`SELECT edit_state FROM ludy_social.post_variant WHERE id = :'id'`, { id: variantId })).toEqual([{ edit_state: null }]);

  // The corrected text goes to the channel; the page follows until the platform confirms it.
  await text.fill('Phở bò giá 45.000đ');
  await card.getByRole('button', { name: 'Cập nhật lên kênh' }).click();
  await expect(card.getByLabel('Nội dung mới')).toHaveCount(0);
  await expect
    .poll(() => sql<{ revision: number; body: string | null; edit_state: string | null }>(`SELECT revision, body, edit_state FROM ludy_social.post_variant WHERE id = :'id'`, { id: variantId }), { timeout: 45_000 })
    .toEqual([{ revision: 2, body: 'Phở bò giá 45.000đ', edit_state: null }]);
  expect(sql<{ state: string }>(`SELECT state FROM ludy_kernel.external_call WHERE key = :'key'`, { key: `social.publish:${variantId}:1:1:edit` })).toEqual([{ state: 'succeeded' }]);
  await expect(card.getByText('Đang cập nhật nội dung đã sửa lên kênh')).toHaveCount(0, { timeout: 15_000 });
  await expect(card.getByText('Phở bò giá 45.000đ').first()).toBeVisible();

  // A second member joins first: the versions of a post show for a team of two or more (#3656).
  const writer = newEmail('social-live-edit-member');
  const memberContext = await browser.newContext({ baseURL: new URL(postUrl).origin, locale: 'vi-VN', timezoneId: TIME_ZONE });
  const memberPage = await memberContext.newPage();
  await signInNewUser(memberPage, writer);
  await expect.poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: writer }).length).toBe(1);
  exec(
    `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
     SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: writer },
  );
  // The timeline: the owner corrected it, and the channel shows the corrected text.
  await page.reload();
  await expect(page.getByText('đã sửa nội dung bài đã đăng').first()).toBeVisible();
  await expect(page.getByText('đã hiển thị nội dung đã sửa').first()).toBeVisible();
  // The versions: the new one is the owner's; the one before shows the text the channel had, without a restore.
  const versions = page.getByRole('region', { name: 'Lịch sử phiên bản' }).or(page.locator('[aria-label="Lịch sử phiên bản"]'));
  await expect(versions.getByText('Phiên bản 2', { exact: true })).toBeVisible();
  const first = versions.locator('li').filter({ hasText: 'Phiên bản 1' });
  await first.getByRole('button', { name: 'Xem khác biệt' }).click();
  await expect(first.getByText('Kênh đã đăng giữ nguyên nội dung hiện tại; lúc đó kênh hiện nội dung khác như sau:')).toBeVisible();
  await expect(first.getByText('54', { exact: false }).first()).toBeVisible();
  await expect(first.getByRole('button', { name: 'Khôi phục' })).toHaveCount(0);

  // A member sees no such action, and the server refuses them with 403.
  const read = memberPage.waitForRequest((r) => r.url().includes('/api/rpc/social/posts/get'));
  await memberPage.goto(postUrl);
  const headers = (await read).headers();
  const memberCard = channelCard(memberPage, channel);
  await expect(memberCard.getByText('Đã đăng', { exact: true })).toBeVisible();
  await expect(memberCard.getByRole('button', { name: /Sửa (lại )?nội dung đã đăng/ })).toHaveCount(0);
  const refused = await memberPage.request.post('/api/rpc/social/variants/editPublished', {
    headers: Object.fromEntries(Object.entries(headers).filter(([k]) => k === 'authorization' || k.startsWith('x-ludy'))),
    data: { json: { variantId, revision: 2, body: 'Thành viên sửa bài' } },
  });
  expect(refused.status()).toBe(403);
  expect(sql<{ revision: number }>(`SELECT revision FROM ludy_social.post_variant WHERE id = :'id'`, { id: variantId })).toEqual([{ revision: 2 }]);
  await memberContext.close();
});

test('draws a post on six channels as one chip, and "+9" opens every post of the day, by keyboard too (#1220)', async ({ page }) => {
  await signInNewUser(page, newEmail('social-day-list'));
  const slug = await createOrg(page, 'Công ty Lịch Kín');
  const channels = ['Kênh 1', 'Kênh 2', 'Kênh 3', 'Kênh 4', 'Kênh 5', 'Kênh 6'];
  await connectSandbox(page, ...channels);
  await compose(page, 'Bài sáu kênh', channels);
  await page.getByRole('button', { name: 'Lưu nháp' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  const six = postIdOf(page);
  await page.goto(`/${slug}/social/new`);
  await page.getByLabel('Nội dung chung').fill('Bài số 2');
  const pick = page.locator('button[aria-pressed]').filter({ hasText: 'Kênh 1' });
  await pick.click();
  await expect(pick).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Lưu nháp' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  const second = postIdOf(page);

  // Two days ahead is always in the month view. The six-channel draft is planned at 08:00 and the other at 09:00; ten
  // copies of the other, written with SQL, fill the day to twelve posts, hourly from 10:00.
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date(Date.now() + 2 * 86_400_000));
  exec(`UPDATE ludy_social.post SET scheduled_at = (:'day' || ' 08:00+07')::timestamptz WHERE id = :'six'`, { day, six });
  exec(`UPDATE ludy_social.post SET scheduled_at = (:'day' || ' 09:00+07')::timestamptz WHERE id = :'second'`, { day, second });
  // Every column but the generated ones (search_text, #1360), which an insert may not name.
  const columns = (table: string) =>
    sql<{ list: string }>(
      `SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) AS list FROM information_schema.columns WHERE table_schema = 'ludy_social' AND table_name = :'table' AND is_generated = 'NEVER'`,
      { table },
    )[0]?.list as string;
  const postColumns = columns('post');
  const variantColumns = columns('post_variant');
  exec(
    `WITH n AS (SELECT g, gen_random_uuid() AS id FROM generate_series(3, 12) g),
          copies AS (
            INSERT INTO ludy_social.post (${postColumns})
            SELECT ${postColumns} FROM (SELECT (jsonb_populate_record(p, jsonb_build_object('id', n.id, 'body', 'Bài số ' || n.g, 'scheduled_at', (:'day' || ' ' || lpad((n.g + 7)::text, 2, '0') || ':00+07')::timestamptz))).*
              FROM ludy_social.post p, n WHERE p.id = :'second') r RETURNING id)
     INSERT INTO ludy_social.post_variant (${variantColumns})
     SELECT ${variantColumns} FROM (SELECT (jsonb_populate_record(v, jsonb_build_object('id', gen_random_uuid(), 'post_id', n.id))).* FROM ludy_social.post_variant v, n WHERE v.post_id = :'second') r`,
    { day, second },
  );
  const planned = (body: string) =>
    sql<{ at: string }>(
      `SELECT to_char(scheduled_at AT TIME ZONE :'zone', 'YYYY-MM-DD HH24:MI') AS at FROM ludy_social.post WHERE body = :'body' AND org_id = (SELECT org_id FROM ludy_social.post WHERE id = :'six')`,
      { body, six, zone: TIME_ZONE },
    )[0]?.at;
  expect(planned('Bài số 12')).toBe(`${day} 19:00`);

  await page.goto(`/${slug}/social?tab=calendar`);
  const cell = page.locator(`[data-day="${day}"]`);
  await cell.scrollIntoViewIfNeeded();
  // Three chips and "+9": the six channels are one chip that names them and their status in words.
  await expect(cell.getByTestId('calendar-chip')).toHaveCount(3);
  const sixChip = cell.getByTestId('calendar-chip').filter({ hasText: 'Bài sáu kênh' });
  await expect(sixChip).toHaveAttribute('data-channels', '6');
  await expect(sixChip).toContainText('6 kênh · Nháp');
  const more = cell.getByRole('button', { name: /^\+9 bài nữa, xem cả ngày/ });
  await expect(more).toHaveText(/^\+9/);

  // By keyboard: the dialog opens on its heading and lists every post of the day with each channel's status.
  const [y, m, d] = day.split('-');
  const title = `Các bài ngày ${d}/${m}/${y}`;
  const dialog = page.getByRole('dialog', { name: title });
  // A time typed in the date editor above the calendar is still there in the day's list and after it closes (#1350).
  await page.getByRole('button', { name: 'Đổi ngày dự kiến của bài: Bài sáu kênh' }).focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Giờ', { exact: true }).fill('21:15');
  await more.click();
  await expect(dialog.getByLabel('Giờ', { exact: true })).toHaveValue('21:15');
  await dialog.getByRole('button', { name: 'Đóng' }).click();
  await expect(dialog).toBeHidden();
  const editorTime = page.getByLabel('Giờ', { exact: true });
  await expect(editorTime).toHaveValue('21:15');
  await page.locator('form').filter({ has: editorTime }).getByRole('button', { name: 'Hủy' }).click();
  await expect(editorTime).toHaveCount(0);
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: title })).toBeFocused();
  await expect(dialog.getByTestId('day-post')).toHaveCount(12);
  for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) await expect(dialog.getByRole('link', { name: `Bài số ${n}`, exact: true })).toBeVisible();
  const sixRow = dialog.getByTestId('day-post').filter({ hasText: 'Bài sáu kênh' });
  for (const name of channels) await expect(sixRow.getByText(`Kênh thử (${name}) · Nháp`)).toBeVisible();
  // Tab walks the rows inside the dialog down to the last post's link, never leaving it.
  const focused = () => page.evaluate(() => ({ inDialog: document.activeElement?.closest('dialog, [role="dialog"]') !== null, text: document.activeElement?.textContent ?? '' }));
  let reached = false;
  for (let i = 0; i < 60 && !reached; i++) {
    await page.keyboard.press('Tab');
    const now = await focused();
    expect(now.inDialog).toBe(true);
    reached = now.text === 'Bài số 12';
  }
  expect(reached).toBe(true);
  // Esc closes it and gives the focus back to "+9".
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();

  // A hidden post gets its date from its row, without leaving the dialog.
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Đặt ngày cho bài: Bài số 12' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByLabel('Ngày', { exact: true })).toBeFocused();
  await dialog.getByLabel('Giờ', { exact: true }).fill('20:30');
  await page.keyboard.press('Enter');
  await expect(dialog.getByText('Đã đặt ngày dự kiến:')).toBeVisible();
  await expect.poll(() => planned('Bài số 12')).toBe(`${day} 20:30`);
  await expect(dialog.getByTestId('day-post').last()).toContainText('20:30');

  // And opens from its link.
  await dialog.getByRole('link', { name: 'Bài số 7', exact: true }).focus();
  await page.keyboard.press('Enter');
  const [seventh] = sql<{ id: string }>(`SELECT id FROM ludy_social.post WHERE body = 'Bài số 7' AND org_id = (SELECT org_id FROM ludy_social.post WHERE id = :'six')`, { six });
  await expect(page).toHaveURL(new RegExp(`/social/${seventh?.id ?? 'missing'}$`));

  // At phone width the month and the day's list fit the screen: the day shows dots, not chips (#3655), and a tap on them opens the list.
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(`/${slug}/social?tab=calendar`);
  await cell.scrollIntoViewIfNeeded();
  const inside = (box: { x: number; width: number } | null) => box !== null && box.x >= 0 && box.x + box.width <= 360;
  expect(inside(await cell.locator('xpath=..').boundingBox())).toBe(true);
  await expect(cell.getByTestId('calendar-chip').first()).toBeHidden();
  const dots = cell.getByTestId('calendar-day-dots');
  expect(inside(await dots.boundingBox())).toBe(true);
  await dots.click();
  await expect(dialog).toBeVisible();
  expect(inside(await dialog.boundingBox())).toBe(true);
  await dialog.getByRole('button', { name: 'Đóng' }).click();
  await expect(dialog).toBeHidden();

  // A drag moves every channel of the chip at once; a drop while that move still runs is said, not lost (#1044).
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/${slug}/social?tab=calendar`);
  const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date(Date.now() + 86_400_000));
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/rpc/social/posts/update', async (route) => {
    await held;
    await route.continue();
  });
  await cell.scrollIntoViewIfNeeded();
  await sixChip.dragTo(page.locator(`[data-day="${tomorrow}"]`));
  await cell.getByTestId('calendar-chip').filter({ hasText: 'Bài số 2' }).dragTo(page.locator(`[data-day="${tomorrow}"]`));
  await expect(page.getByText('Đang dời một bài, hãy chờ xong rồi kéo tiếp.')).toBeVisible();
  release();
  await expect(page.getByText(/^Đã dời 6 kênh sang/)).toBeVisible();
  await page.unroute('**/api/rpc/social/posts/update');
  expect(planned('Bài sáu kênh')).toBe(`${tomorrow} 08:00`);
  expect(planned('Bài số 2')).toBe(`${day} 09:00`);
  await expect(page.locator(`[data-day="${tomorrow}"]`).getByTestId('calendar-chip').filter({ hasText: 'Bài sáu kênh' })).toHaveAttribute('data-channels', '6');
});

test('makes a client report link without the best posts and the audience, which the server never sends (#1259)', async ({ page, browser }) => {
  await signInNewUser(page, newEmail('social-sections'));
  await createOrg(page, 'Công ty Phần Báo Cáo');
  const channel = 'Trang Phần Báo Cáo';
  const body = 'Bài không được lộ trong báo cáo';
  const postId = await publishOnSandbox(page, channel, body);
  exec(
    `INSERT INTO ludy_social.metric_snapshot (org_id, variant_id, capture_key, metrics)
     SELECT v.org_id, v.id, 'e2e-sections', '{"reach": 4321, "reactions": 21}'::jsonb FROM ludy_social.post_variant v WHERE v.post_id = :'post'`,
    { post: postId },
  );
  exec(
    `INSERT INTO ludy_social.account_snapshot (org_id, channel_connection_id, captured_on, followers, audience)
     SELECT c.org_id, c.id, (now() AT TIME ZONE 'UTC')::date, 100, '{"age": [{"key": "18-24", "count": 60}], "gender": [], "cities": [{"key": "Hanoi, Hanoi", "count": 40}], "countries": []}'::jsonb
       FROM ludy_kernel.channel_connection c WHERE c.display_name = :'channel'
     ON CONFLICT DO NOTHING`,
    { channel },
  );
  // The figures and the report tools are in Reports > Bài đăng (#3658).
  await page.goto(`/${new URL(page.url()).pathname.split('/')[1]}/reports?area=posts`);
  const panel = page.getByTestId('reports-posts');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date());
  await panel.getByLabel('Từ ngày', { exact: true }).fill(today);
  await panel.getByLabel('Đến ngày', { exact: true }).fill(today);
  await panel.getByLabel('Tên báo cáo').fill('Báo cáo rút gọn');
  // Untick the best posts and the audience; move the channels above the totals.
  const sections = panel.getByRole('group', { name: 'Các phần của báo cáo' });
  await sections.getByRole('checkbox', { name: 'Bài nổi bật', exact: true }).click();
  await sections.getByRole('checkbox', { name: 'Người theo dõi kênh', exact: true }).click();
  await expect(sections.getByLabel('Số bài nổi bật')).toHaveCount(0);
  await sections.getByRole('button', { name: 'Đưa phần Số liệu từng kênh lên' }).click();
  await sections.getByRole('button', { name: 'Đưa phần Số liệu từng kênh lên' }).click();
  await panel.getByRole('button', { name: 'Tạo liên kết báo cáo' }).click();
  const link = await panel.getByLabel('Liên kết báo cáo').inputValue();
  await expect(panel.getByText('8 phần đã chọn')).toBeVisible();
  const guest = await browser.newContext({ timezoneId: TIME_ZONE });
  try {
    const client = await guest.newPage();
    const answer = client.waitForResponse((r) => r.url().endsWith('/api/report/view'));
    await client.goto(link);
    const json = (await (await answer).json()) as Record<string, unknown>;
    // Not sent at all, not merely hidden.
    expect(json.top).toBeNull();
    expect(json.audience).toBeNull();
    expect(JSON.stringify(json)).not.toContain(body);
    expect(JSON.stringify(json)).not.toContain('Hanoi');
    await expect(client.getByRole('heading', { name: 'Báo cáo rút gọn' })).toBeVisible();
    await expect(client.getByRole('row').filter({ hasText: channel })).toContainText('4.321');
    const totals = client.locator('[data-slot="card"]').filter({ hasText: 'Người tiếp cận', hasNot: client.locator('table') }).first();
    await expect(totals).toContainText('4.321');
    await expect(client.getByRole('heading', { name: 'Bài nổi bật' })).toHaveCount(0);
    await expect(client.getByText(body)).toHaveCount(0);
    // The channels come before the totals, as the link orders them.
    const table = await client.getByRole('heading', { name: 'Theo kênh' }).boundingBox();
    const cards = await totals.boundingBox();
    expect((table?.y ?? 0) < (cards?.y ?? 0)).toBe(true);
  } finally {
    await guest.close();
  }
});
