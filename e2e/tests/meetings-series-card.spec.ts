// SPDX-License-Identifier: AGPL-3.0-only
// The series card on a meeting's page end to end (Meetings #3542, #8908): the recorder says this meeting follows an earlier one they recorded, and the card "Việc còn dở từ buổi trước" then lists the items of that
// earlier meeting that are still open, "chưa giao" for the ones nobody accepted. One click carries an item into the recorder's own notes, once, and the line is there in the stored notes. Leaving the series takes the card
// away and clears the series of this meeting. No AI is involved. The two meetings, the published minutes and their items are written straight to the database (the screens that write them are covered elsewhere); the
// assertions read the stored rows back. Its own user and org.
import { expect, test } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const QUOTE = 'Gửi báo giá cho khách Hòa Phát';
const DEBT = 'Đối chiếu công nợ tháng này';

test('the recorder puts a meeting in a series, sees the still-open items of the earlier meeting, carries one into their notes, and leaves the series (#3542)', async ({ page }) => {
  test.setTimeout(120_000);
  const email = newEmail('meetings-series-card');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Chuỗi Cuộc Họp');

  const earlier = seedMeeting(slug, email, 'Họp giao ban tuần trước', { daysAgo: 7 });
  publishOutcome(earlier, ['Giữ giá bán hiện tại'], [QUOTE, DEBT]);
  const later = seedMeeting(slug, email, 'Họp giao ban tuần này', { daysAgo: 0 });
  const seriesOf = () =>
    sql<{ series_id: string | null }>(`SELECT series_id FROM ludy_meetings.meeting WHERE id = :'id'::uuid`, { id: later })[0]?.series_id ?? null;
  expect(seriesOf()).toBeNull();

  await page.goto(`/${slug}/meetings/${later}`);
  // The card is in the follow-up tab of the meeting page, which is mounted but hidden until the tab is chosen.
  await page.getByTestId('meeting-detail-tab-followup').click();
  const card = page.getByTestId('meeting-series');
  const items = card.getByTestId('series-item');

  await test.step('before any series the recorder is offered the earlier meeting they recorded, and no card of open items shows', async () => {
    const follow = card.getByTestId('series-follow');
    await expect(follow).toBeVisible({ timeout: 30_000 });
    await expect(card.getByTestId('series-open-items')).toHaveCount(0);
    await follow.getByLabel('Buổi này nối tiếp buổi trước').selectOption(earlier);
    await follow.getByRole('button', { name: 'Nối tiếp' }).click();
  });

  await test.step('the card lists the open items of the earlier meeting, each marked as not given to anyone, and the meeting is in a series', async () => {
    const open = card.getByTestId('series-open-items');
    await expect(open).toBeVisible();
    await expect(open).toContainText('Việc còn dở từ buổi trước');
    await expect(open).toContainText('Họp giao ban tuần trước');
    await expect(items).toHaveCount(2);
    await expect(items.filter({ hasText: QUOTE })).toHaveCount(1);
    await expect(items.filter({ hasText: DEBT })).toHaveCount(1);
    await expect(items.first()).toContainText('Chưa giao');
    await expect(card.getByTestId('series-leave')).toBeVisible();
    await expect.poll(seriesOf).not.toBeNull();
    const [both] = sql<{ n: number }>(
      `SELECT count(DISTINCT series_id)::int AS n FROM ludy_meetings.meeting WHERE id IN (:'a'::uuid, :'b'::uuid) AND series_id IS NOT NULL`,
      { a: earlier, b: later },
    );
    expect(both?.n).toBe(1);
  });

  await test.step('one click carries an item into the recorder\'s notes, and the line is in the stored notes', async () => {
    const quote = items.filter({ hasText: QUOTE });
    await quote.getByRole('button', { name: 'Đưa vào ghi chú' }).click();
    await expect(quote).toContainText('Đã đưa vào ghi chú');
    await expect(quote.getByRole('button', { name: 'Đưa vào ghi chú' })).toHaveCount(0);
    await expect
      .poll(() => sql<{ body: string }>(`SELECT body FROM ludy_meetings.meeting_note WHERE meeting_id = :'id'::uuid`, { id: later }).map((n) => n.body).join('\n'))
      .toContain(QUOTE);
    // The other item was not carried.
    expect(sql<{ body: string }>(`SELECT body FROM ludy_meetings.meeting_note WHERE meeting_id = :'id'::uuid`, { id: later }).map((n) => n.body).join('\n')).not.toContain(DEBT);
  });

  await test.step('leaving the series takes the card away and clears the series of this meeting', async () => {
    await card.getByTestId('series-leave').getByRole('button', { name: 'Bỏ khỏi chuỗi' }).click();
    await expect(card.getByTestId('series-open-items')).toHaveCount(0);
    await expect(card.getByTestId('series-follow')).toBeVisible();
    await expect.poll(seriesOf).toBeNull();
  });
});
