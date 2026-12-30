// SPDX-License-Identifier: AGPL-3.0-only
// Search across the meetings a member reads, end to end (Meetings L2 #2589, the accent folding of #8846, #8908): the "Tìm nội dung" tool of the Meetings screen finds the transcript lines that hold the words typed
// with no Vietnamese marks, marks the match, says so when nothing holds the words or too few characters are typed, never shows a line of a meeting the member does not read (a meeting a colleague recorded for her
// attendees only, with a PUBLISHED line, so only the read right keeps it out, never the draft stage), shows the published line of a colleague's meeting the member may read (the control), and a hit opens its meeting at that line. No AI is involved. The meetings and their lines are written straight to the database. Its own users and org.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test('the search tool finds lines typed without marks, marks the match, hides a meeting the member does not read, and a hit opens its meeting at that line (#2589, #8846)', async ({ browser, page }) => {
  test.setTimeout(120_000);
  const ownerEmail = newEmail('content-search-owner');
  const lanEmail = newEmail('content-search-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Tìm Nội Dung');

  // Lan is an org member who recorded a meeting for her attendees only; the owner is not one of them.
  const lanPage = await browser.newPage();
  try {
    await signInNewUser(lanPage, lanEmail);
    await expect.poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: lanEmail }).length).toBe(1);
  } finally {
    await lanPage.close();
  }
  exec(
    `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
     SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: lanEmail },
  );

  const mine = seedMeeting(slug, ownerEmail, 'Họp bàn chiết khấu', {
    segments: [
      { from: 0, to: 9, who: 'Minh', said: 'Chào mọi người, hôm nay bàn về giá bán' },
      { from: 10, to: 19, who: 'Minh', said: 'Chúng ta sẽ giảm chiết khấu cho khách cũ' },
      { from: 20, to: 29, who: 'Hà', said: 'Em sẽ gửi bảng giá mới vào thứ sáu' },
    ],
  });
  // Two meetings Lan recorded, each with a PUBLISHED line (a draft line is found only by its recorder, so a draft would hide the line whatever the read right): one for her attendees only, which the owner does not
  // read, and one for the whole org, which the owner does.
  const publishedLine = (meetingId: string, who: string, said: string): void =>
    exec(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       SELECT m.org_id, m.id, 0, 9, :'who', :'said', 'published' FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
      { id: meetingId, who, said },
    );
  const privateMeeting = seedMeeting(slug, lanEmail, 'Họp riêng của Lan', { segments: [], visibility: 'attendees' });
  publishedLine(privateMeeting, 'Lan', 'Chiết khấu bí mật dành cho khách VIP');
  const sharedMeeting = seedMeeting(slug, lanEmail, 'Họp công khai của Lan', { segments: [], visibility: 'org' });
  publishedLine(sharedMeeting, 'Lan', 'Chiết khấu công khai cho khách mới');

  await page.goto(`/${slug}/meetings`);
  await page.getByTestId('meetings-tools-trigger').click();
  await page.getByTestId('meetings-tool-search').click();
  const tool = page.getByTestId('meeting-content-search');
  await expect(tool).toBeVisible();
  const input = tool.getByLabel('Tìm trong nội dung các cuộc họp');
  const submit = tool.getByRole('button', { name: 'Tìm', exact: true });
  const hits = tool.getByTestId('meeting-search-hit');

  await test.step('one character is too short, and nothing is searched', async () => {
    await input.fill('a');
    await submit.click();
    await expect(tool).toContainText('Hãy gõ ít nhất 2 ký tự.');
    await expect(hits).toHaveCount(0);
  });

  await test.step('words that no line holds say so', async () => {
    await input.fill('khong co tu nay');
    await submit.click();
    await expect(tool.getByTestId('meeting-search-none')).toBeVisible();
    await expect(hits).toHaveCount(0);
  });

  await test.step('words typed with no marks find the member\'s own line and the published line of the colleague\'s shared meeting, mark the match, and show nothing of the colleague\'s private meeting', async () => {
    await input.fill('chiet khau');
    await submit.click();
    await expect(hits).toHaveCount(2);
    const own = hits.filter({ hasText: 'Họp bàn chiết khấu' });
    await expect(own).toHaveCount(1);
    await expect(own).toContainText('Chúng ta sẽ giảm chiết khấu cho khách cũ');
    await expect(own.locator('mark')).not.toHaveCount(0);
    // The control: a published line of a meeting the member may read is found, so the private one is hidden by the read right and not by the stage.
    const shared = hits.filter({ hasText: 'Họp công khai của Lan' });
    await expect(shared).toHaveCount(1);
    await expect(shared).toContainText('Chiết khấu công khai cho khách mới');
    await expect(tool).not.toContainText('Họp riêng của Lan');
    await expect(tool).not.toContainText('bí mật');
  });

  await test.step('a hit opens its meeting at that line', async () => {
    await hits.filter({ hasText: 'Họp bàn chiết khấu' }).click();
    await expect(page).toHaveURL(new RegExp(`/meetings/${mine}`));
    await expect(page).toHaveURL(/seg=/);
    const focused = page.locator('[data-testid="transcript-line"][data-focused="true"]');
    await expect(focused).toHaveCount(1, { timeout: 30_000 });
    await expect(focused).toContainText('Chúng ta sẽ giảm chiết khấu cho khách cũ');
  });
});
