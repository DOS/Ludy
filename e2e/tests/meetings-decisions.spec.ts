// SPDX-License-Identifier: AGPL-3.0-only
// The decision register end to end (Meetings #6257, slice 1): the Quyết định tab of the Meetings screen lists the decisions of the published minutes, newest meeting first; words typed with no Vietnamese marks
// find a decision; a card opens its meeting; a phone shows cards that stack with no sideways scroll. The meetings and their minutes are written straight to the database (the stack has no model, and the
// screens that write them are covered elsewhere). Its own user, created confirmed.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

// A meeting of the org's owner, 09:00 in Vietnam `daysAgo` days ago, readable by the whole org, with the decisions of its published minutes.
function meeting(slug: string, id: string, title: string, daysAgo: number, decisions: string[], seriesId: string | null = null): void {
  exec(
    `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
     SELECT t.org_id, :'mid'::uuid, :'title', 'vi', ((now() at time zone 'Asia/Ho_Chi_Minh')::date - (:'ago')::int)::timestamp at time zone 'Asia/Ho_Chi_Minh' + interval '9 hours', ((now() at time zone 'Asia/Ho_Chi_Minh')::date - (:'ago')::int)::timestamp at time zone 'Asia/Ho_Chi_Minh' + interval '10 hours', 3600, m.user_id, 'org', 'ready', 'told_at_start', m.user_id, now(), '1.0', current_date + 20, current_date + 365, nullif(:'series', '')::uuid
     FROM ludy_kernel.tenant t JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner' WHERE t.slug = :'slug'`,
    { mid: id, title, ago: String(daysAgo), slug, series: seriesId ?? '' },
  );
  exec(
    `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
     SELECT t.org_id, :'mid'::uuid, 'Tóm tắt', :'decisions'::jsonb, 'manual', 'published', false FROM ludy_kernel.tenant t WHERE t.slug = :'slug'`,
    { mid: id, decisions: JSON.stringify(decisions), slug },
  );
}

