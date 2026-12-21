// SPDX-License-Identifier: AGPL-3.0-only
// The conversation core in Social (#2303), on the offline sandbox channel: a comment on a published post appears under the
// post, an owner answers it (the worker sends the reply through the sandbox and the message settles), hides it, adds a note and
// resolves it, and the comment inbox lists it as resolved. The comment itself is a demo one the owner asks the sandbox for, which
// takes the intake a platform's notice takes. Each test has its own user and org.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { connectSandboxChannel } from '../lib/social-channels.ts';
import { openApp } from '../lib/app-nav.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

// A post published to the sandbox through the screens, then due now so the worker's sweep publishes it; returns its id.
async function publishOnSandbox(page: Page, channel: string, body: string): Promise<string> {
  await openApp(page, 'Marketing');
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Bài đăng', exact: true }).click();
  await page.getByRole('link', { name: 'Kết nối kênh' }).first().click();
  await connectSandboxChannel(page, channel);
  await page.getByRole('link', { name: 'Về Bài đăng' }).click();
  await page.getByRole('link', { name: 'Soạn bài' }).first().click();
  await page.getByLabel('Nội dung chung').fill(body);
  await page.getByRole('button', { name: 'Lưu và gửi duyệt' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  await page.getByRole('button', { name: 'Duyệt để lên lịch', exact: true }).click();
  await expect(page.getByText('Lên lịch 1 kênh đã duyệt')).toBeVisible();
  await page.getByRole('button', { name: 'Lên lịch', exact: true }).click();
  const postId = new URL(page.url()).pathname.split('/').pop() ?? '';
  exec(`UPDATE ludy_social.post_variant SET scheduled_at = now() - interval '1 second' WHERE post_id = :'post'`, { post: postId });
  await expect(page.getByTestId('channel-card').filter({ hasText: channel }).getByText('Đã đăng', { exact: true })).toBeVisible({ timeout: 45_000 });
  return postId;
}

test('answers, hides, notes and resolves a comment on a published post, and the comment inbox lists it (#2303)', async ({ page }) => {
  await signInNewUser(page, newEmail('conversations-owner'));
  const slug = await createOrg(page, 'Công ty Bình Luận');
  const postId = await publishOnSandbox(page, 'Trang Bình Luận', 'Bài để khách bình luận');

  // The comments of a published post are under it; the owner asks the sandbox for a demo comment.
  const comments = page.getByTestId('post-comments');
  await comments.getByTestId('sandbox-comment-open').click();
  await comments.getByTestId('sandbox-comment-text').fill('Còn hàng không shop?');
  await comments.getByTestId('sandbox-comment-send').click();
  await expect(comments.getByTestId('conversation-item')).toHaveCount(1, { timeout: 30_000 });
  await expect(comments.getByTestId('conversation-tab-new')).toContainText('1');
  await expect(comments.getByTestId('conversation-thread').getByText('Còn hàng không shop?')).toBeVisible();

  // The answer goes out through the worker and the sandbox, and the thread waits for the customer.
  await comments.getByTestId('conversation-reply-text').fill('Dạ còn hàng ạ, bạn nhắn số điện thoại nhé.');
  await comments.getByTestId('conversation-send').click();
  await expect(comments.getByTestId('conversation-status')).toHaveText('Đang chờ');
  await expect
    .poll(() => sql<{ send_state: string }>(`SELECT m.send_state FROM ludy_kernel.conversation_message m JOIN ludy_kernel.tenant t ON t.org_id = m.org_id WHERE t.slug = :'slug' AND m.direction = 'out'`, { slug })[0]?.send_state, { timeout: 30_000 })
    .toBe('sent');
  // One call row for it, made once.
  expect(sql<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.external_call c JOIN ludy_kernel.tenant t ON t.org_id = c.org_id WHERE t.slug = :'slug' AND c.step = 'reply'`, { slug })[0]?.n).toBe('1');

  // Hide the customer's comment (the worker asks the sandbox), then an internal note in the unified composer.
  await comments.getByTestId('conversation-hide').first().click();
  await expect(comments.getByText('Đã ẩn', { exact: true })).toBeVisible({ timeout: 30_000 });
  await comments.getByTestId('conversation-composer-tab-note').click();
  await comments.getByTestId('conversation-note-text').fill('Khách quen, ưu tiên giao nhanh');
  await comments.getByTestId('conversation-note-add').click();
  await expect(comments.getByTestId('conversation-note')).toContainText('Khách quen, ưu tiên giao nhanh');

  // Resolve it; it leaves New and Pending and is in Resolved, here and in the comment inbox.
  await comments.getByTestId('conversation-resolve').click();
  await expect(comments.getByTestId('conversation-status')).toHaveText('Đã xong');
  // The comment inbox of CV1 moved into the Inbox group of the Social app (CV3, #2306): its old address opens the Inbox on the comments.
  await page.goto(`/${slug}/social/comments`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/social/inbox\\?kind=comment_thread`));
  await expect(page.getByRole('heading', { name: 'Hộp thư', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Menu chính' }).getByRole('region', { name: 'Hộp thư' }).getByRole('link', { name: 'Hội thoại' })).toBeVisible();
  // Exactly one menu item is current on the Inbox (#3582): Posts (`social`) is a prefix of the Inbox's path and is not marked.
  // (The app switcher's own CRM link opens the Inbox too, so only the menu's sections are counted.)
  await expect(page.getByRole('navigation', { name: 'Menu chính' }).locator('section a[aria-current="page"]')).toHaveCount(1);
  await expect(page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Hội thoại' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Bài đăng', exact: true })).toHaveCount(0);
  await page.getByTestId('conversation-tab-resolved').click();
  await expect(page.getByTestId('conversation-item')).toHaveCount(1);
  await expect(page.getByTestId('conversation-thread').getByText('Dạ còn hàng ạ, bạn nhắn số điện thoại nhé.')).toBeVisible();
  // The kind filter inside the unified filter popover: no private message here, so the list is empty; comments are back when restored.
  await page.getByTestId('inbox-more-filters-trigger').click();
  await page.getByTestId('inbox-kind').selectOption('direct');
  await expect(page.getByTestId('conversation-item')).toHaveCount(0);
  await page.getByTestId('inbox-kind').selectOption('comment_thread');
  await expect(page.getByTestId('conversation-item')).toHaveCount(1);
  await page.keyboard.press('Escape');
  // The contact panel: the customer is not a contact until a person makes or links one (a comment is not consent to be in a CRM).
  const panel = page.getByTestId('contact-panel');
  await expect(panel).toContainText('Chưa gắn với liên hệ nào');
  await panel.getByRole('button', { name: 'Tạo liên hệ mới' }).click();
  await panel.getByLabel('Tên liên hệ mới').fill('Chị Mai Hương');
  await panel.getByRole('button', { name: 'Tạo và gắn' }).click();
  await expect(panel.getByTestId('contact-name')).toHaveText('Chị Mai Hương');
  // Right contact panel switches cleanly between Info and Notes & Tasks tabs (#7071).
  await panel.getByTestId('contact-tab-work').click();
  await expect(panel.getByTestId('conversation-tasks')).toBeVisible();
  await panel.getByTestId('contact-tab-info').click();
  expect(sql<{ name: string }>(`SELECT p.name FROM ludy_kernel.conversation c JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id JOIN ludy_kernel.tenant t ON t.org_id = c.org_id WHERE t.slug = :'slug'`, { slug })).toEqual([{ name: 'Chị Mai Hương' }]);
  // The intent (CV3, #2306): the stack has no model, so there is no suggestion; a person applies a label, and the list shows it and filters by it via the More filters popover (#7071).
  await expect(page.getByTestId('intent-suggested')).toHaveCount(0);
  await page.getByTestId('intent-select').selectOption('complaint');
  await expect(page.getByTestId('conversation-item').getByTestId('intent-applied')).toHaveText('Phàn nàn');
  await page.getByTestId('inbox-more-filters-trigger').click();
  await page.getByTestId('inbox-intent').selectOption('spam');
  await expect(page.getByTestId('inbox-more-filters-count')).toHaveText('2');
  await expect(page.getByTestId('conversation-item')).toHaveCount(0);
  await page.getByTestId('inbox-intent').selectOption('complaint');
  await expect(page.getByTestId('conversation-item')).toHaveCount(1);
  await page.getByTestId('inbox-intent').selectOption('');
  await expect(page.getByTestId('inbox-more-filters-count')).toHaveText('1');
  await expect(page.getByTestId('conversation-item')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.getByTestId('conversation-reopen').click();
  await expect(page.getByTestId('conversation-status')).not.toHaveText('Đã xong');
  expect(postId).not.toBe('');

  // The retention (CV6, #2305): 24 months by default, an owner picks 12, and it holds after a reload.
  // It is an org setting (#3582): not on the Inbox, in Settings, and an owner finds it there.
  const inboxUrl = page.url();
  await expect(page.getByTestId('conversation-retention')).toHaveCount(0);
  await page.goto(`/${slug}/settings/apps`);
  const retention = page.getByTestId('conversation-retention-select');
  await expect(retention).toHaveValue('24');
  await retention.selectOption('12');
  // A shorter retention asks first: it deletes the older threads tonight.
  await page.getByTestId('conversation-retention-yes').click();
  await expect.poll(() => sql<{ m: string }>(`SELECT s.retention_months::text AS m FROM ludy_kernel.conversation_setting s JOIN ludy_kernel.tenant t ON t.org_id = s.org_id WHERE t.slug = :'slug'`, { slug })[0]?.m).toBe('12');
  await page.reload();
  await expect(page.getByTestId('conversation-retention-select')).toHaveValue('12');
  await page.goto(inboxUrl);
  // The reopened thread waits for the customer, in Pending.
  await page.getByTestId('conversation-tab-pending').click();
  // Erasing the customer is a personal-data action (#3635): not in the thread's working row or in a comment bubble, but in the contact panel's own
  // "Dữ liệu cá nhân" section, behind a modal that names what is lost and what stays. Esc and "Giữ lại" leave everything as it was.
  const thread = page.getByTestId('conversation-thread');
  await expect(thread).toBeVisible();
  await expect(thread.getByTestId('conversation-erase-open')).toHaveCount(0);
  await expect(thread.getByTestId('conversation-message-erase-open')).toHaveCount(0);
  const personalData = page.getByTestId('contact-panel').getByTestId('conversation-personal-data');
  await expect(personalData).toContainText('Dữ liệu cá nhân');
  await personalData.getByTestId('conversation-erase-open').click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText(/Xóa dữ liệu hội thoại của .+\?/);
  await expect(confirm).toContainText('Liên hệ trong CRM, việc đã giao và báo giá được giữ nguyên');
  await expect(confirm).toContainText('Không khôi phục được');
  await expect(confirm).toContainText(/Xóa vĩnh viễn \d+ hội thoại/);
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await personalData.getByTestId('conversation-erase-open').click();
  await confirm.getByRole('button', { name: 'Giữ lại' }).click();
  await expect(confirm).toBeHidden();
  await expect(thread).toBeVisible();

  // The contact's detail page (#2333, #10565): opening Chị Mai Hương on the Contacts screen shows the linked conversation (channel, kind, status)
  // without the message body, and clicking the channel link opens the Inbox on that thread.
  await page.goto(`/${slug}/contacts`);
  await page.getByRole('link', { name: 'Mở Chị Mai Hương' }).click();
  const detailPage = page.getByTestId('contact-detail-page');
  await expect(detailPage).toBeVisible();
  await detailPage.getByTestId('party-tab-calls').click();
  const contactConvs = detailPage.getByTestId('contact-conversations');
  await expect(contactConvs).toContainText('Trang Bình Luận');
  await expect(contactConvs).toContainText('Bình luận');
  await expect(contactConvs).toContainText('Đang chờ');
  await expect(contactConvs).not.toContainText('Còn hàng không shop?');
  await contactConvs.getByRole('link', { name: 'Trang Bình Luận' }).click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/social/inbox\\?c=[0-9a-f-]{36}`));
  await expect(page.getByTestId('conversation-thread').getByText('Dạ còn hàng ạ, bạn nhắn số điện thoại nhé.')).toBeVisible();
});

test('a saved reply with the contact-name placeholder shows the contact name in the reply box before Send, and Send refuses a body that still holds it (#3102)', async ({ page }) => {
  await signInNewUser(page, newEmail('conversations-name'));
  const slug = await createOrg(page, 'Công ty Tên Khách');
  await publishOnSandbox(page, 'Trang Tên Khách', 'Bài để khách hỏi');
  const comments = page.getByTestId('post-comments');
  await comments.getByTestId('sandbox-comment-open').click();
  await comments.getByTestId('sandbox-comment-text').fill('Còn hàng không shop?');
  await comments.getByTestId('sandbox-comment-send').click();
  await expect(comments.getByTestId('conversation-item')).toHaveCount(1, { timeout: 30_000 });

  // The org's saved reply, with the placeholder, answering the words "còn hàng".
  exec(`INSERT INTO ludy_kernel.saved_reply (org_id, title, body, keywords) SELECT t.org_id, 'Chào khách', 'Chào {tên}, shop còn hàng ạ.', ARRAY['còn hàng'] FROM ludy_kernel.tenant t WHERE t.slug = :'slug'`, { slug });

  // The Inbox: link the customer to a contact so the thread has a name, then pick the saved reply.
  await page.goto(`/${slug}/social/inbox?kind=comment_thread`);
  await page.getByTestId('conversation-tab-new').click();
  await page.getByTestId('conversation-item').first().click();
  const panel = page.getByTestId('contact-panel');
  await panel.getByRole('button', { name: 'Tạo liên hệ mới' }).click();
  await panel.getByLabel('Tên liên hệ mới').fill('Chị Mai Hương');
  await panel.getByRole('button', { name: 'Tạo và gắn' }).click();
  await expect(panel.getByTestId('contact-name')).toHaveText('Chị Mai Hương');

  // The name is in the box, not the braces, so the person reads the final text before pressing Send.
  const box = page.getByTestId('conversation-reply-text');
  await page.getByTestId('conversation-suggestion').filter({ hasText: 'Chào khách' }).click();
  await expect(box).toHaveValue('Chào Chị Mai Hương, shop còn hàng ạ.');

  // A body that still holds the placeholder is refused by the command, whatever the box did: nothing is sent and the box keeps the text.
  await box.fill('Chào {tên}, shop còn hàng ạ.');
  await page.getByTestId('conversation-send').click();
  // The screen shows the kernel's own Vietnamese message for this code.
  await expect(page.getByText('Câu trả lời còn chỗ trống {tên} chưa điền')).toBeVisible();
  expect(sql<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.conversation_message m JOIN ludy_kernel.tenant t ON t.org_id = m.org_id WHERE t.slug = :'slug' AND m.direction = 'out'`, { slug })[0]?.n).toBe('0');
  await expect(box).toHaveValue('Chào {tên}, shop còn hàng ạ.');
});

test('an Inbox with no channel connected says so and offers to connect one, instead of "no new conversations" (#3638)', async ({ page }) => {
  await signInNewUser(page, newEmail('inbox-no-channels'));
  const slug = await createOrg(page, 'Công ty Chưa Kênh');
  await page.goto(`/${slug}/social/inbox`);
  const empty = page.getByTestId('inbox-no-channels');
  await expect(empty).toBeVisible();
  await expect(empty).toContainText('Chưa kết nối kênh nào');
  await expect(page.getByTestId('inbox-list-empty')).toHaveCount(0);
  // The Inbox passes axe (WCAG 2.2 AA, serious and critical) at desktop and phone width, and the action is a 44 px target on the phone.
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(empty).toBeVisible();
    const scan = await new AxeBuilder({ page }).include('[data-testid="inbox"]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    const bad = scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${width}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
    expect(bad).toEqual([]);
  }
  const box = await page.getByTestId('inbox-connect-channel').boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  await page.getByTestId('inbox-connect-channel').click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/social/channels`));
});
