// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end test for #6190 slice 1, "Sửa ở mọi dòng": the recorder fixes a misheard word on one draft line, is offered the other draft lines that hold the same word, unticks two of the five offered and fixes the other three; the
// two unticked lines, the lines that only look alike (another tone mark, the word inside a longer word) and the times stay as they were.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const LINES = [
  { from_s: 0, to_s: 9, who: 'Anh Minh', said: 'Crôp ra mắt hôm nay' },
  { from_s: 10, to_s: 19, who: 'Chị Lan', said: 'Anh Thanh nói về Crôp rất tốt' },
  { from_s: 20, to_s: 29, who: 'Anh Minh', said: 'Giá của Crôp là 500 nghìn' },
  { from_s: 30, to_s: 39, who: 'Chị Lan', said: 'Crôp có hai bản' },
  { from_s: 40, to_s: 49, who: 'Anh Minh', said: 'Crôp dùng cho khách' },
  { from_s: 50, to_s: 59, who: 'Chị Lan', said: 'Crôpx là một từ khác' },
  { from_s: 60, to_s: 69, who: 'Anh Minh', said: 'Anh Thành duyệt' },
  { from_s: 70, to_s: 79, who: 'Chị Lan', said: 'Crôp cuối buổi họp' },
];

test('the recorder fixes a misheard word on the chosen draft lines only (#6190)', async ({ page }) => {
  test.setTimeout(120_000);
  const email = newEmail('meetings-wordfix');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Sửa Từ');

  exec(
    `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
     SELECT t.org_id, gen_random_uuid(), 'Họp sửa từ', 'vi', now(), now() + interval '30 minutes', 1800, u.id, 'attendees', 'ready', 'told_at_start', u.id, now(), '1.0', current_date + 30, current_date + 365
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
  const stored = () => sql<{ text: string; start_seconds: string; corrected: boolean }>(`SELECT text, start_seconds::text, corrected FROM ludy_meetings.transcript_segment WHERE meeting_id = :'id'::uuid ORDER BY start_seconds`, { id: meetingId });
  const before = stored();

  await page.goto(`/o/${slug}/meetings/${meetingId}`);
  const lines = page.getByTestId('transcript-line');
  await expect(lines).toHaveCount(LINES.length);

  // Fix the word on the first line by hand.
  await page.getByRole('button', { name: 'Sửa dòng lúc 0:00' }).click();
  await page.getByLabel('Nội dung nói').fill('Crove ra mắt hôm nay');
  await page.getByRole('button', { name: 'Lưu', exact: true }).click();

  // The offer lists the five other lines that hold the word whole and exactly: not "Crôpx", not the other tone mark.
  const offer = page.getByTestId('word-fix');
  await expect(offer).toBeVisible();
  await expect(offer).toContainText('Sửa "Crôp" thành "Crove" ở 5 dòng khác?');
  await expect(offer.getByTestId('word-fix-line')).toHaveCount(5);
  await expect(offer).not.toContainText('Crôpx');
  await expect(offer).not.toContainText('Anh Thành duyệt');

  // Untick two of the five; the button counts three.
  await offer.getByTestId('word-fix-line').nth(3).getByRole('checkbox').click();
  await offer.getByTestId('word-fix-line').nth(4).getByRole('checkbox').click();
  await expect(offer.getByRole('button', { name: 'Sửa 3 dòng đã chọn' })).toBeVisible();
  await offer.getByRole('button', { name: 'Sửa 3 dòng đã chọn' }).click();
  await expect(page.getByTestId('word-fix-done')).toBeVisible();

  const after = stored();
  expect(after.map((l) => l.text)).toEqual([
    'Crove ra mắt hôm nay',
    'Anh Thanh nói về Crove rất tốt',
    'Giá của Crove là 500 nghìn',
    'Crove có hai bản',
    'Crôp dùng cho khách',
    'Crôpx là một từ khác',
    'Anh Thành duyệt',
    'Crôp cuối buổi họp',
  ]);
  // Times are kept, and the lines that were fixed are marked corrected.
  expect(after.map((l) => l.start_seconds)).toEqual(before.map((l) => l.start_seconds));
  expect(after.map((l) => l.corrected)).toEqual([true, true, true, true, false, false, false, false]);
});
