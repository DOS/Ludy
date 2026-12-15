// SPDX-License-Identifier: AGPL-3.0-only
// Quick share of the minutes, end to end (Meetings #8747, #8908): the recorder opens "Gửi biên bản" on a meeting page, the "Zalo & Sao chép" tab shows the plain text of the published minutes built by code
// (title, summary, decisions, action items with who and when), "Sao chép biên bản" puts that very text on the clipboard and says so, the link tab asks for a published minutes before it offers a link, and a
// colleague who only reads the meeting is not offered the button. No AI is involved and nothing is sent. The meetings and their results are written straight to the database. Its own users and org.
import { expect, test } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test('the recorder copies the minutes as plain text from the quick share sheet, the link tab needs published minutes, and a reader has no button (#8747)', async ({ browser, page }) => {
  test.setTimeout(150_000);
  const ownerEmail = newEmail('quick-share-owner');
  const lanEmail = newEmail('quick-share-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Gửi Biên Bản');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

  const full = seedMeeting(slug, ownerEmail, 'Họp chốt giá', { visibility: 'org' });
  publishOutcome(full, ['Giảm chiết khấu 5% cho khách cũ'], ['Gửi bảng giá mới'], 'Lan');
  // The helper gives the item to the recorder as a member; the copied text names a member as the org knows them, so the item is left as spoken ("Lan") to keep the expected text fixed.
  exec(`UPDATE ludy_meetings.action_item SET who_parsed = NULL WHERE meeting_id = :'id'::uuid`, { id: full });
  // A meeting with one published action item and no published minutes: there is something to copy, and no link to make yet.
  const items = seedMeeting(slug, ownerEmail, 'Họp chưa có biên bản');
  exec(
    `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted, transcript_seconds)
     SELECT m.org_id, gen_random_uuid(), m.id, 'Gọi lại khách cũ', 'Lan', NULL, 'thứ sáu', 'published', 'suggested', false, 10 FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: items },
  );

  await page.goto(`/${slug}/meetings/${full}`);
  const trigger = page.getByTestId('meeting-quick-share-trigger');
  const sheet = page.getByTestId('meeting-quick-share-sheet');
  const preview = sheet.getByTestId('quick-share-copy-preview');
  const status = sheet.getByTestId('quick-share-copy-status');

  await test.step('the sheet opens with its three channels', async () => {
    await trigger.click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('quick-share-tab-email')).toBeVisible();
    await expect(sheet.getByTestId('quick-share-tab-link')).toBeVisible();
    await expect(sheet.getByTestId('quick-share-tab-zalo')).toBeVisible();
  });

  await test.step('the text tab shows the published minutes as plain text built by code', async () => {
    await sheet.getByTestId('quick-share-tab-zalo').click();
    await expect(sheet.getByTestId('quick-share-copy-card')).toContainText('Đã xuất bản');
    await expect(preview).toHaveValue(
      ['Họp chốt giá', 'Tóm tắt:\nTóm tắt cuộc họp', 'Quyết định:\n1. Giảm chiết khấu 5% cho khách cũ', 'Việc cần làm:\n1. Gửi bảng giá mới (Lan · Hạn: thứ sáu)'].join('\n\n'),
    );
    await expect(status).toHaveText('');
  });

  await test.step('the copy button puts that text on the clipboard and says so', async () => {
    await sheet.getByTestId('quick-share-copy-btn').click();
    await expect(status).toHaveText('Đã sao chép biên bản.');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(await preview.inputValue());
  });

  await test.step('published minutes give the link tab its panel, not the notice to publish first', async () => {
    await sheet.getByTestId('quick-share-tab-link').click();
    await expect(sheet.getByTestId('quick-share-panel-link')).toBeVisible();
    await expect(sheet.getByTestId('quick-share-link-unpublished')).toHaveCount(0);
  });

  await test.step('closing the sheet and opening it again clears the copied notice', async () => {
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await trigger.click();
    await sheet.getByTestId('quick-share-tab-zalo').click();
    await expect(status).toHaveText('');
  });

  await test.step('a meeting with no published minutes asks to publish them before a link, and still copies what is published', async () => {
    await page.goto(`/${slug}/meetings/${items}`);
    await page.getByTestId('meeting-quick-share-trigger').click();
    await sheet.getByTestId('quick-share-tab-link').click();
    await expect(sheet.getByTestId('quick-share-link-unpublished')).toContainText('Cần xuất bản biên bản trước');
    await sheet.getByTestId('quick-share-tab-zalo').click();
    await expect(preview).toHaveValue('Họp chưa có biên bản\n\nViệc cần làm:\n1. Gọi lại khách cũ (Lan · Hạn: thứ sáu)');
  });

  await test.step('a colleague who only reads the meeting is not offered the button', async () => {
    const lanPage = await signInColleague(browser, slug, lanEmail);
    try {
      await lanPage.goto(`/${slug}/meetings/${full}`);
      await expect(lanPage.getByTestId('meeting-results')).toBeVisible();
      await expect(lanPage.getByTestId('meeting-quick-share-trigger')).toHaveCount(0);
    } finally {
      await lanPage.close();
    }
  });
});
