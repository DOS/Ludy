// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 14A Slice 1 (#6750, Refs #6748, ADR-0067 D-1):
// 1) Recorder publishes reviewed summary + action items with default-checked "Tạo Ghi chú + Việc cá nhân",
//    creating an org/private note (matching meeting visibility #6108) and personal to-dos in My Work.
// 2) Attendee / recorder uses 1-click "Lưu thành việc của tôi" -> shows "Đã lưu vào việc của tôi" linking to /my-work,
//    persisting idempotently across reloads without creating duplicate notes or to-dos.
// 3) Desktop + 360px mobile viewport WCAG 2.2 AA & >= 44px tap target verification, zero console/page errors.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

async function auditScreen(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${label}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }
  const wcag = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('meeting publish handoff + 1-click personal todo save works on desktop and 360px mobile (#6750)', async ({ page }) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('handoff-s1');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Handoff 14A');

  // Seed an attendees-only meeting with draft summary + 2 action items (AI-off manual workflow).
  const meetingId = seedMeeting(slug, email, 'Họp triển khai Wave 14A', { visibility: 'attendees' });
  exec(
    `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
     SELECT m.org_id, m.id, 'Chốt lộ trình bàn giao tính năng mới.', '["Ưu tiên mobile 360px"]'::jsonb, 'manual', 'draft', false
       FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: meetingId },
  );
  exec(
    `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted)
     SELECT m.org_id, gen_random_uuid(), m.id, 'Kiểm tra lịch bàn giao', 'Tôi', m.recorder_user_id, 'thứ sáu', 'draft', 'suggested', false
       FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: meetingId },
  );
  exec(
    `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted)
     SELECT m.org_id, gen_random_uuid(), m.id, 'Gửi tài liệu cho khách', '', NULL, '', 'draft', 'suggested', false
       FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: meetingId },
  );

  await test.step('publish modal checkbox is default-checked and creates private Note + personal to-dos', async () => {
    await page.goto(`/o/${slug}/meetings/${meetingId}`);
    const resultsCard = page.getByTestId('meeting-results');
    await expect(resultsCard).toBeVisible();

    const checkbox = resultsCard.getByTestId('publish-handoff-checkbox');
    await expect(checkbox).toBeVisible();
    await expect(checkbox).toBeChecked();

    await resultsCard.getByRole('button', { name: 'Chia sẻ cho người dự họp' }).click();

    await expect(resultsCard.getByTestId('saved-summary-note')).toBeVisible();
    await expect(resultsCard.getByTestId('saved-as-personal-todo')).toHaveCount(2);
    await expect(resultsCard.getByTestId('save-as-personal-todo')).toHaveCount(0);

    // #6108: attendees-only meeting created a private note; DB holds 1 note and 2 personal to-dos.
    const noteRows = sql<{ visibility: string }>(
      `SELECT visibility FROM ludy_notes.note WHERE source_meeting_id = :'id'::uuid AND source_kind = 'summary' AND deleted_at IS NULL`,
      { id: meetingId },
    );
    expect(noteRows).toEqual([{ visibility: 'private' }]);

    const todoRows = sql<{ title: string }>(
      `SELECT title FROM ludy_notes.todo WHERE source_meeting_id = :'id'::uuid AND deleted_at IS NULL ORDER BY title`,
      { id: meetingId },
    );
    expect(todoRows).toEqual([{ title: 'Gửi tài liệu cho khách' }, { title: 'Kiểm tra lịch bàn giao' }]);
  });

  await test.step('clicking save note + my work or reloading remains idempotent without duplicates', async () => {
    await page.reload();
    const resultsCard = page.getByTestId('meeting-results');
    await expect(resultsCard.getByTestId('saved-summary-note')).toBeVisible();
    await expect(resultsCard.getByTestId('saved-as-personal-todo')).toHaveCount(2);

    // Click "Lưu thành Ghi chú + Việc của tôi" and verify DB counts stay 1 note and 2 to-dos.
    await resultsCard.getByTestId('save-summary-and-todos').click();
    await expect(resultsCard.getByTestId('saved-summary-my-work-link')).toBeVisible();
    const noteCount = sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_notes.note WHERE source_meeting_id = :'id'::uuid AND source_kind = 'summary' AND deleted_at IS NULL`,
      { id: meetingId },
    );
    expect(Number(noteCount[0]?.n ?? '0')).toBe(1);
    const todoCount = sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_notes.todo WHERE source_meeting_id = :'id'::uuid AND deleted_at IS NULL`,
      { id: meetingId },
    );
    expect(Number(todoCount[0]?.n ?? '0')).toBe(2);

    // Navigate via the "Mở Việc của tôi" link and confirm both personal to-dos appear in My Work.
    await resultsCard.getByTestId('saved-as-personal-todo').first().getByRole('link', { name: 'Mở Việc của tôi' }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/my-work$`));
    await expect(page.getByTestId('todo-row').filter({ hasText: 'Kiểm tra lịch bàn giao' })).toBeVisible();
    await expect(page.getByTestId('todo-row').filter({ hasText: 'Gửi tài liệu cho khách' })).toBeVisible();
  });

  await test.step('1-click per-item save on a second meeting + 360px mobile WCAG 2.2 AA and tap target check', async () => {
    const secondMeetingId = seedMeeting(slug, email, 'Họp mobile 360px', { visibility: 'org' });
    exec(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
       SELECT m.org_id, m.id, 'Tóm tắt họp kiểm tra giao diện di động.', '[]'::jsonb, 'manual', 'published', false
         FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
      { id: secondMeetingId },
    );
    exec(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted)
       SELECT m.org_id, gen_random_uuid(), m.id, 'Kiểm tra nút bấm 44px', '', NULL, '', 'published', 'suggested', false
         FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
      { id: secondMeetingId },
    );

    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/o/${slug}/meetings/${secondMeetingId}`);
    const resultsCard = page.getByTestId('meeting-results');
    await expect(resultsCard).toBeVisible();

    const saveItemBtn = resultsCard.getByTestId('save-as-personal-todo');
    await expect(saveItemBtn).toBeVisible();
    const btnBox = await saveItemBtn.boundingBox();
    expect(btnBox && btnBox.height >= 44).toBe(true);

    const summaryNoteBtn = resultsCard.getByTestId('save-summary-as-note');
    const summaryBtnBox = await summaryNoteBtn.boundingBox();
    expect(summaryBtnBox && summaryBtnBox.height >= 44).toBe(true);

    const problems = await auditScreen(page, 'mobile-360-before-save');
    await saveItemBtn.click();
    await expect(resultsCard.getByTestId('saved-as-personal-todo')).toBeVisible();
    const linkBox = await resultsCard.getByTestId('saved-as-personal-todo').getByRole('link', { name: 'Mở Việc của tôi' }).boundingBox();
    expect(linkBox && linkBox.height >= 44).toBe(true);
    problems.push(...(await auditScreen(page, 'mobile-360-after-save')));

    expect(problems).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
