// SPDX-License-Identifier: AGPL-3.0-only
// Labels on a meeting, end to end (Meetings L28 #4955, #4966, #8908): the recorder adds labels on the meeting's settings tab, the code refuses an email address and a long run of digits before anything is sent,
// a label is taken off with its button, the meetings list shows the labels of its rows and filters by one, and a colleague who may read the meeting sees its labels but has no box to add one and no button to take
// one off. No AI is involved. The meetings and the colleague's label are written straight to the database; the assertions read the stored labels back. Its own users and org.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const VIP = 'Khách VIP';
const HANOI = 'Dự án Hà Nội';

const labelsOf = (meetingId: string): string[] =>
  sql<{ label: string }>(`SELECT label FROM ludy_meetings.meeting_label WHERE meeting_id = :'id'::uuid`, { id: meetingId })
    .map((r) => r.label)
    .sort();

test('the recorder adds, refuses and removes labels, the list shows and filters by them, and a reader cannot change them (#4955, #4966)', async ({ browser, page }) => {
  test.setTimeout(150_000);
  const ownerEmail = newEmail('labels-owner');
  const lanEmail = newEmail('labels-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Nhãn Cuộc Họp');

  const labelled = seedMeeting(slug, ownerEmail, 'Họp khách VIP quý bốn');
  seedMeeting(slug, ownerEmail, 'Họp nội bộ không nhãn');
  const shared = seedMeeting(slug, ownerEmail, 'Họp cả công ty', { visibility: 'org' });
  exec(
    `INSERT INTO ludy_meetings.meeting_label (org_id, id, meeting_id, label, created_by)
     SELECT m.org_id, gen_random_uuid(), m.id, :'label', m.recorder_user_id FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: shared, label: 'Toàn công ty' },
  );

  await page.goto(`/${slug}/meetings/${labelled}`);
  await page.getByTestId('meeting-detail-tab-settings').click();
  const box = page.getByTestId('meeting-labels');
  await expect(box).toBeVisible();
  const input = box.getByLabel('Thêm nhãn');
  const add = box.getByRole('button', { name: 'Thêm', exact: true });
  const labels = box.getByTestId('meeting-label');

  await test.step('a meeting starts with no label, and the page says to keep names of people out', async () => {
    await expect(box).toContainText('Chưa có nhãn nào.');
    await expect(labels).toHaveCount(0);
    await expect(box).toContainText('Đừng ghi tên người, địa chỉ email hay số điện thoại vào đây.');
  });

  await test.step('an email address and a long run of digits are refused before anything is sent', async () => {
    await input.fill('khach@example.com');
    await expect(box).toContainText('Nhãn không phải chỗ để ghi địa chỉ email.');
    await expect(add).toBeDisabled();
    await input.fill('0912345678');
    await expect(box).toContainText('Nhãn không phải chỗ để ghi số điện thoại, số định danh hay một dãy số dài.');
    await expect(add).toBeDisabled();
    expect(labelsOf(labelled)).toEqual([]);
  });

  await test.step('two good labels are added, shown, stored and the box is emptied after each', async () => {
    await input.fill(VIP);
    await add.click();
    await expect(labels).toHaveCount(1);
    await expect(input).toHaveValue('');
    await input.fill(HANOI);
    await add.click();
    await expect(labels).toHaveCount(2);
    await expect(labels.filter({ hasText: VIP })).toHaveCount(1);
    await expect(labels.filter({ hasText: HANOI })).toHaveCount(1);
    expect(labelsOf(labelled)).toEqual([HANOI, VIP].sort());
  });

  await test.step('a label is taken off with its own button, and only that one goes', async () => {
    await box.getByRole('button', { name: `Bỏ nhãn ${VIP}` }).click();
    await expect(labels).toHaveCount(1);
    await expect(labels.first()).toContainText(HANOI);
    expect(labelsOf(labelled)).toEqual([HANOI]);
  });

  await test.step('the meetings list carries the label on its row, and the label filter keeps the meeting that has it', async () => {
    await page.goto(`/${slug}/meetings`);
    const rows = page.getByTestId('meeting-row');
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: 'Họp khách VIP quý bốn' }).getByTestId('meeting-row-label')).toHaveText(HANOI);
    await expect(rows.filter({ hasText: 'Họp nội bộ không nhãn' }).getByTestId('meeting-row-label')).toHaveCount(0);
    await page.getByTestId('meetings-filter-trigger').click();
    await page.getByLabel('Nhãn', { exact: true }).selectOption({ label: `${HANOI} (1)` });
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Họp khách VIP quý bốn');
    await expect(page.getByTestId('meetings-filtered-count')).toContainText('1/3');
  });

  await test.step('a colleague who reads the meeting sees its label, with no box to add and no button to remove', async () => {
    const lanPage = await signInColleague(browser, slug, lanEmail);
    try {
      await lanPage.goto(`/${slug}/meetings/${shared}`);
      await lanPage.getByTestId('meeting-detail-tab-settings').click();
      const theirs = lanPage.getByTestId('meeting-labels');
      await expect(theirs.getByTestId('meeting-label')).toHaveText('Toàn công ty');
      await expect(theirs.getByLabel('Thêm nhãn')).toHaveCount(0);
      await expect(theirs.getByRole('button', { name: /^Bỏ nhãn/ })).toHaveCount(0);
    } finally {
      await lanPage.close();
    }
    expect(labelsOf(shared)).toEqual(['Toàn công ty']);
  });
});
