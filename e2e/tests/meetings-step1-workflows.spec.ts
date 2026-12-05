// SPDX-License-Identifier: AGPL-3.0-only
// Non-AI Step 1 Meetings E2E workflows against the real PostgreSQL stack:
// 1. Promise-to-pay pause proposal (#6098/#6275): MeetingResults -> MeetingPayPromise party selection, pause mutation, and DB terms_days preservation.
// 2. Follow-up replies Step 1 (#6102): verified vs unverified inbound email replies, count summary, and deep link into /o/$slug/social/inbox?c=<thread>.
// 3. Supplier brief (#6298/#6320): AI-off deterministic payable totals, 5-currency cap + omittedCurrencyCount overflow badge, and /vendors link on /o/$slug/meetings/$id.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function vnDay(offsetDays: number): string {
  return new Date(Date.now() + 7 * 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

test('MeetingPayPromise selects overdue customer, pauses collection reminders, and preserves custom termsDays in DB (#6098/#6275)', async ({ page }) => {
  const email = newEmail('meetings-pay-promise');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Hẹn Thanh Toán');

  const promiseDay = vnDay(10);
  const earlierPauseDay = vnDay(3);
  const meetingId = seedMeeting(slug, email, 'Họp công nợ khách hàng');
  const partyA = randomUUID();
  const partyB = randomUUID();
  const decisionLine = `Khách hẹn thanh toán vào ${promiseDay}`;

  exec(
    `WITH o AS (
       SELECT t.org_id, u.id AS user_id, le.id AS entity_id
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.user_account u ON lower(u.email) = lower(:'email')
       JOIN ludy_kernel.legal_entity le ON le.org_id = t.org_id AND le.is_default
       WHERE t.slug = :'slug'
       LIMIT 1
     ),
     pa AS (
       INSERT INTO ludy_kernel.party (org_id, id, name, kind)
       SELECT org_id, :'partyA'::uuid, 'Công ty Hoa Mai', 'organization' FROM o RETURNING org_id, id
     ),
     pb AS (
       INSERT INTO ludy_kernel.party (org_id, id, name, kind)
       SELECT org_id, :'partyB'::uuid, 'Công ty Thành Đạt', 'organization' FROM o RETURNING org_id, id
     ),
     docA AS (
       INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
       SELECT o.org_id, gen_random_uuid(), pa.id, 'C26TAA', 'HD-101', (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 60, 'VND', 3500000, 0, 3500000, 'sale', o.entity_id
       FROM o JOIN pa USING (org_id) RETURNING org_id, id, party_id, invoice_date, legal_entity_id
     ),
     docB AS (
       INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
       SELECT o.org_id, gen_random_uuid(), pb.id, 'C26TAA', 'HD-102', (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 60, 'VND', 1500000, 0, 1500000, 'sale', o.entity_id
       FROM o JOIN pb USING (org_id) RETURNING org_id, id, party_id, invoice_date, legal_entity_id
     ),
     entA AS (
       INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
       SELECT org_id, gen_random_uuid(), invoice_date, 'HĐ bán HD-101', 'finance.purchase_document', id, legal_entity_id FROM docA RETURNING org_id, id, legal_entity_id
     ),
     entB AS (
       INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
       SELECT org_id, gen_random_uuid(), invoice_date, 'HĐ bán HD-102', 'finance.purchase_document', id, legal_entity_id FROM docB RETURNING org_id, id, legal_entity_id
     ),
     linesA AS (
       INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
       SELECT entA.org_id, entA.id, l.line_no, l.account_code, l.debit, l.credit, CASE WHEN l.line_no = 1 THEN docA.party_id ELSE NULL END, entA.legal_entity_id
       FROM entA JOIN docA USING (org_id)
       CROSS JOIN (VALUES (1, '131', 3500000, 0), (2, '511', 0, 3500000)) AS l(line_no, account_code, debit, credit)
     ),
     linesB AS (
       INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
       SELECT entB.org_id, entB.id, l.line_no, l.account_code, l.debit, l.credit, CASE WHEN l.line_no = 1 THEN docB.party_id ELSE NULL END, entB.legal_entity_id
       FROM entB JOIN docB USING (org_id)
       CROSS JOIN (VALUES (1, '131', 1500000, 0), (2, '511', 0, 1500000)) AS l(line_no, account_code, debit, credit)
     ),
     coll AS (
       INSERT INTO ludy_finance.customer_collection (org_id, party_id, terms_days, paused_until, set_by)
       SELECT o.org_id, pa.id, 45, :'earlier'::date, o.user_id FROM o JOIN pa USING (org_id)
     ),
     links AS (
       INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by)
       SELECT o.org_id, gen_random_uuid(), :'mid'::uuid, v.pid, o.user_id
       FROM o, (VALUES (:'partyA'::uuid), (:'partyB'::uuid)) AS v(pid)
     )
     INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
     SELECT o.org_id, :'mid'::uuid, 'Tóm tắt công nợ', :'decisions'::jsonb, 'manual', 'published', false FROM o`,
    {
      slug,
      email,
      mid: meetingId,
      partyA,
      partyB,
      earlier: earlierPauseDay,
      decisions: JSON.stringify([decisionLine]),
    },
  );

  await page.goto(`/o/${slug}/meetings/${meetingId}`);
  const card = page.getByTestId('meeting-pay-promise');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card.getByTestId('meeting-pay-promise-cited')).toContainText(decisionLine);
  const applyBtn = card.getByTestId('meeting-pay-promise-apply');
  await expect(applyBtn).toBeDisabled();

  await card.getByTestId('meeting-pay-promise-party').selectOption(partyA);
  await expect(applyBtn).toBeEnabled();
  await applyBtn.click();

  await expect(card.getByTestId('meeting-pay-promise-saved')).toContainText('Đã tạm dừng nhắc thu nợ cho Công ty Hoa Mai đến ngày');

  const stored = sql<{ terms_days: number | null; paused_until: string | null }>(
    `SELECT terms_days, paused_until::text AS paused_until
       FROM ludy_finance.customer_collection
      WHERE party_id = :'pid'::uuid`,
    { pid: partyA },
  );
  expect(stored).toEqual([{ terms_days: 45, paused_until: promiseDay }]);

  const untouched = sql<{ party_id: string }>(
    `SELECT party_id FROM ludy_finance.customer_collection WHERE party_id = :'pid'::uuid`,
    { pid: partyB },
  );
  expect(untouched).toHaveLength(0);

  await page.reload();
  const reloadedCard = page.getByTestId('meeting-pay-promise');
  await expect(reloadedCard).toBeVisible();
  await reloadedCard.getByTestId('meeting-pay-promise-party').selectOption(partyA);
  await expect(reloadedCard.getByTestId('meeting-pay-promise-already-paused')).toBeVisible();
  await expect(reloadedCard.getByTestId('meeting-pay-promise-apply')).toBeDisabled();
});

