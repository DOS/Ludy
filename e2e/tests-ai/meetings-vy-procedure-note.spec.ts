// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888), end to end against the FAKE model: one click has the recorder's own Vy propose a procedure, the proposal is shown first as Vy's draft (the run keeps the same proposal in its private
// result, and no note exists), the checks keep three steps and count the three they dropped, a time opens the transcript at the line a step rests on, and only the recorder's explicit save, which names the run,
// makes ONE private note linked to the meeting whose body code wrote. A model whose every step is refused is told in words, with no save to press. What the model says is chosen by a scenario token in the stored transcript (e2e/fake-model/fixtures.ts, checked
// by tools/test/fake-model.test.ts against the product's own checks). Its own user and org, created without the sign-up form.
import { expect, test } from '@playwright/test';
import { SCENARIO_TOKENS, TRANSCRIPT } from '../fake-model/fixtures.ts';
import { exec, sql } from '../lib/db.ts';
import { runRows, runsOf, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const withToken = (token: keyof typeof SCENARIO_TOKENS) => [...TRANSCRIPT, { from: 30, to: 40, who: 'Hà', said: `Chốt giá cho khách ${SCENARIO_TOKENS[token]}` }];
const notesOf = (meetingId: string) =>
  sql<{ title: string; body: string; visibility: string; tainted: boolean }>(`SELECT n.title, n.body, n.visibility, n.tainted FROM ludy_notes.note n WHERE n.source_meeting_id = :'id'::uuid`, { id: meetingId });

test('"Viết thành quy trình": the proposal is shown first and stores nothing, a time opens the line, the save makes one private note, and a refused proposal has no save (#5888)', async ({ page }) => {
  const email = newEmail('meetings-procedure');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Quy Trình');
  const good = seedMeeting(slug, email, 'Họp chốt quy trình báo giá');
  const refused = seedMeeting(slug, email, 'Họp không có bước nào dùng được', { segments: withToken('bad') });
  const card = page.getByTestId('meeting-procedure');
  const run = page.getByTestId('procedure-run');

  await test.step('opening the meeting shows the button and runs nothing', async () => {
    await page.goto(`/${slug}/meetings/${good}`);
    await page.getByTestId('meeting-detail-tab-followup').click();
    await expect(card).toBeVisible();
    await expect(run).toHaveText('Viết thành quy trình');
    await expect(page.getByTestId('procedure-proposal')).toHaveCount(0);
    expect(runsOf(slug, 'meetings.procedure')).toBe(0);
    expect(notesOf(good)).toEqual([]);
  });

  await test.step('one click makes one run: the proposal is shown as Vy\'s draft, the address, the invented figure and the missing second are counted and not shown, and nothing is saved', async () => {
    await run.click();
    const proposal = page.getByTestId('procedure-proposal');
    await expect(proposal).toBeVisible();
    await expect(page.getByTestId('procedure-draft')).toHaveText('Đề xuất của Vy');
    await expect(page.getByTestId('procedure-title')).toHaveText('Quy trình báo giá cho khách A');
    await expect(page.getByTestId('procedure-step')).toHaveCount(3);
    await expect(page.getByTestId('procedure-step').nth(1)).toContainText('Gửi báo giá vào thứ sáu.');
    await expect(page.getByTestId('procedure-step').nth(1)).toContainText('Người làm: Nam');
    await expect(proposal).toContainText('Đã bỏ 3 bước của Vy vì không qua được các bước kiểm tra.');
    await expect(proposal).not.toContainText('nam@example.com');
    await expect(proposal).not.toContainText('3.000.000');
    await expect(proposal).toContainText('chưa thành ghi chú');
    expect(runsOf(slug, 'meetings.procedure')).toBe(1);
    // The run's private result holds the checked proposal and the fingerprint of the lines, never the dropped steps, and no note exists before the save.
    const rows = runRows(slug, 'meetings.procedure');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body ?? '').toContain('Gửi báo giá vào thứ sáu.');
    expect(rows[0]?.body ?? '').toContain('transcriptHash');
    expect(rows[0]?.body ?? '').not.toContain('nam@example.com');
    expect(notesOf(good)).toEqual([]);
  });

  await test.step('the time of a step opens the transcript at the line it rests on, and runs nothing', async () => {
    await page.getByTestId('procedure-step').nth(1).getByTestId('procedure-jump').click();
    await expect(page.locator('[data-testid="transcript-line"][aria-current="location"]')).toContainText('Em sẽ gửi báo giá vào thứ sáu.');
    expect(runsOf(slug, 'meetings.procedure')).toBe(1);
  });

  await test.step('the explicit save makes one private, tainted note linked to the meeting with the body code wrote, and the card links to it', async () => {
    await page.getByTestId('meeting-detail-tab-followup').click();
    await page.getByTestId('procedure-save').click();
    await expect(page.getByTestId('procedure-saved')).toContainText('Đã lưu thành ghi chú riêng của bạn.');
    await expect(page.getByTestId('procedure-note-link')).toBeVisible();
    await expect(page.getByTestId('procedure-save')).toHaveCount(0);
    const notes = notesOf(good);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'Quy trình báo giá cho khách A', visibility: 'private', tainted: true });
    expect(notes[0]?.body).toBe('1. Chốt giá cũ cho khách A. (Hà, 00:00)\n2. Gửi báo giá vào thứ sáu. (Nam, 00:10)\n3. Họp tiếp vào tuần sau. (00:20)');
    expect(runsOf(slug, 'meetings.procedure')).toBe(1);
  });

  await test.step('when every step is refused the recorder is told so in words, with no save to press and no note', async () => {
    await page.goto(`/${slug}/meetings/${refused}`);
    await page.getByTestId('meeting-detail-tab-followup').click();
    await run.click();
    await expect(page.getByTestId('procedure-refused')).toContainText('Các bước Vy viết không qua được các bước kiểm tra nên chưa có đề xuất nào.');
    await expect(page.getByTestId('procedure-step')).toHaveCount(0);
    await expect(page.getByTestId('procedure-save')).toHaveCount(0);
    expect(runsOf(slug, 'meetings.procedure')).toBe(2);
    // A refused proposal keeps nothing to save: its result holds no step.
    for (const row of runRows(slug, 'meetings.procedure').slice(1)) expect(row.body ?? '').not.toContain('Chốt giá cũ');
    expect(notesOf(refused)).toEqual([]);
  });
});

