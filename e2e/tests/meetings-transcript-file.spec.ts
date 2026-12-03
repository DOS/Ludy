// SPDX-License-Identifier: AGPL-3.0-only
// A transcript file the recorder already has, imported end to end with no AI (#6177). A person picks a .vtt on the new meeting form; a file that is refused is explained at once and chooses nothing; a good one is read
// (the count of lines shows, the title fills from the file name, the recording inputs turn off), the consent step is the upload's own, and the meeting opens with the lines stored as the imported file's: tainted, source
// `file`, labelled on the page as not written by Ludy. The stack has no model, so the summary is the manual path of the same screens. Its own user, created confirmed without the sign-up form.
import { expect, test } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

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
