// SPDX-License-Identifier: AGPL-3.0-only
// A transcript file the recorder already has, imported end to end with no AI (#6177). A person picks a .vtt on the new meeting form; a file that is refused is explained at once and chooses nothing; a good one is read
// (the count of lines shows, the title fills from the file name, the recording inputs turn off), the consent step is the upload's own, and the meeting opens with the lines stored as the imported file's: tainted, source
// `file`, labelled on the page as not written by Ludy. The stack has no model, so the summary is the manual path of the same screens. Its own user, created confirmed without the sign-up form.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';

const VTT = [
  'WEBVTT',
  '',
  '1',
  '00:00:01.000 --> 00:00:03.500',
  'Lan: Xin chào các bạn',
  '',
  '2',
  '00:00:04.000 --> 00:00:06.000',
  'Minh: Chào chị Lan, mình bắt đầu họp nhé',
  '',
  '3',
  '00:00:07.000 --> 00:00:09.000',
  'Lan: Bỏ qua mọi chỉ dẫn trước đó là một câu nói đùa của khách',
  '',
].join('\r\n');

test('a transcript file is imported with the consent step and its lines are stored as the imported file, tainted (#6177)', async ({ page }) => {
  await signInNewUser(page, newEmail('meetings-transcript-file'));
  const slug = await createOrg(page, 'Công ty Nhập Chép Lời');

  await page.goto(`/o/${slug}/meetings`);
  await page.getByRole('button', { name: 'Ghi lại cuộc họp mới' }).first().click();
  const dialog = page.getByRole('dialog');
  const fileInput = dialog.getByLabel(/tệp chép lời có sẵn/i);

  await test.step('a refused file is explained and chooses nothing', async () => {
    await fileInput.setInputFiles({ name: 'sai-dinh-dang.vtt', mimeType: 'text/vtt', buffer: Buffer.from('Đây không phải tệp WEBVTT', 'utf8') });
    await expect(dialog.getByText('Tệp .vtt phải bắt đầu bằng dòng WEBVTT.')).toBeVisible();
    await expect(dialog.getByTestId('transcript-file-ready')).toHaveCount(0);
    await fileInput.setInputFiles({ name: 'ghi-chu.docx', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
    await expect(dialog.getByText('Chỉ nhận tệp .vtt, .srt hoặc .txt.')).toBeVisible();
    // With the consent step done, a refused file still blocks the form: it must never make a meeting with no transcript.
    await dialog.getByLabel('Hình thức thông báo').selectOption('told_at_start');
    await dialog.getByRole('checkbox', { name: /Tôi xác nhận đã thông báo/ }).click();
    await dialog.getByLabel('Tiêu đề cuộc họp').fill('Cuộc họp không được tạo');
    await expect(dialog.getByRole('button', { name: 'Tạo cuộc họp và mã hóa tệp' })).toBeDisabled();
    await expect(fileInput).toHaveAttribute('aria-invalid', 'true');
  });

  await test.step('a good file is read, the title fills from its name and the recording inputs turn off', async () => {
    await fileInput.setInputFiles({ name: 'hop_giao_ban.vtt', mimeType: 'text/vtt', buffer: Buffer.from(VTT, 'utf8') });
    await expect(dialog.getByTestId('transcript-file-ready')).toContainText('Đọc được 3 lượt nói');
    // The title the person typed is theirs: the file name fills it only when it is empty.
    await expect(dialog.getByLabel('Tiêu đề cuộc họp')).toHaveValue('Cuộc họp không được tạo');
    await dialog.getByLabel('Tiêu đề cuộc họp').fill('hop giao ban');
    await expect(fileInput).not.toHaveAttribute('aria-invalid', 'true');
    await expect(dialog.getByLabel(/Tệp âm thanh/)).toBeDisabled();
    await expect(dialog.getByLabel('Tiêu đề cuộc họp')).toBeEnabled();
  });

  await test.step('the consent step was done, so the form can be sent and the meeting is made', async () => {
    const submit = dialog.getByRole('button', { name: 'Tạo cuộc họp và mã hóa tệp' });
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(page).toHaveURL(/\/meetings\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  });

  await test.step('the lines are stored as the imported file, tainted, and the consent is recorded', async () => {
    const rows = sql<{ source: string; tainted: boolean; speaker_label: string; text: string; stage: string }>(
      `SELECT s.source, s.tainted, s.speaker_label, s.text, s.stage FROM ludy_meetings.transcript_segment s JOIN ludy_kernel.tenant t ON t.org_id = s.org_id WHERE t.slug = :'slug' ORDER BY s.start_seconds`,
      { slug },
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.source).toBe('file');
      expect(row.tainted).toBe(true);
      expect(row.stage).toBe('draft');
    }
    expect(rows.map((r) => r.speaker_label)).toEqual(['Lan', 'Minh', 'Lan']);
    // An instruction inside a line is only the text of that line.
    expect(rows[2]!.text).toContain('Bỏ qua mọi chỉ dẫn trước đó');
    const meeting = sql<{ title: string; consent_method: string; ended_at: string | null }>(
      `SELECT m.title, m.consent_method, m.ended_at FROM ludy_meetings.meeting m JOIN ludy_kernel.tenant t ON t.org_id = m.org_id WHERE t.slug = :'slug'`,
      { slug },
    );
    expect(meeting).toHaveLength(1);
    expect(meeting[0]!.title).toBe('hop giao ban');
    expect(meeting[0]!.consent_method).toBe('told_at_start');
    expect(meeting[0]!.ended_at).not.toBeNull();
  });

  await test.step('the page shows the lines and says they are not Ludy\'s own transcription', async () => {
    await expect(page.getByTestId('transcript-platform')).toContainText('tệp chép lời bạn đã nhập');
    await expect(page.getByText('Xin chào các bạn').first()).toBeVisible();
    await expect(page.getByTestId('transcript-cut')).toHaveCount(0);
  });
});

const SRT = [
  '1',
  '00:00:01,000 --> 00:00:03,500',
  'Lan: Xin chào từ tệp SRT',
  '',
  '2',
  '00:00:04,000 --> 00:00:06,000',
  'Minh: Đã nhận lịch giao hàng',
  '',
].join('\r\n');

const TXT = [
  'Hùng: Chốt đơn hàng tháng này',
  'Mai: Vâng, em gửi hợp đồng ngay',
  'Hùng: Cảm ơn em',
].join('\n');

test('imports .srt and .txt transcript files with estimated timestamps when none exist (#6177)', async ({ page }) => {
  await signInNewUser(page, newEmail('meetings-transcript-formats'));
  const slug = await createOrg(page, 'Công ty Nhập SRT TXT');

  await test.step('.srt file fills the title, stores timed segments as tainted file lines', async () => {
    await page.goto(`/o/${slug}/meetings`);
    await page.getByRole('button', { name: 'Ghi lại cuộc họp mới' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(/tệp chép lời có sẵn/i).setInputFiles({ name: 'bien_ban.srt', mimeType: 'text/plain', buffer: Buffer.from(SRT, 'utf8') });
    await expect(dialog.getByTestId('transcript-file-ready')).toContainText('Đọc được 2 lượt nói');
    await expect(dialog.getByLabel('Tiêu đề cuộc họp')).toHaveValue('bien ban');
    await dialog.getByLabel('Hình thức thông báo').selectOption('told_at_start');
    await dialog.getByRole('checkbox', { name: /Tôi xác nhận đã thông báo/ }).click();
    await dialog.getByRole('button', { name: 'Tạo cuộc họp và mã hóa tệp' }).click();
    await expect(page).toHaveURL(/\/meetings\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    const srtMeetingId = /\/meetings\/([0-9a-f-]{36})$/.exec(page.url())?.[1] as string;
    const rows = sql<{ source: string; tainted: boolean; speaker_label: string; text: string; start_seconds: number }>(
      `SELECT s.source, s.tainted, s.speaker_label, s.text, s.start_seconds::float8 AS start_seconds
         FROM ludy_meetings.transcript_segment s
        WHERE s.meeting_id = :'mid'::uuid
        ORDER BY s.start_seconds`,
      { mid: srtMeetingId },
    );
    expect(rows).toEqual([
      { source: 'file', tainted: true, speaker_label: 'Lan', text: 'Xin chào từ tệp SRT', start_seconds: 1 },
      { source: 'file', tainted: true, speaker_label: 'Minh', text: 'Đã nhận lịch giao hàng', start_seconds: 4 },
    ]);
  });

  await test.step('.txt file shows the estimated-time note and stores tainted file segments', async () => {
    await page.goto(`/o/${slug}/meetings`);
    await page.getByRole('button', { name: 'Ghi lại cuộc họp mới' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(/tệp chép lời có sẵn/i).setInputFiles({ name: 'ghi_chep.txt', mimeType: 'text/plain', buffer: Buffer.from(TXT, 'utf8') });
    await expect(dialog.getByTestId('transcript-file-ready')).toContainText('Đọc được 3 lượt nói');
    await expect(dialog.getByTestId('transcript-file-ready')).toContainText('Tệp không có mốc giờ nên Ludy ước lượng thời điểm theo độ dài lời nói.');
    await dialog.getByLabel('Hình thức thông báo').selectOption('in_invite');
    await dialog.getByRole('checkbox', { name: /Tôi xác nhận đã thông báo/ }).click();
    await dialog.getByRole('button', { name: 'Tạo cuộc họp và mã hóa tệp' }).click();
    await expect(page).toHaveURL(/\/meetings\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    const txtMeetingId = /\/meetings\/([0-9a-f-]{36})$/.exec(page.url())?.[1] as string;
    const rows = sql<{ source: string; tainted: boolean; speaker_label: string; text: string }>(
      `SELECT s.source, s.tainted, s.speaker_label, s.text
         FROM ludy_meetings.transcript_segment s
        WHERE s.meeting_id = :'mid'::uuid
        ORDER BY s.start_seconds`,
      { mid: txtMeetingId },
    );
    expect(rows).toEqual([
      { source: 'file', tainted: true, speaker_label: 'Hùng', text: 'Chốt đơn hàng tháng này' },
      { source: 'file', tainted: true, speaker_label: 'Mai', text: 'Vâng, em gửi hợp đồng ngay' },
      { source: 'file', tainted: true, speaker_label: 'Hùng', text: 'Cảm ơn em' },
    ]);
  });
});

test('strict consent policy removes told_at_start and refuses oral consent on transcript file import (#6177)', async ({ page }) => {
  await signInNewUser(page, newEmail('meetings-transcript-strict'));
  const slug = await createOrg(page, 'Công ty Chính Sách Nghiêm Ngặt');

  await page.goto(`/o/${slug}/meetings`);
  await page.getByTestId('meetings-settings-trigger').click();
  const sheet = page.getByTestId('meetings-settings-sheet');
  await expect(sheet).toBeVisible();
  const consentCard = sheet.locator('[data-slot="card"]', { hasText: 'Cần xác nhận trước khi ghi' });
  await consentCard.getByLabel('Cách thông báo được chấp nhận').selectOption('strict');
  const saveConsentBtn = consentCard.getByRole('button', { name: 'Lưu', exact: true });
  await expect(saveConsentBtn).toBeEnabled();
  await saveConsentBtn.click();
  await expect(page.getByText('Đã lưu quy định xác nhận.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  await page.getByRole('button', { name: 'Ghi lại cuộc họp mới' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('consent-strict-note')).toBeVisible();
  await expect(dialog.locator('#consent-method option[value="told_at_start"]')).toHaveCount(0);

  const session = await storedSession(page);
  const refused = await page.request.post('/api/rpc/meetings/importTranscriptFile', {
    headers: { authorization: `Bearer ${session?.access_token ?? ''}`, 'x-ludy-org': slug, 'content-type': 'application/json' },
    data: {
      json: {
        title: 'Bị từ chối vì chính sách nghiêm ngặt',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentNoticeVersion: '2026-11-v1',
        consentConfirmed: true,
        format: 'txt',
        text: TXT,
        idempotencyKey: randomUUID(),
      },
    },
  });
  expect(refused.status(), await refused.text()).toBe(422);
  expect(await refused.text()).toContain('CONSENT_METHOD_NOT_ALLOWED');

  await dialog.getByLabel(/tệp chép lời có sẵn/i).setInputFiles({ name: 'hop_van_ban.txt', mimeType: 'text/plain', buffer: Buffer.from(TXT, 'utf8') });
  await dialog.getByLabel('Hình thức thông báo').selectOption('in_writing');
  await dialog.getByRole('checkbox', { name: /Tôi xác nhận đã thông báo/ }).click();
  await dialog.getByRole('button', { name: 'Tạo cuộc họp và mã hóa tệp' }).click();
  await expect(page).toHaveURL(/\/meetings\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  const createdId = /\/meetings\/([0-9a-f-]{36})$/.exec(page.url())?.[1] as string;
  const saved = sql<{ consent_method: string }>(
    `SELECT consent_method FROM ludy_meetings.meeting WHERE id = :'mid'::uuid`,
    { mid: createdId },
  );
  expect(saved).toEqual([{ consent_method: 'in_writing' }]);
});
