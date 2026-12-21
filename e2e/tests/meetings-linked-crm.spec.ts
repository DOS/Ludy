// SPDX-License-Identifier: AGPL-3.0-only
// The meetings linked to a contact, on the CRM side (Meetings L1 #2587, L47, #8908): the contact's sheet lists the meetings linked to the person with their day, who may see them and how many decisions are published
// and how many published action items are still open; a meeting only its recorder reads is a row for nobody else; a person with no linked meeting is told so; a viewer of the org is shown no list at all; and
// a click on a meeting opens it. No AI is involved (the question box beside the list is not used here). The people, meetings, links and published rows are written straight to the database. Its own users and org.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function person(slug: string, name: string): string {
  const id = randomUUID();
  exec(`INSERT INTO ludy_kernel.party (org_id, id, name, kind) SELECT org_id, :'id'::uuid, :'name', 'person' FROM ludy_kernel.tenant WHERE slug = :'slug'`, { id, slug, name });
  return id;
}

function link(meetingId: string, partyId: string): void {
  exec(
    `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by)
     SELECT m.org_id, gen_random_uuid(), m.id, :'party'::uuid, m.recorder_user_id FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: meetingId, party: partyId },
  );
}

test('a contact lists the meetings linked to it that the reader may read, with the published counts, and nothing for a viewer (#2587)', async ({ browser, page }) => {
  test.setTimeout(180_000);
  const ownerEmail = newEmail('linked-crm-owner');
  const lanEmail = newEmail('linked-crm-lan');
  const viewerEmail = newEmail('linked-crm-viewer');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Cuộc Họp Liên Kết');

  const an = person(slug, 'Nguyễn Văn An');
  const binh = person(slug, 'Trần Thị Bình');

  // Lan is a member who recorded a meeting for her attendees only, linked to the same person.
  const lanPage = await signInColleague(browser, slug, lanEmail);
  const shared = seedMeeting(slug, ownerEmail, 'Họp báo giá cho anh An', { visibility: 'org', segments: [] });
  publishOutcome(shared, ['Chốt giá mới cho quý bốn', 'Giao hàng vào tuần sau'], ['Gửi bảng giá cho anh An', 'Gọi lại sau khi anh An xem giá']);
  const lans = seedMeeting(slug, lanEmail, 'Họp riêng của Lan về anh An', { segments: [] });
  seedMeeting(slug, ownerEmail, 'Họp không liên quan', { visibility: 'org', segments: [] });
  link(shared, an);
  link(lans, an);

  const detailOf = async (p: typeof page, id: string) => {
    // Legacy ?c=<id> links redirect to the dedicated Contact Detail page (#10565).
    await p.goto(`/${slug}/contacts?c=${id}`);
    await expect(p).toHaveURL(new RegExp(`/${slug}/contacts/${id}$`));
    const detail = p.getByTestId('contact-detail-page');
    await expect(detail).toBeVisible();
    await detail.getByTestId('party-tab-calls').click();
    return detail;
  };

  await test.step('the owner sees the one meeting linked to the person that they read, with its counts', async () => {
    const detail = await detailOf(page, an);
    const rows = detail.getByTestId('linked-meeting');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Họp báo giá cho anh An');
    await expect(rows.first()).toContainText('Toàn tổ chức');
    await expect(rows.first()).toContainText('2 quyết định');
    await expect(rows.first()).toContainText('2 việc còn mở');
    // The meeting of Lan, for her attendees only, is not a row for the owner, and its title is nowhere on the page.
    await expect(detail).not.toContainText('Họp riêng của Lan');
    await expect(detail).not.toContainText('Họp không liên quan');
  });

  await test.step('a click on the meeting opens it', async () => {
    await page.getByTestId('contact-detail-page').getByTestId('linked-meeting').getByRole('link', { name: 'Họp báo giá cho anh An' }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/meetings/${shared}$`));
  });

  await test.step('a person with no linked meeting is told so', async () => {
    const detail = await detailOf(page, binh);
    await expect(detail.getByTestId('linked-meetings')).toContainText('Chưa có cuộc họp nào được ghi lại cho mục này.');
    await expect(detail.getByTestId('linked-meeting')).toHaveCount(0);
  });

  await test.step('Lan, who recorded the private meeting, sees both meetings linked to the person', async () => {
    try {
      const detail = await detailOf(lanPage, an);
      const rows = detail.getByTestId('linked-meeting');
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: 'Họp riêng của Lan về anh An' })).toContainText('Người tham gia');
      await expect(rows.filter({ hasText: 'Họp báo giá cho anh An' })).toContainText('Toàn tổ chức');
    } finally {
      await lanPage.close();
    }
  });

  await test.step('a viewer of the org is shown no list of meetings at all', async () => {
    const viewerPage = await signInColleague(browser, slug, viewerEmail, 'viewer');
    let listAsked = 0;
    viewerPage.on('request', (r) => {
      if (/by_?target/i.test(r.url())) listAsked += 1;
    });
    try {
      const detail = await detailOf(viewerPage, an);
      await expect(detail.getByTestId('contact-conversations')).toBeVisible();
      // The list is not drawn while the org is read, and not for a viewer afterwards: wait until the page is quiet, then check nothing was drawn and nothing was asked.
      await viewerPage.waitForLoadState('networkidle');
      await expect(detail.getByTestId('linked-meetings')).toHaveCount(0);
      expect(listAsked).toBe(0);
    } finally {
      await viewerPage.close();
    }
  });
});
