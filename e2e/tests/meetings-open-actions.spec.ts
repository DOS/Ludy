// SPDX-License-Identifier: AGPL-3.0-only
// The open actions tab end to end (Meetings #8773, #8805, #8856, #8908): the Meetings screen's tab of the published action items that are still open, across the meetings the signed-in member reads, with no
// AI in the stack. The tab shows the count of open items and of overdue ones, finds an item by words typed with no Vietnamese marks and marks the match, narrows to the items nobody holds or to the overdue ones,
// and gives a clean item (an attendee matched, a date parsed, exactly one seat) its task in one click: the item is then accepted with a task of its own. The meeting, its published result and its items are written
// straight to the database (the screens that write them are covered elsewhere); the attendee holds one seat of the org chart, as in meetings-recent-features.spec.ts. Its own users and org.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const QUOTE = 'Gửi báo giá cho khách Hòa Phát';
const CALL = 'Gọi lại khách cũ về hợp đồng';
const DEBT = 'Đối chiếu công nợ tháng này';

test('the open actions tab counts the open items, finds one typed without marks, narrows to the unassigned and the overdue, and makes the task of a clean item in one click (#8773, #8805)', async ({ browser, page }) => {
  const ownerEmail = newEmail('open-actions-owner');
  const lanEmail = newEmail('open-actions-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Việc Tồn Đọng');

  // Lan is an org member who holds one seat of the org chart, so an item parsed to her is clean when it has a date.
  const lanPage = await browser.newPage();
  try {
    await signInNewUser(lanPage, lanEmail);
    await expect.poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: lanEmail }).length).toBe(1);
  } finally {
    await lanPage.close();
  }
  exec(`UPDATE ludy_kernel.user_account SET display_name = 'Trần Thị Lan' WHERE lower(email) = lower(:'email')`, { email: lanEmail });
  exec(
    `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
     SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: lanEmail },
  );
  exec(
    `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id)
     SELECT t.org_id, gen_random_uuid(), 'Nhân viên kinh doanh', 'kernel', 'member', u.id
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: lanEmail },
  );

  // One meeting the owner recorded, readable by the whole org, with Lan as an attendee, and its published minutes with three open items:
  //   the quote: Lan's, a date ten days ahead, clean (the 1-click task);
  //   the call: held by nobody and ten days late (unassigned, overdue);
  //   the debt: Lan's, no date.
  const meetingId = seedMeeting(slug, ownerEmail, 'Họp giao việc tuần này', { visibility: 'org', readers: [lanEmail] });
  exec(
    `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
     SELECT m.org_id, m.id, 'Tóm tắt cuộc họp', '[]'::jsonb, 'manual', 'published', false FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: meetingId },
  );
  const item = (title: string, who: string, parsedToLan: boolean, whenText: string, dayOffset: number | null, second: number): void =>
    exec(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, tainted, transcript_seconds)
       SELECT m.org_id, gen_random_uuid(), m.id, :'title', :'who',
              (SELECT u.id FROM ludy_kernel.user_account u WHERE :'lan' = 'yes' AND lower(u.email) = lower(:'email')),
              :'when', CASE WHEN :'dated' = 'yes' THEN (now() at time zone 'Asia/Ho_Chi_Minh')::date + (:'offset')::int END,
              'published', 'suggested', false, (:'second')::int
         FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
      { id: meetingId, title, who, lan: parsedToLan ? 'yes' : 'no', email: lanEmail, when: whenText, dated: dayOffset === null ? 'no' : 'yes', offset: String(dayOffset ?? 0), second: String(second) },
    );
  item(QUOTE, 'Lan', true, 'thứ sáu tuần sau', 10, 10);
  item(CALL, 'Minh', false, 'tuần trước', -10, 20);
  item(DEBT, 'Lan', true, '', null, 30);

  await page.goto(`/${slug}/meetings`);
  const tab = page.getByTestId('meetings-tab-actions');
  await tab.click();
  const panel = page.getByTestId('meeting-open-actions');
  const cards = panel.getByTestId('open-action-card');

  await test.step('the tab counts the open items and the overdue one, and lists the three, each with the meeting it came from', async () => {
    await expect(panel.getByTestId('open-actions-total-badge')).toContainText('3', { timeout: 30_000 });
    await expect(panel.getByTestId('open-actions-overdue-summary')).toContainText('1');
    await expect(tab).toContainText('3');
    await expect(cards).toHaveCount(3);
    for (const title of [QUOTE, CALL, DEBT]) await expect(panel.getByTestId('open-actions-list')).toContainText(title);
    await expect(cards.first().getByTestId('open-action-meeting-link')).toContainText('Họp giao việc tuần này');
    await expect(panel.locator('[data-testid="open-action-card"][data-overdue="true"]')).toHaveCount(1);
    await expect(panel.locator('[data-testid="open-action-card"][data-overdue="true"]')).toContainText(CALL);
  });

  await test.step('words typed with no Vietnamese marks find the item and mark the match; clearing brings the list back', async () => {
    await panel.getByLabel('Tìm việc tồn đọng').fill('hoa phat');
    await panel.getByRole('button', { name: 'Tìm', exact: true }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(QUOTE);
    await expect(cards.first().locator('mark')).not.toHaveCount(0);
    await panel.getByTestId('open-actions-clear').click();
    await expect(cards).toHaveCount(3);
  });

  await test.step('the owner filter narrows to the item nobody holds, and the overdue filter to the late one', async () => {
    await panel.getByLabel('Người phụ trách').selectOption('unassigned');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(CALL);
    await expect(cards.first().getByTestId('open-action-unassigned')).toBeVisible();
    await expect(cards.first().getByTestId('open-action-overdue-badge')).toBeVisible();
    await panel.getByTestId('open-actions-clear').click();
    await expect(cards).toHaveCount(3);

    await panel.getByRole('checkbox', { name: 'Chỉ việc quá hạn' }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(CALL);
    await panel.getByTestId('open-actions-clear').click();
    await expect(cards).toHaveCount(3);
  });

  await test.step('a clean item has the 1-click task, an item with no date does not, and the click makes the task and takes the button away', async () => {
    const quote = cards.filter({ hasText: QUOTE });
    const debt = cards.filter({ hasText: DEBT });
    await expect(quote.getByTestId('open-action-quick-accept')).toBeVisible();
    await expect(debt.getByTestId('open-action-quick-accept')).toHaveCount(0);
    // The item with no date still has the form, where a person looks at it.
    await expect(debt.getByTestId('open-action-accept-toggle')).toBeVisible();

    const accepted = page.waitForResponse((r) => r.request().method() === 'POST' && /actionItems\/accept/.test(r.url()));
    await quote.getByTestId('open-action-quick-accept').click();
    expect((await accepted).ok()).toBe(true);

    await expect(quote.getByTestId('open-action-quick-accept')).toHaveCount(0);
    await expect
      .poll(() =>
        sql<{ status: string; has_task: boolean }>(
          `SELECT a.status, a.task_id IS NOT NULL AS has_task FROM ludy_meetings.action_item a WHERE a.meeting_id = :'id'::uuid AND a.title = :'title'`,
          { id: meetingId, title: QUOTE },
        ),
      )
      .toEqual([{ status: 'accepted', has_task: true }]);
    // The other two are untouched.
    expect(
      sql<{ status: string }>(`SELECT a.status FROM ludy_meetings.action_item a WHERE a.meeting_id = :'id'::uuid AND a.title <> :'title' ORDER BY a.title`, { id: meetingId, title: QUOTE }),
    ).toEqual([{ status: 'suggested' }, { status: 'suggested' }]);
  });
});
