// SPDX-License-Identifier: AGPL-3.0-only
// Follow-up replies Step 2 (#6299, #6559) against the fake model:
// - when a meeting has published action items, a sent follow-up email, and a verified inbound customer email reply in Inbox, the recorder sees followup-replies-vy-button with zero runs before click;
// - clicking runs meetings.followup_reply once, renders confirmed, disputed, and no_word badges + verbatim quote + dropped count for invalid quotes, and leaves action items read-only;
// - when all model quotes fail verbatim verification ([fake:bad]), every item falls back safely to no_word.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { SCENARIO_TOKENS } from '../fake-model/fixtures.ts';
import { exec } from '../lib/db.ts';
import { publishOutcome, runsOf, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function seedVerifiedFollowupReply(slug: string, meetingId: string, recipientEmail: string, replyBody: string): void {
  const messageIdHeader = `<fu-${randomUUID()}@ludy.test>`;
  const providerMessageId = `ses-${randomUUID().replaceAll('-', '')}`;
  const mailId = randomUUID();
  // One transaction, so the stack's mail worker never sees the row queued: it takes queued rows only, and a seeded payload that is not a valid follow-up mail would make it fail the row (failed -> sent is refused by mail_message_guard, #7273).
  // The row goes in as `sending`, a state the guard allows on insert, and is moved to `sent` before the commit makes it visible.
  exec(
    `BEGIN;
     INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
     SELECT t.org_id, :'id'::uuid, 'transactional', 'meetings.followup', :'meeting'::uuid, 'meetings.followup', :'to', repeat('c', 64), 'Biên bản cuộc họp', '{}'::jsonb, :'msg_id', 'sending'
       FROM ludy_kernel.tenant t WHERE t.slug = :'slug';
     UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now(), provider = 'ses', provider_message_id = :'pid' WHERE id = :'id'::uuid;
     COMMIT`,
    { slug, id: mailId, meeting: meetingId, to: recipientEmail, msg_id: messageIdHeader, pid: providerMessageId },
  );

  exec(
    `WITH o AS (
       SELECT t.org_id, m.user_id AS owner_id
         FROM ludy_kernel.tenant t
         JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner'
        WHERE t.slug = :'slug'
        LIMIT 1
     ),
     ch AS (
       INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, connected_by)
       SELECT org_id, 'email', 'inbox-' || :'meeting', 'Email', 'active', owner_id FROM o
       RETURNING org_id, id
     ),
     ident AS (
       INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, display_name)
       SELECT org_id, 'email', lower(:'to'), 'Khách hàng Lan' FROM o
       RETURNING org_id, id
     ),
     conv AS (
       INSERT INTO ludy_kernel.conversation (org_id, channel_connection_id, kind, external_thread_id, identity_id, status, last_seq, last_message_at, last_inbound_at)
       SELECT ch.org_id, ch.id, 'email', 'thread-' || :'meeting', ident.id, 'new', 1, now() + interval '1 minute', now() + interval '1 minute' FROM ch, ident
       RETURNING org_id, channel_connection_id, id
     )
     INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, received_at, author_kind, author_identity_id, body, email_refs, sender_verified, tainted)
     SELECT conv.org_id, conv.id, conv.channel_connection_id, 'email', 1, 'in', 'inbound-' || :'meeting', now() + interval '1 minute', now() + interval '1 minute', 'contact', ident.id, :'body', ARRAY[lower(:'msg_id')]::text[], true, true
       FROM conv, ident`,
    { slug, meeting: meetingId, to: recipientEmail, body: replyBody, msg_id: messageIdHeader },
  );
}

test('followup-replies Step 2: Vy shows confirmed, disputed, and no_word badges with verbatim quotes and safe fallback (#6299)', async ({ page }) => {
  test.setTimeout(180_000);
  const email = newEmail('meetings-followup-replies');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Đối Chiếu Thư Trả Lời');

  const goodMeeting = seedMeeting(slug, email, 'Họp theo dõi thư trả lời');
  publishOutcome(goodMeeting, ['Giữ nguyên tiến độ tuần này.'], [
    'Gửi hợp đồng bản cuối',
    'Điều chỉnh mức chiết khấu',
    'Đặt lịch đào tạo nhân sự',
  ]);
  seedVerifiedFollowupReply(
    slug,
    goodMeeting,
    'lan@mau.test',
    'Chúng tôi xác nhận gửi hợp đồng bản cuối. Phần chiết khấu cần xem lại vì mức cũ chưa đúng.',
  );

  const badMeeting = seedMeeting(slug, email, 'Họp thư trả lời trích dẫn sai');
  publishOutcome(badMeeting, ['Chốt biên bản họp.'], ['Xác nhận đơn hàng đầu tiên']);
  seedVerifiedFollowupReply(
    slug,
    badMeeting,
    'minh@mau.test',
    `Cảm ơn đã gửi biên bản ${SCENARIO_TOKENS.bad}`,
  );

  await test.step('opening the meeting shows the Vy reply-check button with zero runs before click', async () => {
    await page.goto(`/o/${slug}/meetings/${goodMeeting}`);
    const panel = page.getByTestId('followup-replies');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('followup-replies-summary')).toContainText('1 trong 1 người nhận đã trả lời.');
    await expect(panel.getByTestId('followup-replies-vy-button')).toHaveText('Nhờ Vy đối chiếu từng việc với thư trả lời');
    await expect(panel.getByTestId('followup-replies-vy-results')).toHaveCount(0);
    expect(runsOf(slug, 'meetings.followup_reply')).toBe(0);
  });

  await test.step('clicking runs Vy once and renders confirmed, disputed, and no_word badges with verbatim quotes', async () => {
    const panel = page.getByTestId('followup-replies');
    await panel.getByTestId('followup-replies-vy-button').click();

    const results = panel.getByTestId('followup-replies-vy-results');
    await expect(results).toBeVisible();
    await expect(results.getByTestId('followup-replies-vy-dropped')).toContainText('Đã bỏ qua 1 trích dẫn không khớp nguyên văn thư đã xác minh.');
    expect(runsOf(slug, 'meetings.followup_reply')).toBe(1);

    const items = results.getByTestId('followup-replies-vy-item');
    await expect(items).toHaveCount(3);

    await expect(items.nth(0)).toHaveAttribute('data-status', 'confirmed');
    await expect(items.nth(0)).toContainText('Khách xác nhận');
    await expect(items.nth(0)).toContainText('Gửi hợp đồng bản cuối');
    await expect(items.nth(0).getByTestId('followup-replies-vy-quote')).toContainText('Chúng tôi xác nhận gửi hợp đồng bản cuối.');

    await expect(items.nth(1)).toHaveAttribute('data-status', 'disputed');
    await expect(items.nth(1)).toContainText('Cần xem lại');
    await expect(items.nth(1)).toContainText('Điều chỉnh mức chiết khấu');
    await expect(items.nth(1).getByTestId('followup-replies-vy-quote')).toContainText('Phần chiết khấu cần xem lại vì mức cũ chưa đúng.');

    await expect(items.nth(2)).toHaveAttribute('data-status', 'no_word');
    await expect(items.nth(2)).toContainText('Chưa nhắc tới');
    await expect(items.nth(2)).toContainText('Đặt lịch đào tạo nhân sự');
    await expect(items.nth(2).getByTestId('followup-replies-vy-quote')).toHaveCount(0);
  });

  await test.step('when Vy returns an ungrounded quote ([fake:bad]), the item falls back safely to no_word', async () => {
    await page.goto(`/o/${slug}/meetings/${badMeeting}`);
    const panel = page.getByTestId('followup-replies');
    await panel.getByTestId('followup-replies-vy-button').click();

    const results = panel.getByTestId('followup-replies-vy-results');
    await expect(results).toBeVisible();
    await expect(results.getByTestId('followup-replies-vy-dropped')).toContainText('Đã bỏ qua 1 trích dẫn không khớp nguyên văn thư đã xác minh.');
    const items = results.getByTestId('followup-replies-vy-item');
    await expect(items).toHaveCount(1);
    await expect(items.nth(0)).toHaveAttribute('data-status', 'no_word');
    await expect(items.nth(0)).toContainText('Chưa nhắc tới');
    await expect(items.nth(0).getByTestId('followup-replies-vy-quote')).toHaveCount(0);
    expect(runsOf(slug, 'meetings.followup_reply')).toBe(2);
  });
});
