// SPDX-License-Identifier: AGPL-3.0-only
// The translation of the shared minutes with AI off, end to end (Meetings E1 #3184, #4777, #8238, #8908): the recorder writes the English version by hand ("Tự viết và đăng bản dịch"), the publish waits until
// every part has text, the stored version holds the parts in the order of the minutes, a colleague who reads the meeting gets a switch beside the original and reads the version on her own choice, is told a shared
// translation exists and that Vy translation is not turned on here, and the recorder takes the version down again (the switch goes). No AI is involved (the default stack has no model). The meeting and its
// published minutes are written straight to the database. Its own users and org.
import { expect, test } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

// The summary the seeding helper gives every meeting it publishes.
const ORIGINAL_SUMMARY = 'Tóm tắt cuộc họp';
const DECISION = 'Chốt giá mới cho quý bốn';
const ITEM = 'Gửi bảng giá cho khách A';
const EN_SUMMARY = 'The team agreed the new price for the fourth quarter';
const EN_DECISION = 'The new price is set for the fourth quarter';
const EN_ITEM = 'Send the price list to customer A';

const versionsOf = (meetingId: string): Array<{ language: string; parts: number }> =>
  sql<{ language: string; parts: number }>(`SELECT language, pg_catalog.jsonb_array_length(body)::int AS parts FROM ludy_meetings.minutes_version WHERE meeting_id = :'id'::uuid ORDER BY language`, { id: meetingId });

test('the recorder writes and publishes the English version by hand with AI off, a reader switches to it, and taking it down removes the switch (#8238)', async ({ browser, page }) => {
  test.setTimeout(180_000);
  const ownerEmail = newEmail('translation-owner');
  const lanEmail = newEmail('translation-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Bản Dịch Biên Bản');

  const meeting = seedMeeting(slug, ownerEmail, 'Họp chốt giá quý bốn', { visibility: 'org', segments: [] });
  publishOutcome(meeting, [DECISION], [ITEM], 'Lan');

  await page.goto(`/${slug}/meetings/${meeting}`);
  const publisher = page.getByTestId('minutes-version-publisher');
  await expect(publisher).toBeVisible();

  await test.step('with AI off the recorder is offered to write the translation by hand, and publishing waits until every part has text', async () => {
    await publisher.getByTestId('minutes-version-open').click();
    await expect(publisher).toContainText('Nhập bản dịch cho từng đoạn bên dưới (hoạt động cả khi tắt AI).');
    const publish = publisher.getByRole('button', { name: 'Đăng bản dịch', exact: true });
    await expect(publish).toBeDisabled();
    await publisher.getByLabel('Bản dịch của đoạn 1').fill(EN_SUMMARY);
    await publisher.getByLabel('Bản dịch của đoạn 2').fill(EN_DECISION);
    await expect(publisher).toContainText('Còn 1 đoạn để trống: mọi đoạn đều phải có nội dung mới đăng được.');
    await expect(publish).toBeDisabled();
    expect(versionsOf(meeting)).toEqual([]);
    await publisher.getByLabel('Bản dịch của đoạn 3').fill(EN_ITEM);
    await expect(publish).toBeEnabled();
    await publish.click();
    await expect(publisher).toContainText('Đã đăng bản dịch bên cạnh bản gốc.');
  });

  await test.step('the stored version is English and holds the three parts, the summary, the decision and the item', async () => {
    await expect.poll(() => versionsOf(meeting)).toEqual([{ language: 'en', parts: 3 }]);
    const parts = sql<{ key: string; text: string }>(
      `SELECT e->>'key' AS key, e->>'text' AS text FROM ludy_meetings.minutes_version v, pg_catalog.jsonb_array_elements(v.body) e WHERE v.meeting_id = :'id'::uuid`,
      { id: meeting },
    );
    expect(parts.map((p) => p.key).filter((k) => !k.startsWith('item:'))).toEqual(['summary', 'decision:0']);
    expect(parts.map((p) => p.text).sort()).toEqual([EN_DECISION, EN_ITEM, EN_SUMMARY].sort());
  });

  await test.step('a colleague who reads the meeting switches to the version and back, and the original is never replaced', async () => {
    const lanPage = await signInColleague(browser, slug, lanEmail);
    try {
      await lanPage.goto(`/${slug}/meetings/${meeting}`);
      const switcher = lanPage.getByTestId('minutes-version-switch');
      await expect(switcher).toBeVisible();
      await expect(switcher).toContainText(ORIGINAL_SUMMARY);
      await expect(switcher.getByRole('button', { name: 'Bản gốc' })).toHaveAttribute('aria-pressed', 'true');
      await switcher.getByRole('button', { name: 'English' }).click();
      const text = switcher.getByTestId('minutes-version-text');
      await expect(text).toHaveAttribute('lang', 'en');
      await expect(text).toContainText(EN_SUMMARY);
      await expect(text).toContainText(EN_DECISION);
      await expect(text).toContainText(EN_ITEM);
      await expect(switcher).not.toContainText(ORIGINAL_SUMMARY);
      await expect(switcher).toContainText('Bản dịch do người ghi biên bản duyệt và đăng');
      await switcher.getByRole('button', { name: 'Bản gốc' }).click();
      await expect(switcher).toContainText(ORIGINAL_SUMMARY);
      await expect(switcher.getByTestId('minutes-version-text')).toHaveCount(0);

      // The machine translation card: the shared version is announced, and Vy translation is said to be off here.
      const card = lanPage.locator('[data-testid="meeting-translation"][data-stage="published"]');
      await expect(card.getByTestId('translation-shared-available')).toContainText('English');
      await expect(card.getByTestId('translation-blocked')).toHaveText('Hệ thống này chưa bật tính năng Vy dịch.');
      await expect(card.getByTestId('translation-block')).toHaveCount(0);
    } finally {
      await lanPage.close();
    }
  });

  await test.step('the recorder takes the version down: it is gone from the database and the switch with it', async () => {
    // A fresh page: the status line of the card still holds the publish of the first step until the page is read again.
    await page.reload();
    await expect(publisher).toBeVisible();
    await publisher.getByRole('button', { name: 'Gỡ bản dịch: English' }).click();
    await expect(publisher).toContainText('Đã gỡ bản dịch.');
    await expect.poll(() => versionsOf(meeting)).toEqual([]);
    await expect(page.getByTestId('minutes-version-switch')).toHaveCount(0);
  });
});
