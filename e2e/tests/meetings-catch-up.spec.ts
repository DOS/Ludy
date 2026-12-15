// SPDX-License-Identifier: AGPL-3.0-only
// The catch-up card for a reader who missed the meeting, end to end (Meetings L33, #5130, #8908): a member who reads a meeting but did not record it gets, on the page of its published minutes, "Việc của bạn":
// the items built in code that are theirs, an item given to them by their account and an item whose drafted owner is their whole name, and not an item of a colleague or one that only holds their given name. It works with
// no AI in the stack (no button to ask for one), and the recorder, who was there, is shown no card. The meeting, its published minutes and its items are written straight to the database; the reader is a second
// signed-in user. Its own users and org.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const MINE_BY_ACCOUNT = 'Gửi báo giá cho khách Hòa Phát';
const MINE_BY_NAME = 'Chuẩn bị hợp đồng mẫu';
const OF_A_COLLEAGUE = 'Họp lại với nhà cung cấp';
const GIVEN_NAME_ONLY = 'Đối chiếu công nợ tháng này';

test('a reader who missed the meeting sees their own items built in code, none of a colleague\'s, with no AI, and the recorder sees no catch-up card (#5130)', async ({ browser, page }) => {
  test.setTimeout(120_000);
  const ownerEmail = newEmail('catch-up-owner');
  const lanEmail = newEmail('catch-up-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Cập Nhật Nhanh');

  // Lan is an org member with a display name, signed in on a page of her own.
  const lanPage = await browser.newPage();
  try {
    await signInNewUser(lanPage, lanEmail);
    await expect.poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: lanEmail }).length).toBe(1);
    exec(`UPDATE ludy_kernel.user_account SET display_name = 'Trần Thị Lan' WHERE lower(email) = lower(:'email')`, { email: lanEmail });
    exec(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u
        WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
      { slug, email: lanEmail },
    );

    // A meeting the owner recorded and Lan reads, with published minutes and four open items:
    //   given to Lan's account (who_parsed): hers;
    //   drafted for "Trần Thị Lan", her whole name, and given to no account: hers, by name;
    //   given to the owner: a colleague's;
    //   drafted for "Lan" alone, given to no account: not hers (another member can share a given name).
    const meetingId = seedMeeting(slug, ownerEmail, 'Họp giao việc tuần này', { visibility: 'attendees', readers: [lanEmail] });
    exec(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
       SELECT m.org_id, m.id, 'Tóm tắt cuộc họp', '["Giữ giá bán hiện tại"]'::jsonb, 'manual', 'published', false FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
      { id: meetingId },
    );
    const item = (title: string, whoDrafted: string, parsedEmail: string, second: number): void =>
      exec(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted, transcript_seconds)
         SELECT m.org_id, gen_random_uuid(), m.id, :'title', :'who',
                (SELECT u.id FROM ludy_kernel.user_account u WHERE :'parsed' <> '' AND lower(u.email) = lower(:'parsed')),
                'thứ sáu', 'published', 'suggested', false, (:'second')::int
           FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
        { id: meetingId, title, who: whoDrafted, parsed: parsedEmail, second: String(second) },
      );
    item(MINE_BY_ACCOUNT, 'Lan', lanEmail, 10);
    item(MINE_BY_NAME, 'Trần Thị Lan', '', 20);
    item(OF_A_COLLEAGUE, 'Minh', ownerEmail, 30);
    item(GIVEN_NAME_ONLY, 'Lan', '', 40);

    await test.step('the reader sees the card with her own two items, the one by account and the one by name, and nothing else', async () => {
      await lanPage.goto(`/${slug}/meetings/${meetingId}`);
      const card = lanPage.getByTestId('meeting-catch-up');
      await expect(card).toBeVisible({ timeout: 30_000 });
      const mine = card.getByTestId('catch-up-your-items');
      await expect(mine).toContainText('Việc của bạn');
      await expect(mine).toContainText(MINE_BY_ACCOUNT);
      await expect(mine).toContainText(MINE_BY_NAME);
      await expect(mine).not.toContainText(OF_A_COLLEAGUE);
      await expect(mine).not.toContainText(GIVEN_NAME_ONLY);
      // The one found by name says so.
      await expect(mine).toContainText('Khớp theo tên');
      await expect(mine.locator('li')).toHaveCount(2);
    });

    await test.step('with no AI in the stack the card has no button to ask for a summary', async () => {
      await expect(lanPage.getByTestId('catch-up-button')).toHaveCount(0);
    });
  } finally {
    await lanPage.close();
  }

  await test.step('the recorder, who was there, is shown no catch-up card', async () => {
    await page.goto(`/${slug}/meetings/${storedMeetingId(slug)}`);
    await expect(page.getByTestId('meeting-results')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('meeting-catch-up')).toHaveCount(0);
  });
});

function storedMeetingId(slug: string): string {
  return (sql<{ id: string }>(`SELECT m.id FROM ludy_meetings.meeting m JOIN ludy_kernel.tenant t ON t.org_id = m.org_id WHERE t.slug = :'slug'`, { slug })[0] as { id: string }).id;
}