test('the saved procedure is the recorder\'s private note marked as AI, a reader of the meeting does not see it, and it goes when the meeting is deleted (#5888)', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const email = newEmail('meetings-procedure-private');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Quy Trình Riêng');

  // A second member with a browser of their own, who is a reader of the recorder's meeting.
  const reader = newEmail('meetings-procedure-reader');
  const readerContext = await browser.newContext({ baseURL: new URL(page.url()).origin, locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh' });
  try {
    const readerPage = await readerContext.newPage();
    await signInNewUser(readerPage, reader);
    await expect.poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: reader }).length).toBe(1);
    exec(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
      { slug, email: reader },
    );
    const meetingId = seedMeeting(slug, email, 'Họp hướng dẫn nhân viên mới', { readers: [reader] });
    const noteIdOf = () => sql<{ id: string }>(`SELECT n.id FROM ludy_notes.note n WHERE n.source_meeting_id = :'id'::uuid`, { id: meetingId })[0]?.id ?? '';

    await test.step('the recorder asks for the procedure and saves it: one private note, tainted, whose link opens it in Notes with the AI mark and its hint', async () => {
      await page.goto(`/${slug}/meetings/${meetingId}`);
      await page.getByTestId('meeting-detail-tab-followup').click();
      await page.getByTestId('procedure-run').click();
      await expect(page.getByTestId('procedure-proposal')).toBeVisible();
      await page.getByTestId('procedure-save').click();
      await expect(page.getByTestId('procedure-saved')).toBeVisible();
      expect(notesOf(meetingId)).toHaveLength(1);
      expect(notesOf(meetingId)[0]).toMatchObject({ visibility: 'private', tainted: true });
      await page.getByTestId('procedure-note-link').click();
      await expect(page).toHaveURL(new RegExp(`/${slug}/notes\\?note=${noteIdOf()}`));
      await expect(page.getByTestId('note-tainted-hint')).toBeVisible();
      await expect(page.getByTestId('note-ai-badge')).toBeVisible();
      await expect(page.getByRole('article').getByText('Riêng tư', { exact: true })).toBeVisible();
      const row = page.getByTestId('note-row').filter({ hasText: 'Quy trình báo giá cho khách A' });
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('SOP');
    });

    await test.step('a member who reads the meeting has no button to press, sees no such note in Notes and cannot open it by its address', async () => {
      await readerPage.goto(`/${slug}/meetings/${meetingId}`);
      await expect(readerPage.getByTestId('meeting-links')).toBeVisible();
      await expect(readerPage.getByTestId('meeting-procedure')).toHaveCount(0);
      // The list itself must have answered before "nothing" means anything: wait for `notes.list`, then for the empty state of a member who owns no note.
      const listed = readerPage.waitForResponse((r) => r.url().includes('/api/rpc/notes/list') && r.status() === 200);
      await readerPage.goto(`/${slug}/notes`);
      await listed;
      await expect(readerPage.getByText('Chưa có ghi chú nào', { exact: true })).toBeVisible();
      await expect(readerPage.getByTestId('note-row')).toHaveCount(0);
      const listedAgain = readerPage.waitForResponse((r) => r.url().includes('/api/rpc/notes/list') && r.status() === 200);
      await readerPage.goto(`/${slug}/notes?note=${noteIdOf()}`);
      await listedAgain;
      await expect(readerPage.getByTestId('note-row')).toHaveCount(0);
      await expect(readerPage.getByTestId('note-tainted-hint')).toHaveCount(0);
      await expect(readerPage.getByText('Quy trình báo giá cho khách A')).toHaveCount(0);
      await expect(readerPage.getByText('Chốt giá cũ cho khách A')).toHaveCount(0);
    });

    await test.step('deleting the meeting deletes the note with it: the transcript text it came from is gone, and so is the copy', async () => {
      const noteId = noteIdOf();
      await page.goto(`/${slug}/meetings/${meetingId}`);
      await page.getByRole('button', { name: 'Xóa cuộc họp', exact: true }).click();
      await page.getByRole('button', { name: 'Tiêu hủy và xóa vĩnh viễn' }).click();
      await expect(page).toHaveURL(new RegExp(`/${slug}/meetings$`));
      expect(sql(`SELECT 1 FROM ludy_meetings.meeting WHERE id = :'id'::uuid`, { id: meetingId })).toEqual([]);
      expect(sql(`SELECT 1 FROM ludy_notes.note WHERE id = :'id'::uuid`, { id: noteId })).toEqual([]);
      const listedAfter = page.waitForResponse((r) => r.url().includes('/api/rpc/notes/list') && r.status() === 200);
      await page.goto(`/${slug}/notes`);
      await listedAfter;
      await expect(page.getByText('Chưa có ghi chú nào', { exact: true })).toBeVisible();
      await expect(page.getByTestId('note-row')).toHaveCount(0);
    });
  } finally {
    await readerContext.close();
  }
});
