// SPDX-License-Identifier: AGPL-3.0-only
// The decision register end to end (Meetings #6257, slice 1): the Quyết định tab of the Meetings screen lists the decisions of the published minutes, newest meeting first; words typed with no Vietnamese marks
// find a decision; a card opens its meeting; a phone shows cards that stack with no sideways scroll. The meetings and their minutes are written straight to the database (the stack has no model, and the
// screens that write them are covered elsewhere). Its own user, created confirmed.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

// A meeting of the org's owner, 09:00 in Vietnam `daysAgo` days ago, readable by the whole org, with the decisions of its published minutes.
function meeting(slug: string, id: string, title: string, daysAgo: number, decisions: string[]): void {
  exec(
    `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
     SELECT t.org_id, :'mid'::uuid, :'title', 'vi', ((now() at time zone 'Asia/Ho_Chi_Minh')::date - (:'ago')::int)::timestamp at time zone 'Asia/Ho_Chi_Minh' + interval '9 hours', ((now() at time zone 'Asia/Ho_Chi_Minh')::date - (:'ago')::int)::timestamp at time zone 'Asia/Ho_Chi_Minh' + interval '10 hours', 3600, m.user_id, 'org', 'ready', 'told_at_start', m.user_id, now(), '1.0', current_date + 20, current_date + 365
     FROM ludy_kernel.tenant t JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner' WHERE t.slug = :'slug'`,
    { mid: id, title, ago: String(daysAgo), slug },
  );
  exec(
    `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
     SELECT t.org_id, :'mid'::uuid, 'Tóm tắt', :'decisions'::jsonb, 'manual', 'published', false FROM ludy_kernel.tenant t WHERE t.slug = :'slug'`,
    { mid: id, decisions: JSON.stringify(decisions), slug },
  );
}

test('the Quyết định tab lists the decisions of the published minutes, finds words typed with no marks, opens the meeting, and stacks as cards on a phone (#6257)', async ({ page }) => {
  await signInNewUser(page, newEmail('meetings-decisions'));
  const slug = await createOrg(page, 'Công ty Sổ Quyết Định');
  const older = randomUUID();
  const newer = randomUUID();
  meeting(slug, older, 'Họp kế hoạch quý', 6, ['Chiết khấu 10% cho khách cũ', 'Dừng chạy quảng cáo tháng này']);
  meeting(slug, newer, 'Họp giao ban tuần', 1, ['Tăng giá gói cơ bản 5%']);

  await page.goto(`/o/${slug}/meetings`);
  await page.getByTestId('meetings-tab-decisions').click();
  const panel = page.getByTestId('meeting-decisions');

  await test.step('the decisions are there, the newest meeting first and in the order of its minutes', async () => {
    const cards = panel.getByTestId('decision-card');
    await expect(cards).toHaveCount(3, { timeout: 30_000 });
    await expect(cards.nth(0)).toContainText('Tăng giá gói cơ bản 5%');
    await expect(cards.nth(1)).toContainText('Chiết khấu 10% cho khách cũ');
    await expect(cards.nth(2)).toContainText('Dừng chạy quảng cáo tháng này');
    await expect(cards.nth(0).getByTestId('decision-meeting-link')).toContainText('Họp giao ban tuần');
  });

  await test.step('words typed with no marks find the decision, and the filter clears', async () => {
    await panel.getByLabel('Tìm trong các quyết định').fill('chiet khau');
    await panel.getByRole('button', { name: 'Tìm', exact: true }).click();
    await expect(panel.getByTestId('decision-card')).toHaveCount(1);
    await expect(panel.getByTestId('decision-card')).toContainText('Chiết khấu 10% cho khách cũ');
    await panel.getByLabel('Tìm trong các quyết định').fill('khong co tu nay');
    await panel.getByRole('button', { name: 'Tìm', exact: true }).click();
    await expect(panel).toContainText('Không có quyết định nào khớp các bộ lọc này');
    await panel.getByRole('button', { name: 'Bỏ các bộ lọc' }).click();
    await expect(panel.getByTestId('decision-card')).toHaveCount(3);
  });

  await test.step('a phone shows the cards stacked, with no sideways scroll, and the controls are 44 px tall', async () => {
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(panel.getByTestId('decision-card')).toHaveCount(3);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const search = await panel.getByRole('button', { name: 'Tìm', exact: true }).boundingBox();
    expect(search?.height ?? 0).toBeGreaterThanOrEqual(44);
    const first = await panel.getByTestId('decision-card').nth(0).boundingBox();
    const second = await panel.getByTestId('decision-card').nth(1).boundingBox();
    expect((second?.y ?? 0) - (first?.y ?? 0)).toBeGreaterThan(0);
    expect(Math.abs((second?.x ?? 0) - (first?.x ?? 0))).toBeLessThan(2);
  });

  await test.step('the card opens its meeting', async () => {
    await panel.getByTestId('decision-card').nth(0).getByTestId('decision-meeting-link').click();
    await expect(page).toHaveURL(new RegExp(`/meetings/${newer}`));
  });
});
