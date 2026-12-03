// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting proposed from the published minutes, end to end with no AI (#6186). The recorder opens a meeting whose published action item gives a day for a meeting; the card shows that day, the meeting's
// own time and length and the open items as an agenda; the recorder edits the time and adds it, and exactly one `manual` block lands on their own calendar; a second click adds none; a meeting with no such
// item shows no card. The meeting and its items are written straight to the database (the stack has no model and the screens that write them are covered elsewhere). Its own user, created confirmed.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

// A meeting of the org's owner, 09:00 in Vietnam three days ago, an hour long, readable by the whole org.
function meeting(slug: string, id: string, title: string): void {
  exec(
    `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
     SELECT t.org_id, :'mid'::uuid, :'title', 'vi', ((now() at time zone 'Asia/Ho_Chi_Minh')::date - 3)::timestamp at time zone 'Asia/Ho_Chi_Minh' + interval '9 hours', ((now() at time zone 'Asia/Ho_Chi_Minh')::date - 3)::timestamp at time zone 'Asia/Ho_Chi_Minh' + interval '10 hours', 3600, m.user_id, 'org', 'ready', 'told_at_start', m.user_id, now(), '1.0', current_date + 20, current_date + 365
     FROM ludy_kernel.tenant t JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner' WHERE t.slug = :'slug'`,
    { mid: id, title, slug },
  );
}
// A published action item with the day its words gave: `daysAhead` days from today in Vietnam, or none.
function item(slug: string, meetingId: string, title: string, daysAhead: number | null): void {
  exec(
    `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, when_parsed, stage, status, tainted, transcript_seconds)
     SELECT t.org_id, :'iid'::uuid, :'mid'::uuid, :'title', 'Lan', 'tuần sau', CASE WHEN :'ahead' = '' THEN NULL ELSE ((now() at time zone 'Asia/Ho_Chi_Minh')::date + (:'ahead')::int) END, 'published', 'suggested', false, 10
     FROM ludy_kernel.tenant t WHERE t.slug = :'slug'`,
    { iid: randomUUID(), mid: meetingId, title, ahead: daysAhead === null ? '' : String(daysAhead), slug },
  );
}

test('a day the minutes give for a meeting becomes one block on the recorder\'s own calendar on their click (#6186)', async ({ page }) => {
  await signInNewUser(page, newEmail('meetings-next'));
  const slug = await createOrg(page, 'Công ty Họp Tiếp');
  const id = randomUUID();
  meeting(slug, id, 'Họp giao ban tuần');
  item(slug, id, 'Họp lại với khách A', 7);
  item(slug, id, 'Gửi báo giá cho khách', 5);
  item(slug, id, 'Họp lại với khách B', null);

  await page.goto(`/o/${slug}/meetings/${id}`);
  const card = page.getByTestId('meeting-next');

  await test.step('the card shows the day from the item, the meeting\'s own time and length, and the open items as the agenda', async () => {
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByTestId('next-item')).toContainText('Họp lại với khách A');
    await expect(card.getByLabel('Giờ bắt đầu')).toHaveValue('09:00');
    await expect(card.getByLabel('Thời lượng')).toHaveValue('60');
    await expect(card.getByTestId('next-agenda')).toContainText('Gửi báo giá cho khách');
    await expect(card).toContainText('Họp tiếp: Họp giao ban tuần');
    // The only day offered is the one of the item that names a meeting and has a day.
    await expect(card.getByLabel('Ngày').locator('option')).toHaveCount(1);
  });

  await test.step('nothing is on the calendar before the click', async () => {
    const rows = sql<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.calendar_event e JOIN ludy_kernel.tenant t ON t.org_id = e.org_id WHERE t.slug = :'slug'`, { slug });
    expect(rows[0]!.n).toBe(0);
  });

  await test.step('the recorder edits the time and adds it: one manual block on their own calendar, and the card says so', async () => {
    await card.getByLabel('Giờ bắt đầu').fill('10:30');
    await card.getByRole('button', { name: 'Thêm vào lịch của tôi' }).click();
    await expect(card.getByTestId('next-state')).toContainText('Đã thêm vào lịch của bạn');
    const rows = sql<{ title: string; kind: string; status: string; start_vn: string; minutes: number; same_owner: boolean }>(
      `SELECT e.title, e.kind, e.status, to_char(e.starts_at at time zone 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD HH24:MI') AS start_vn, (extract(epoch FROM (e.ends_at - e.starts_at)) / 60)::int AS minutes,
              (e.user_id = m.recorder_user_id) AS same_owner
       FROM ludy_kernel.calendar_event e JOIN ludy_kernel.tenant t ON t.org_id = e.org_id JOIN ludy_meetings.meeting m ON m.org_id = e.org_id AND m.id = :'mid'::uuid WHERE t.slug = :'slug'`,
      { slug, mid: id },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'Họp tiếp: Họp giao ban tuần', kind: 'manual', status: 'active', minutes: 60, same_owner: true });
    expect(rows[0]!.start_vn.endsWith('10:30')).toBe(true);
  });

  await test.step('a second click adds no second block, and a reload says the day is on the calendar', async () => {
    await card.getByRole('button', { name: 'Thêm vào lịch của tôi' }).click();
    await expect(card.getByTestId('next-state')).toContainText('đã có trên lịch của bạn');
    expect(sql<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.calendar_event e JOIN ludy_kernel.tenant t ON t.org_id = e.org_id WHERE t.slug = :'slug'`, { slug })[0]!.n).toBe(1);
    await page.reload();
    await expect(page.getByTestId('meeting-next').getByTestId('next-state')).toContainText('đã có một khung giờ trên lịch');
  });

  await test.step('a meeting whose items give no day for a meeting shows no card', async () => {
    const other = randomUUID();
    meeting(slug, other, 'Họp không có ngày tiếp');
    item(slug, other, 'Họp lại với khách C', null);
    item(slug, other, 'Gặp khó khăn với nhà cung cấp', 6);
    // The card's answer must have come back before its absence means anything.
    const answered = page.waitForResponse((r) => /meetings\/next\/status/.test(r.url()), { timeout: 30_000 });
    await page.goto(`/o/${slug}/meetings/${other}`);
    expect((await answered).ok()).toBe(true);
    await expect(page.getByTestId('meeting-results')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('meeting-next')).toHaveCount(0);
  });
});
