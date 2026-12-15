// SPDX-License-Identifier: AGPL-3.0-only
// Republishing the minutes, as a reader sees it (Meetings #8908): a meeting already has shared minutes, a reader opens it and reads them, the recorder writes new minutes in the draft and shares them again, and the
// reader, on the next load, reads the new text and none of the old: the old version is replaced, not kept beside the new one, and only one set of shared minutes is stored. The recorder's own side of a second share
// is in meetings-upload-publish.spec.ts; this one is the other person's page. No AI is involved. The meeting and its first shared minutes are written straight to the database; the new minutes go through the screen.
// The reader is a second signed-in user. Its own users and org.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const OLD_SUMMARY = 'Bản đã chia sẻ lần đầu: giữ giá bán hiện tại.';
const OLD_DECISION = 'Giữ giá bán đến hết quý';
const NEW_SUMMARY = 'Bản chia sẻ lại: tăng giá gói cơ bản từ tháng sau.';
const NEW_DECISION = 'Tăng giá gói cơ bản 5 phần trăm';

// Saves the draft and waits for the answer, so the share right after reads what was saved.
async function saveDraft(page: Page, panel: Locator): Promise<void> {
  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && /saveSummary/.test(r.url()));
  await panel.getByRole('button', { name: 'Lưu bản nháp' }).click();
  expect((await saved).ok()).toBe(true);
}

test('the recorder shares new minutes over the old ones, and the reader reads the new text only, with one set of shared minutes stored (#8908)', async ({ browser, page }) => {
  test.setTimeout(120_000);
  const ownerEmail = newEmail('republish-owner');
  const lanEmail = newEmail('republish-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Chia Sẻ Lại');

  // Lan is an org member and an attendee of the meeting, on a page of her own.
  const lanPage = await browser.newPage();
  try {
    await signInNewUser(lanPage, lanEmail);
    await expect.poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: lanEmail }).length).toBe(1);
    exec(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u
        WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
      { slug, email: lanEmail },
    );

    const meetingId = seedMeeting(slug, ownerEmail, 'Họp chia sẻ lại biên bản', { visibility: 'attendees', readers: [lanEmail] });
    exec(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
       SELECT m.org_id, m.id, :'summary', :'decisions'::jsonb, 'manual', 'published', false FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
      { id: meetingId, summary: OLD_SUMMARY, decisions: JSON.stringify([OLD_DECISION]) },
    );
    const published = () =>
      sql<{ summary: string }>(`SELECT summary FROM ludy_meetings.meeting_result WHERE meeting_id = :'id'::uuid AND stage = 'published'`, { id: meetingId });

    await test.step('the reader opens the meeting and reads the shared minutes, with no editor of the draft', async () => {
      await lanPage.goto(`/${slug}/meetings/${meetingId}`);
      const readerPanel = lanPage.getByTestId('meeting-results');
      await expect(readerPanel).toBeVisible({ timeout: 30_000 });
      await expect(readerPanel).toContainText(OLD_SUMMARY);
      await expect(readerPanel).toContainText(OLD_DECISION);
      await expect(readerPanel.getByRole('button', { name: 'Lưu bản nháp' })).toHaveCount(0);
    });

    await test.step('the recorder writes new minutes in the draft and shares them again', async () => {
      await page.goto(`/${slug}/meetings/${meetingId}`);
      const panel = page.getByTestId('meeting-results');
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await panel.getByLabel('Tóm tắt', { exact: true }).fill(NEW_SUMMARY);
      await panel.getByLabel('Quyết định', { exact: true }).fill(NEW_DECISION);
      await saveDraft(page, panel);
      await panel.getByRole('button', { name: 'Chia sẻ cho người dự họp' }).click();
      await expect(panel).toContainText(NEW_SUMMARY);
      await expect(panel).toContainText(NEW_DECISION);
      await expect(panel).not.toContainText(OLD_SUMMARY);
      await expect(panel).not.toContainText(OLD_DECISION);
    });

    await test.step('one set of shared minutes is stored, the new one', async () => {
      await expect.poll(() => published().map((r) => r.summary)).toEqual([NEW_SUMMARY]);
    });

    await test.step('the reader, on the next load, reads the new minutes and none of the old', async () => {
      await lanPage.reload();
      const readerPanel = lanPage.getByTestId('meeting-results');
      await expect(readerPanel).toBeVisible({ timeout: 30_000 });
      await expect(readerPanel).toContainText(NEW_SUMMARY);
      await expect(readerPanel).toContainText(NEW_DECISION);
      await expect(readerPanel).not.toContainText(OLD_SUMMARY);
      await expect(readerPanel).not.toContainText(OLD_DECISION);
    });
  } finally {
    await lanPage.close();
  }
});