test('MeetingFollowupReplies shows verified vs unverified replies and links to Social Inbox thread (#6102)', async ({ page }) => {
  const email = newEmail('meetings-followup-replies');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Phản Hồi Thư');
  const meetingId = seedMeeting(slug, email, 'Họp gửi thư cảm ơn');

  const verifiedConvId = randomUUID();
  const unverifiedConvId = randomUUID();
  const msgId1 = `<fu-verified-${randomUUID()}@ludy.test>`;
  const msgId2 = `<fu-unverified-${randomUUID()}@ludy.test>`;
  const msgId3 = `<fu-pending-${randomUUID()}@ludy.test>`;

  exec(
    `WITH o AS (
       SELECT t.org_id, m.user_id AS owner_id
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner'
       WHERE t.slug = :'slug'
       LIMIT 1
     ),
     m1 AS (
       INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at)
       SELECT org_id, 'transactional', 'meetings.followup', :'mid', 'meetings.followup', 'khach-xac-minh@example.test', repeat('a', 64), 'Biên bản họp', '{}'::jsonb, :'msgId1', 'queued', now() - interval '1 hour' FROM o RETURNING org_id, id
     ),
     m2 AS (
       INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at)
       SELECT org_id, 'transactional', 'meetings.followup', :'mid', 'meetings.followup', 'khach-chua-xac-minh@example.test', repeat('b', 64), 'Biên bản họp', '{}'::jsonb, :'msgId2', 'queued', now() - interval '1 hour' FROM o RETURNING org_id, id
     ),
     m3 AS (
       INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at)
       SELECT org_id, 'transactional', 'meetings.followup', :'mid', 'meetings.followup', 'khach-chua-tra-loi@example.test', repeat('c', 64), 'Biên bản họp', '{}'::jsonb, :'msgId3', 'queued', now() - interval '1 hour' FROM o RETURNING org_id, id
     ),
     ch AS (
       INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, connected_by)
       SELECT org_id, 'email', 'inbox', 'Email Công Ty', 'active', owner_id FROM o RETURNING org_id, id
     ),
     id1 AS (
       INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, display_name)
       SELECT org_id, 'email', 'khach-xac-minh@example.test', 'Khách Xác Minh' FROM o RETURNING org_id, id
     ),
     id2 AS (
       INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, display_name)
       SELECT org_id, 'email', 'khach-chua-xac-minh@example.test', 'Khách Chưa Xác Minh' FROM o RETURNING org_id, id
     ),
     c1 AS (
       INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, subject, status, last_seq, last_message_at, last_inbound_at)
       SELECT ch.org_id, :'conv1'::uuid, ch.id, 'email', 'em-verified-1', id1.id, 'Re: Biên bản họp', 'new', 1, now() - interval '5 minutes', now() - interval '5 minutes' FROM ch JOIN id1 USING (org_id) RETURNING org_id, channel_connection_id, id
     ),
     c2 AS (
       INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, subject, status, last_seq, last_message_at, last_inbound_at)
       SELECT ch.org_id, :'conv2'::uuid, ch.id, 'email', 'em-unverified-2', id2.id, 'Re: Biên bản họp', 'new', 1, now() - interval '5 minutes', now() - interval '5 minutes' FROM ch JOIN id2 USING (org_id) RETURNING org_id, channel_connection_id, id
     ),
     msg1 AS (
       INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, received_at, author_kind, author_identity_id, body, tainted, email_refs, sender_verified)
       SELECT c1.org_id, c1.id, c1.channel_connection_id, 'email', 1, 'in', 'in-verified-1', now() - interval '5 minutes', now() - interval '5 minutes', 'contact', id1.id, 'Bên em xác nhận đã nhận biên bản ạ.', true, ARRAY[:'msgId1'], true FROM c1 JOIN id1 USING (org_id)
     )
     INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, received_at, author_kind, author_identity_id, body, tainted, email_refs, sender_verified)
     SELECT c2.org_id, c2.id, c2.channel_connection_id, 'email', 1, 'in', 'in-unverified-2', now() - interval '5 minutes', now() - interval '5 minutes', 'contact', id2.id, 'Thư chưa xác thực DKIM.', true, ARRAY[:'msgId2'], false FROM c2 JOIN id2 USING (org_id);
     UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE source_id = :'mid' AND status = 'queued';
     UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now() - interval '55 minutes' WHERE source_id = :'mid' AND status = 'sending'`,
    {
      slug,
      mid: meetingId,
      conv1: verifiedConvId,
      conv2: unverifiedConvId,
      msgId1,
      msgId2,
      msgId3,
    },
  );

  await page.goto(`/o/${slug}/meetings/${meetingId}`);
  const panel = page.getByTestId('followup-replies');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId('followup-replies-summary')).toHaveText('1 trong 3 người nhận đã trả lời.');
  await expect(panel.getByTestId('followup-replies-unverified')).toHaveText('1 thư trả lời chưa xác minh được người gửi nên không được tính.');

  const recipients = panel.getByTestId('followup-replies-recipient');
  await expect(recipients).toHaveCount(3);
  const verifiedRow = recipients.filter({ hasText: 'khach-xac-minh@example.test' });
  await expect(verifiedRow).toContainText('Đã trả lời ngày');
  const openLink = verifiedRow.getByTestId('followup-replies-open');
  await expect(openLink).toBeVisible();

  const unverifiedRow = recipients.filter({ hasText: 'khach-chua-xac-minh@example.test' });
  await expect(unverifiedRow).toContainText('Chưa thấy trả lời');
  await expect(unverifiedRow.getByTestId('followup-replies-open')).toHaveCount(0);

  const pendingRow = recipients.filter({ hasText: 'khach-chua-tra-loi@example.test' });
  await expect(pendingRow).toContainText('Chưa thấy trả lời');

  await openLink.click();
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/social/inbox\\?c=${verifiedConvId}$`));
  await expect(page.getByTestId('conversation-thread')).toContainText('Bên em xác nhận đã nhận biên bản ạ.');
});

test('MeetingBrief shows AI-off deterministic supplier payable totals, omittedCurrencyCount badge on 6+ currencies, and vendors link (#6298/#6320)', async ({ page }) => {
  const email = newEmail('meetings-supplier-brief');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Công Nợ NCC');
  const meetingId = seedMeeting(slug, email, 'Họp thanh toán nhà cung cấp');
  const supplierId = randomUUID();

  const bills = [
    { num: 'MC-THB', day: '2026-08-15', total: '1000000', currency: 'THB', foreign: '1400' },
    { num: 'MC-USD', day: '2026-09-01', total: '2500000', currency: 'USD', foreign: '100' },
    { num: 'MC-SGD', day: '2026-09-10', total: '3500000', currency: 'SGD', foreign: '190' },
    { num: 'MC-JPY', day: '2026-09-20', total: '4500000', currency: 'JPY', foreign: '27000' },
    { num: 'MC-EUR', day: '2026-10-01', total: '5500000', currency: 'EUR', foreign: '210' },
    { num: 'MC-AUD', day: '2026-10-15', total: '6500000', currency: 'AUD', foreign: '390' },
    { num: 'MC-VND', day: '2026-11-01', total: '12000000', currency: 'VND', foreign: null },
  ];

  exec(
    `WITH o AS (
       SELECT t.org_id, u.id AS user_id, le.id AS entity_id
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.user_account u ON lower(u.email) = lower(:'email')
       JOIN ludy_kernel.legal_entity le ON le.org_id = t.org_id AND le.is_default
       WHERE t.slug = :'slug'
       LIMIT 1
     ),
     sup AS (
       INSERT INTO ludy_kernel.party (org_id, id, name, kind)
       SELECT org_id, :'sup'::uuid, 'NCC Đa Tiền Tệ', 'organization' FROM o RETURNING org_id, id
     ),
     link AS (
       INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by)
       SELECT o.org_id, gen_random_uuid(), :'mid'::uuid, sup.id, o.user_id FROM o JOIN sup USING (org_id)
     ),
     docs AS (
       INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total)
       SELECT o.org_id, gen_random_uuid(), sup.id, 'K26T', b.num, b.day::date, b.currency, b.total::numeric, 0, b.total::numeric, 'purchase', o.entity_id,
              CASE WHEN b.currency <> 'VND' THEN 25000::numeric ELSE NULL END,
              CASE WHEN b.currency <> 'VND' THEN 'entered' ELSE NULL END,
              b.foreign::numeric,
              CASE WHEN b.currency <> 'VND' THEN 0::numeric ELSE NULL END,
              b.foreign::numeric
       FROM o JOIN sup USING (org_id),
       jsonb_to_recordset(:'bills'::jsonb) AS b(num text, day text, total text, currency text, "foreign" text)
       RETURNING org_id, id, party_id, invoice_number, invoice_date, total, legal_entity_id
     ),
     entries AS (
       INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
       SELECT org_id, gen_random_uuid(), invoice_date, 'Bill ' || invoice_number, 'finance.purchase_document', id, legal_entity_id
       FROM docs
       RETURNING org_id, id, source_id, legal_entity_id
     )
     INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
     SELECT e.org_id, e.id, l.line_no, l.account_code,
            CASE WHEN l.line_no = 1 THEN d.total ELSE 0 END,
            CASE WHEN l.line_no = 2 THEN d.total ELSE 0 END,
            CASE WHEN l.line_no = 2 THEN d.party_id ELSE NULL END,
            e.legal_entity_id
     FROM entries e
     JOIN docs d ON d.org_id = e.org_id AND d.id = e.source_id
     CROSS JOIN (VALUES (1, '6422'), (2, '331')) AS l(line_no, account_code)`,
    {
      slug,
      email,
      mid: meetingId,
      sup: supplierId,
      bills: JSON.stringify(bills),
    },
  );

  await page.goto(`/o/${slug}/meetings/${meetingId}`);
  const briefCard = page.getByTestId('meeting-brief');
  await expect(briefCard).toBeVisible({ timeout: 30_000 });
  // AI is off on the default stack: Vy button/section is absent while deterministic supplier brief stands.
  await expect(briefCard.getByTestId('brief-vy')).toHaveCount(0);

  const supplierSection = briefCard.getByTestId('brief-supplier');
  await expect(supplierSection).toBeVisible();
  await expect(supplierSection).toContainText('NCC Đa Tiền Tệ');
  await expect(supplierSection).toContainText('7 hóa đơn chưa trả');
  await expect(supplierSection.getByTestId('brief-supplier-omitted-currencies')).toHaveText('+2 loại tiền tệ khác');

  const vendorLink = supplierSection.getByTestId('brief-vendor-link');
  await expect(vendorLink).toBeVisible();
  await vendorLink.click();
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/vendors$`));
});
