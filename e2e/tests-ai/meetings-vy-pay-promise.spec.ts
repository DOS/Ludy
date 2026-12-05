// SPDX-License-Identifier: AGPL-3.0-only
// Promise-to-pay Step 2 (#6098, #6559) against the fake model:
// - when published minutes hold a relative date ("thứ sáu tuần sau") that Step 1 leaves to Vy, the Vy card renders with zero runs and zero pause before click;
// - clicking asks Vy once (meetings.pay_promise), shows the grounded proposal and cited line, and still keeps paused_until untouched until the recorder explicitly clicks apply;
// - clicking apply sets finance.customer_collection.paused_until to the expected ISO date;
// - an out-of-range proposal ([fake:bad]) is rejected by code checks and shown as unchecked.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { SCENARIO_TOKENS } from '../fake-model/fixtures.ts';
import { exec, sql } from '../lib/db.ts';
import { publishOutcome, runsOf, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function seedOverdueCustomer(slug: string, name: string, invoiceNo: string): string {
  const partyId = sql<{ id: string }>(
    `INSERT INTO ludy_kernel.party (org_id, name, kind)
     SELECT org_id, :'name', 'organization' FROM ludy_kernel.tenant WHERE slug = :'slug'
     RETURNING id`,
    { slug, name },
  )[0]?.id as string;
  const docId = randomUUID();
  const entryId = randomUUID();
  exec(
    `WITH ctx AS (
       SELECT t.org_id, l.id AS legal_entity_id, ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 60) AS inv_date
         FROM ludy_kernel.tenant t
         JOIN ludy_kernel.legal_entity l ON l.org_id = t.org_id AND l.is_default
        WHERE t.slug = :'slug'
     )
     INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
     SELECT org_id, :'doc'::uuid, :'party'::uuid, 'C26TAA', :'inv', inv_date, 'VND', 2000000, 0, 2000000, 'sale', legal_entity_id FROM ctx`,
    { slug, doc: docId, party: partyId, inv: invoiceNo },
  );
  exec(
    `WITH ctx AS (
       SELECT t.org_id, l.id AS legal_entity_id, ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 60) AS inv_date
         FROM ludy_kernel.tenant t
         JOIN ludy_kernel.legal_entity l ON l.org_id = t.org_id AND l.is_default
        WHERE t.slug = :'slug'
     )
     INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
     SELECT org_id, :'entry'::uuid, inv_date, 'HĐ bán ' || :'inv', 'finance.purchase_document', :'doc'::uuid, legal_entity_id FROM ctx`,
    { slug, entry: entryId, doc: docId, inv: invoiceNo },
  );
  exec(
    `WITH ctx AS (
       SELECT t.org_id, l.id AS legal_entity_id
         FROM ludy_kernel.tenant t
         JOIN ludy_kernel.legal_entity l ON l.org_id = t.org_id AND l.is_default
        WHERE t.slug = :'slug'
     )
     INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
     SELECT org_id, :'entry'::uuid, 1, '131', 2000000, 0, :'party'::uuid, legal_entity_id FROM ctx
     UNION ALL
     SELECT org_id, :'entry'::uuid, 2, '511', 0, 2000000, NULL, legal_entity_id FROM ctx`,
    { slug, entry: entryId, party: partyId },
  );
  return partyId;
}

function linkMeetingToParty(meetingId: string, partyId: string): void {
  exec(
    `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by)
     SELECT m.org_id, gen_random_uuid(), m.id, :'party'::uuid, m.recorder_user_id
       FROM ludy_meetings.meeting m WHERE m.id = :'meeting'::uuid`,
    { meeting: meetingId, party: partyId },
  );
}

function expectedNextFridayIso(): string {
  const vnToday = sql<{ day: string }>(`SELECT pg_catalog.to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS day`)[0]?.day as string;
  const dow = new Date(`${vnToday}T12:00:00Z`).getUTCDay();
  const [y, m, d] = vnToday.split('-').map(Number);
  const monday = new Date(Date.UTC(y as number, (m as number) - 1, (d as number) - ((dow + 6) % 7) + 11));
  return monday.toISOString().slice(0, 10);
}

const pausedUntilOf = (partyId: string): string | null =>
  sql<{ paused_until: string | null }>(`SELECT paused_until::text FROM ludy_finance.customer_collection WHERE party_id = :'party'::uuid`, { party: partyId })[0]?.paused_until ?? null;

test('pay-promise Step 2: Vy resolves relative date into human pause confirmation, and rejects out-of-range dates (#6098)', async ({ page }) => {
  test.setTimeout(180_000);
  const email = newEmail('meetings-pay-promise');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Hẹn Thanh Toán');

  const partyId = seedOverdueCustomer(slug, 'Công ty Khách Nợ A', '0000101');
  const goodMeeting = seedMeeting(slug, email, 'Họp công nợ thứ sáu tuần sau');
  publishOutcome(goodMeeting, ['Khách hẹn thanh toán vào thứ sáu tuần sau.'], []);
  linkMeetingToParty(goodMeeting, partyId);

  const badMeeting = seedMeeting(slug, email, 'Họp công nợ sai ngày');
  publishOutcome(badMeeting, [`Khách hẹn thanh toán vào thứ sáu tuần sau ${SCENARIO_TOKENS.bad}`], []);
  linkMeetingToParty(badMeeting, partyId);

  const expectedIso = expectedNextFridayIso();
  const expectedDisplay = expectedIso.split('-').reverse().join('/');

  await test.step('opening the meeting shows the Vy trigger card with zero runs and no collection pause', async () => {
    await page.goto(`/o/${slug}/meetings/${goodMeeting}`);
    await expect(page.getByTestId('meeting-pay-promise-vy-card')).toBeVisible();
    await expect(page.getByTestId('meeting-pay-promise-vy')).toHaveText('Nhờ Vy kiểm tra hẹn thanh toán');
    await expect(page.getByTestId('meeting-pay-promise')).toHaveCount(0);
    expect(runsOf(slug, 'meetings.pay_promise')).toBe(0);
    expect(pausedUntilOf(partyId)).toBeNull();
  });

  await test.step('clicking asks Vy once and shows the grounded proposal without writing paused_until yet', async () => {
    await page.getByTestId('meeting-pay-promise-vy').click();
    const card = page.getByTestId('meeting-pay-promise');
    await expect(card).toBeVisible();
    await expect(card.getByTestId('meeting-pay-promise-cited')).toContainText('Khách hẹn thanh toán vào thứ sáu tuần sau.');
    await expect(card.getByTestId('meeting-pay-promise-apply')).toContainText(`Tạm dừng nhắc đến ngày ${expectedDisplay}`);
    expect(runsOf(slug, 'meetings.pay_promise')).toBe(1);
    expect(pausedUntilOf(partyId)).toBeNull();
  });

  await test.step('human clicks confirm to pause customer collection until the promised date', async () => {
    await page.getByTestId('meeting-pay-promise-apply').click();
    await expect(page.getByTestId('meeting-pay-promise-saved')).toContainText(`Đã tạm dừng nhắc thu nợ cho Công ty Khách Nợ A đến ngày ${expectedDisplay}.`);
    expect(pausedUntilOf(partyId)).toBe(expectedIso);
  });

  await test.step('an out-of-range date from Vy ([fake:bad]) is refused by code checks and offers no pause button', async () => {
    await page.goto(`/o/${slug}/meetings/${badMeeting}`);
    await page.getByTestId('meeting-pay-promise-vy').click();
    await expect(page.getByTestId('meeting-pay-promise-vy-none')).toContainText('Vy chưa kiểm tra được: đề xuất không qua được bước xác minh ngày, nên chưa thể dùng.');
    await expect(page.getByTestId('meeting-pay-promise-apply')).toHaveCount(0);
    expect(runsOf(slug, 'meetings.pay_promise')).toBe(2);
  });
});
