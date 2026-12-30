// SPDX-License-Identifier: AGPL-3.0-only
// Tracked words, end to end (Meetings #4818, #4873, #8908): the owner adds words on the Meetings screen's "Từ khóa theo dõi" tool, a word with marks is counted with its marks only ("giá" does not count "già")
// and one typed without marks is counted whatever the marks, a word already tracked is refused, the week's card lists each word with its count and a link to each meeting, the meeting's own page shows the same
// words with their times, a colleague counts only the meetings she reads and has no list to edit, and taking a word off removes it from the list and from the database. No AI is involved. The meetings and
// their published lines are written straight to the database. Its own users and org.
import { expect, test, type Locator } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const SHARED = 'Họp bàn giá mới';
const PRIVATE = 'Họp riêng về giá';

/** Published lines for a meeting: seedMeeting stores drafts, which only the recorder reads, and the colleague must read these. */
function publishLines(meetingId: string, lines: ReadonlyArray<{ from: number; said: string }>): void {
  exec(
    `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
     SELECT m.org_id, m.id, v.from_s, v.from_s + 9, 'Minh', v.said, 'published'
       FROM ludy_meetings.meeting m, jsonb_to_recordset(:'lines'::jsonb) AS v(from_s int, said text)
      WHERE m.id = :'id'::uuid`,
    { id: meetingId, lines: JSON.stringify(lines.map((l) => ({ from_s: l.from, said: l.said }))) },
  );
}

/** The row of one tracked word in the week's card; a row also lists the titles of its meetings, so a text filter on the word alone would match another word's row. */
const rowOf = (card: Locator, term: string): Locator => card.getByTestId('trackers-term').filter({ has: card.page().locator('span.font-medium', { hasText: new RegExp(`^${term}$`) }) });

const storedTerms = (slug: string): string[] =>
  sql<{ term: string }>(`SELECT x.term FROM ludy_meetings.tracker_term x JOIN ludy_kernel.tenant t ON t.org_id = x.org_id WHERE t.slug = :'slug'`, { slug })
    .map((r) => r.term)
    .sort();

test('tracked words are counted by the marks typed, refused twice, listed for the week and the meeting, limited to what a colleague reads, and removed (#4818)', async ({ browser, page }) => {
  test.setTimeout(180_000);
  const ownerEmail = newEmail('trackers-owner');
  const lanEmail = newEmail('trackers-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Từ Khóa Theo Dõi');

  // The meeting the whole org reads: "giá" twice in one line and once in another, "già" and "Hoa Phát" in others.
  const shared = seedMeeting(slug, ownerEmail, SHARED, { visibility: 'org', segments: [] });
  publishLines(shared, [
    { from: 0, said: 'Giá bán mới thấp hơn giá cũ' },
    { from: 10, said: 'Khách già không chịu mua' },
    { from: 20, said: 'Đối thủ Hoa Phát chào giá rẻ' },
  ]);
  // A meeting only the owner reads, with five more.
  const mine = seedMeeting(slug, ownerEmail, PRIVATE, { visibility: 'attendees', segments: [] });
  publishLines(mine, [{ from: 0, said: 'Giá giá giá giá giá' }]);

  await page.goto(`/${slug}/meetings`);
  await page.getByTestId('meetings-tools-trigger').click();
  await page.getByTestId('meetings-tool-trackers').click();
  const card = page.getByTestId('trackers-week');
  await expect(card).toBeVisible();

  await test.step('with no word tracked the card says so and invites the owner to add one', async () => {
    await expect(card.getByTestId('trackers-none-tracked')).toContainText('Hãy thêm tên đối thủ hoặc những từ bạn muốn theo dõi ở bên dưới.');
    expect(storedTerms(slug)).toEqual([]);
  });

  const input = card.getByLabel('Từ hoặc cụm từ cần theo dõi');
  const add = card.getByRole('button', { name: 'Thêm', exact: true });
  const terms = card.getByTestId('trackers-term');

  await test.step('a word with marks is counted with its marks only, over every meeting the owner reads', async () => {
    await input.fill('giá');
    await add.click();
    await expect(card.getByTestId('tracker-words')).toContainText('giá');
    await expect(terms).toHaveCount(1);
    const word = rowOf(card, 'giá');
    // Three in the shared meeting ("già" is not one of them), five in the private one.
    await expect(word).toContainText('8 lần');
    await expect(word.getByRole('link', { name: SHARED })).toBeVisible();
    await expect(word.getByRole('listitem').filter({ hasText: SHARED })).toContainText('3 lần');
    await expect(word.getByRole('listitem').filter({ hasText: PRIVATE })).toContainText('5 lần');
    expect(storedTerms(slug)).toEqual(['giá']);
  });

  await test.step('the same word twice is refused, and nothing is stored twice', async () => {
    await input.fill('giá');
    await add.click();
    await expect(card).toContainText('Từ này đã được theo dõi.');
    expect(storedTerms(slug)).toEqual(['giá']);
    await input.fill('');
  });

  await test.step('a phrase typed with no marks is found whatever the marks of the line', async () => {
    await input.fill('hoa phat');
    await add.click();
    await expect(terms).toHaveCount(2);
    await expect(rowOf(card, 'hoa phat')).toContainText('1 lần');
    expect(storedTerms(slug)).toEqual(['giá', 'hoa phat']);
  });

  await test.step('the meeting page lists the same words with the times they were said', async () => {
    await card.getByRole('link', { name: SHARED }).first().click();
    await page.getByTestId('meeting-detail-tab-transcript').click();
    const hits = page.getByTestId('meeting-tracker-hits');
    await expect(hits).toBeVisible();
    const hit = hits.getByTestId('tracker-hit');
    await expect(hit).toHaveCount(2);
    const gia = hit.filter({ hasText: 'giá' });
    await expect(gia).toContainText('3 lần');
    await expect(gia.getByRole('button', { name: /^Đến / })).toHaveCount(2);
    await expect(hit.filter({ hasText: 'hoa phat' })).toContainText('1 lần');
  });

  await test.step('a colleague counts only the meeting she reads, and has no list of words to edit', async () => {
    const lanPage = await signInColleague(browser, slug, lanEmail);
    try {
      await lanPage.goto(`/${slug}/meetings`);
      await lanPage.getByTestId('meetings-tools-trigger').click();
      await lanPage.getByTestId('meetings-tool-trackers').click();
      const theirs = lanPage.getByTestId('trackers-week');
      await expect(theirs.getByTestId('trackers-term')).toHaveCount(2);
      const gia = rowOf(theirs, 'giá');
      await expect(gia).toContainText('3 lần');
      await expect(gia).not.toContainText(PRIVATE);
      await expect(theirs.getByLabel('Từ hoặc cụm từ cần theo dõi')).toHaveCount(0);
      await expect(theirs.getByTestId('tracker-words')).toHaveCount(0);
    } finally {
      await lanPage.close();
    }
  });

  await test.step('taking a word off removes it from the list and from the database, and keeps the other', async () => {
    await page.goto(`/${slug}/meetings`);
    await page.getByTestId('meetings-tools-trigger').click();
    await page.getByTestId('meetings-tool-trackers').click();
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Bỏ theo dõi giá' }).click();
    await expect(terms).toHaveCount(1);
    await expect(terms.first()).toContainText('hoa phat');
    expect(storedTerms(slug)).toEqual(['hoa phat']);
    await card.getByRole('button', { name: 'Bỏ theo dõi hoa phat' }).click();
    await expect(card.getByTestId('trackers-none-tracked')).toBeVisible();
    expect(storedTerms(slug)).toEqual([]);
  });
});