function vnDay(daysAgo: number): string {
  const vnNow = new Date(Date.now() + 7 * 3_600_000 - daysAgo * 86_400_000);
  return vnNow.toISOString().slice(0, 10);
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

test('the Quyết định tab filters by series, linked deal, and date range, validates date order, and pages through results (#6257)', async ({ page }) => {
  await signInNewUser(page, newEmail('meetings-decisions-filters'));
  const slug = await createOrg(page, 'Công ty Lọc Sổ Quyết Định');
  const seriesA = randomUUID();
  const seriesB = randomUUID();
  const dealId = randomUUID();
  const meetingA1 = randomUUID();
  const meetingA2 = randomUUID();
  const meetingB1 = randomUUID();

  const a1Decisions = Array.from({ length: 20 }, (_, i) => `QĐ Chuỗi A Cơ hội ${String(i + 1).padStart(2, '0')}`);
  const a2Decisions = Array.from({ length: 10 }, (_, i) => `QĐ Chuỗi A Chung ${String(i + 21).padStart(2, '0')}`);
  const b1Decisions = Array.from({ length: 5 }, (_, i) => `QĐ Chuỗi B Mới ${String(i + 31).padStart(2, '0')}`);

  meeting(slug, meetingA1, 'Họp Chuỗi A Có Cơ Hội', 12, a1Decisions, seriesA);
  meeting(slug, meetingA2, 'Họp Chuỗi A Tuần Trước', 5, a2Decisions, seriesA);
  meeting(slug, meetingB1, 'Họp Chuỗi B Hôm Qua', 1, b1Decisions, seriesB);

  exec(
    `WITH o AS (
       SELECT t.org_id, m.user_id AS owner_id
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner'
       WHERE t.slug = :'slug'
       LIMIT 1
     ),
     p AS (
       INSERT INTO ludy_kernel.party (org_id, kind, name)
       SELECT org_id, 'organization', 'Khách Hàng Hợp Đồng Lớn' FROM o RETURNING org_id, id
     ),
     st AS (
       INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position)
       SELECT o.org_id, 'Mới', 'open', 1 FROM o
       WHERE NOT EXISTS (SELECT 1 FROM ludy_crm.pipeline_stage s WHERE s.org_id = o.org_id AND s.kind = 'open')
       RETURNING org_id, id AS stage_id
     ),
     st_pick AS (
       SELECT stage_id FROM st
       UNION ALL
       SELECT s.id FROM ludy_crm.pipeline_stage s JOIN o USING (org_id) WHERE s.kind = 'open'
       LIMIT 1
     ),
     d AS (
       INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by)
       SELECT o.org_id, :'dealId'::uuid, p.id, 'Gói Triển Khai Năm', 50000000, st_pick.stage_id, 'a0', o.owner_id, o.owner_id
       FROM o JOIN p USING (org_id) CROSS JOIN st_pick
       RETURNING org_id, id
     )
     INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, deal_id, created_by)
     SELECT d.org_id, gen_random_uuid(), :'mid'::uuid, d.id, o.owner_id
     FROM d JOIN o USING (org_id)`,
    { slug, dealId, mid: meetingA1 },
  );

  await page.goto(`/o/${slug}/meetings`);
  await page.getByTestId('meetings-tab-decisions').click();
  const panel = page.getByTestId('meeting-decisions');
  const cards = panel.getByTestId('decision-card');

  await test.step('pagination: page 1 shows 30 decisions, Next opens page 2 (offset 30) with 5, Previous returns to page 1', async () => {
    await expect(cards).toHaveCount(30, { timeout: 30_000 });
    await expect(panel.getByText('Trang 1')).toBeVisible();
    await expect(cards.nth(0)).toContainText('QĐ Chuỗi B Mới 31');
    const prevBtn = panel.getByRole('button', { name: 'Trước', exact: true });
    const nextBtn = panel.getByRole('button', { name: 'Sau', exact: true });
    await expect(prevBtn).toBeDisabled();
    await expect(nextBtn).toBeEnabled();

    await nextBtn.click();
    await expect(panel.getByText('Trang 2')).toBeVisible();
    await expect(cards).toHaveCount(5);
    await expect(cards.nth(0)).toContainText('QĐ Chuỗi A Cơ hội 16');
    await expect(cards.nth(4)).toContainText('QĐ Chuỗi A Cơ hội 20');
    await expect(prevBtn).toBeEnabled();
    await expect(nextBtn).toBeDisabled();

    await prevBtn.click();
    await expect(panel.getByText('Trang 1')).toBeVisible();
    await expect(cards).toHaveCount(30);
  });

  await test.step('series filter and deal filter narrow decisions accurately and clear resets', async () => {
    await panel.getByLabel('Chuỗi cuộc họp').selectOption(seriesA);
    await expect(cards).toHaveCount(30);
    await expect(cards.nth(0)).toContainText('QĐ Chuỗi A Chung 21');
    await expect(panel).not.toContainText('QĐ Chuỗi B Mới');

    const dealSelect = panel.getByLabel('Cơ hội gắn kèm');
    await expect(dealSelect).toBeVisible({ timeout: 30_000 });
    await dealSelect.selectOption(dealId);
    await expect(cards).toHaveCount(20);
    await expect(cards.nth(0)).toContainText('QĐ Chuỗi A Cơ hội 01');
    await expect(panel).not.toContainText('QĐ Chuỗi A Chung');

    await panel.getByRole('button', { name: 'Bỏ các bộ lọc' }).click();
    await expect(cards).toHaveCount(30);
    await expect(cards.nth(0)).toContainText('QĐ Chuỗi B Mới 31');
  });

  await test.step('date range filter narrows by heldOn and inverted range shows validation error', async () => {
    await panel.getByLabel('Họp từ ngày').fill(vnDay(7));
    await panel.getByLabel('Họp đến ngày').fill(vnDay(0));
    await expect(cards).toHaveCount(15);
    await expect(cards.nth(0)).toContainText('QĐ Chuỗi B Mới 31');
    await expect(panel).not.toContainText('QĐ Chuỗi A Cơ hội');

    await panel.getByLabel('Họp từ ngày').fill(vnDay(0));
    await panel.getByLabel('Họp đến ngày').fill(vnDay(7));
    await expect(panel.getByText('Ngày đầu sau ngày cuối: hãy đổi một trong hai.')).toBeVisible();

    await panel.getByRole('button', { name: 'Bỏ các bộ lọc' }).click();
    await expect(cards).toHaveCount(30);
  });
});
