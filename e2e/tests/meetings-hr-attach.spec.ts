// SPDX-License-Identifier: AGPL-3.0-only
// The HR attach panel of a published meeting, end to end (Meetings ADR-0063 #5914, #8908): it is the recorder's (and an owner's or an admin's) panel to attach published interview or 1:1 minutes to an HR record with a
// separate PDPL consent. While the legal sign-off of the consent notice is pending (the approved notice versions are empty in the code), the panel says the feature is locked and offers no attach button; for a
// meeting open to the whole org it says only attendees-only meetings can be attached; and a colleague who only reads the meeting is shown no panel at all. Nothing is attached. No AI is involved. The meetings and
// their published rows are written straight to the database. Its own users and org.
import { expect, test } from '@playwright/test';
import { signInColleague } from '../lib/meetings-members.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test('the recorder sees the HR attach panel locked until the legal sign-off, with no button, and a reader sees no panel (#5914)', async ({ browser, page }) => {
  test.setTimeout(150_000);
  const ownerEmail = newEmail('hr-attach-owner');
  const lanEmail = newEmail('hr-attach-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Gắn Hồ Sơ Nhân Sự');

  const interview = seedMeeting(slug, ownerEmail, 'Phỏng vấn ứng viên vị trí kế toán', { segments: [] });
  publishOutcome(interview, ['Mời ứng viên vòng hai'], ['Gửi thư mời vòng hai']);
  const open = seedMeeting(slug, ownerEmail, 'Họp cả công ty', { visibility: 'org', segments: [] });
  publishOutcome(open, ['Nghỉ lễ theo lịch nhà nước'], ['Báo lịch nghỉ cho các nhóm']);
  const draftOnly = seedMeeting(slug, ownerEmail, 'Phỏng vấn chưa công bố', { segments: [] });

  await test.step('on an attendees-only meeting with published minutes the panel says the feature is locked, and has no attach button', async () => {
    await page.goto(`/${slug}/meetings/${interview}`);
    const panel = page.getByTestId('meeting-hr-attach-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Gắn vào hồ sơ nhân sự');
    await expect(panel.getByTestId('meeting-hr-attach-legal-note')).toHaveText('Tính năng này đang khóa mặc định cho tới khi có xác nhận pháp lý PDPL.');
    await expect(panel.getByTestId('meeting-hr-attach-open')).toHaveCount(0);
    await expect(panel.getByTestId('meeting-hr-attach-form')).toHaveCount(0);
    await expect(panel.getByTestId('meeting-hr-attach-links')).toHaveCount(0);
  });

  await test.step('on a meeting open to the whole org the panel says only attendees-only meetings can be attached', async () => {
    await page.goto(`/${slug}/meetings/${open}`);
    const panel = page.getByTestId('meeting-hr-attach-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('meeting-hr-attach-visibility-note')).toHaveText('Chỉ gắn được biên bản của cuộc họp giới hạn cho người tham dự.');
    await expect(panel.getByTestId('meeting-hr-attach-legal-note')).toHaveCount(0);
    await expect(panel.getByTestId('meeting-hr-attach-open')).toHaveCount(0);
  });

  await test.step('a colleague who only reads the open meeting is shown no panel', async () => {
    const lanPage = await signInColleague(browser, slug, lanEmail);
    try {
      await lanPage.goto(`/${slug}/meetings/${open}`);
      await expect(lanPage.getByTestId('meeting-results')).toBeVisible();
      await expect(lanPage.getByText('Nghỉ lễ theo lịch nhà nước').first()).toBeVisible();
      await expect(lanPage.getByTestId('meeting-hr-attach-panel')).toHaveCount(0);
    } finally {
      await lanPage.close();
    }
  });

  await test.step('a meeting with nothing published has no panel for its recorder either', async () => {
    await page.goto(`/${slug}/meetings/${draftOnly}`);
    await expect(page.getByTestId('meeting-results')).toBeVisible();
    // The panel waits for the answer about its links before it can show, so wait until the page is quiet before checking it is absent.
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('meeting-hr-attach-panel')).toHaveCount(0);
  });
});
