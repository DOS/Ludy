// SPDX-License-Identifier: AGPL-3.0-only
// Batch speaker renaming on a draft transcript end to end (Meetings #6565, #8908): the recorder opens a meeting whose draft lines name the speakers "Người nói 1" and "Người nói 2", renames one of them
// for all its lines at once, and merges the other onto the name just given only after confirming the merge. The lines, their times and their text are written straight to the database (the recorder and the
// speech to text have their own specs); the assertions read the stored lines back, so a click that did nothing, or merged without asking, fails here. Its own user and org.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const LINES = [
  { from_s: 0, to_s: 9, who: 'Người nói 1', said: 'Chào mọi người, mình bắt đầu họp nhé' },
  { from_s: 10, to_s: 19, who: 'Người nói 2', said: 'Em xin báo cáo doanh số tuần này' },
  { from_s: 20, to_s: 29, who: 'Người nói 1', said: 'Doanh số tăng so với tuần trước' },
  { from_s: 30, to_s: 39, who: 'Người nói 2', said: 'Em sẽ gửi bảng số liệu sau buổi họp' },
  { from_s: 40, to_s: 49, who: 'Người nói 1', said: 'Cảm ơn mọi người, hẹn tuần sau' },
];

test('the recorder renames a draft speaker on all its lines at once, and merges two speakers only after confirming (#6565)', async ({ page }) => {
  test.setTimeout(120_000);
  const email = newEmail('meetings-speaker-rename');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Đổi Tên Người Nói');

  exec(
    `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
     SELECT t.org_id, gen_random_uuid(), 'Họp đổi tên người nói', 'vi', now(), now() + interval '30 minutes', 1800, u.id, 'attendees', 'ready', 'told_at_start', u.id, now(), '1.0', current_date + 30, current_date + 365
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email },
  );
  const meetingId = (sql<{ id: string }>(`SELECT m.id FROM ludy_meetings.meeting m JOIN ludy_kernel.tenant t ON t.org_id = m.org_id WHERE t.slug = :'slug'`, { slug })[0] as { id: string }).id;
  exec(
    `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
     SELECT m.org_id, m.id, v.from_s, v.to_s, v.who, v.said, 'draft'
       FROM ludy_meetings.meeting m,
            jsonb_to_recordset(:'segments'::jsonb) AS v(from_s int, to_s int, who text, said text)
      WHERE m.id = :'id'::uuid`,
    { id: meetingId, segments: JSON.stringify(LINES) },
  );
  const stored = () =>
    sql<{ speaker_label: string; text: string; start_seconds: string }>(
      `SELECT speaker_label, text, start_seconds::text FROM ludy_meetings.transcript_segment WHERE meeting_id = :'id'::uuid ORDER BY start_seconds`,
      { id: meetingId },
    );
  const before = stored();
  expect(before.map((l) => l.speaker_label)).toEqual(LINES.map((l) => l.who));

  await page.goto(`/${slug}/meetings/${meetingId}`);
  await expect(page.getByTestId('transcript-line')).toHaveCount(LINES.length);
  const bar = page.getByTestId('speaker-merge-bar');
  await expect(bar).toBeVisible();

  await test.step('the bar lists each speaker with its line count', async () => {
    await expect(bar.getByTestId('speaker-pill')).toHaveCount(2);
    await expect(bar.getByRole('button', { name: 'Người nói 1 (3)' })).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Người nói 2 (2)' })).toBeVisible();
  });

  await test.step('a new name for one speaker is written on all its lines, and the text and the times stay as they were', async () => {
    await bar.getByRole('button', { name: 'Người nói 1 (3)' }).click();
    await bar.getByLabel('Tên người nói hoặc khách mời mới').fill('Chị Phương');
    const renamed = page.waitForResponse((r) => r.request().method() === 'POST' && /results\/nameSpeaker/.test(r.url()));
    await bar.getByTestId('speaker-rename-submit').click();
    expect((await renamed).ok()).toBe(true);
    await expect(bar).toContainText('Đã đổi tên 3 dòng nháp của "Người nói 1" thành "Chị Phương".');

    const after = stored();
    expect(after.map((l) => l.speaker_label)).toEqual(['Chị Phương', 'Người nói 2', 'Chị Phương', 'Người nói 2', 'Chị Phương']);
    expect(after.map((l) => l.text)).toEqual(before.map((l) => l.text));
    expect(after.map((l) => l.start_seconds)).toEqual(before.map((l) => l.start_seconds));
    await expect(bar.getByRole('button', { name: 'Chị Phương (3)' })).toBeVisible();
  });

  await test.step('giving the other speaker that same name asks first, and nothing is merged until the recorder confirms', async () => {
    await bar.getByRole('button', { name: 'Người nói 2 (2)' }).click();
    await bar.getByLabel('Tên người nói hoặc khách mời mới').fill('Chị Phương');
    await bar.getByTestId('speaker-rename-submit').click();
    const confirm = bar.getByTestId('speaker-merge-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('Người nói 2');
    await expect(confirm).toContainText('Chị Phương');
    // Asked, not done: the two speakers are still two in the database.
    expect(stored().map((l) => l.speaker_label)).toEqual(['Chị Phương', 'Người nói 2', 'Chị Phương', 'Người nói 2', 'Chị Phương']);

    const merged = page.waitForResponse((r) => r.request().method() === 'POST' && /results\/nameSpeaker/.test(r.url()));
    await confirm.getByTestId('speaker-merge-confirm-yes').click();
    expect((await merged).ok()).toBe(true);
    await expect(bar.getByRole('button', { name: 'Chị Phương (5)' })).toBeVisible();
    expect(stored().map((l) => l.speaker_label)).toEqual(['Chị Phương', 'Chị Phương', 'Chị Phương', 'Chị Phương', 'Chị Phương']);
    expect(stored().map((l) => l.text)).toEqual(before.map((l) => l.text));
  });
});
