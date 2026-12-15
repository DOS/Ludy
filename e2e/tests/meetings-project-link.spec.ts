// SPDX-License-Identifier: AGPL-3.0-only
// A meeting linked to a project (#5887), end to end: the recorder links their meeting to a project on the meeting page, the project page shows the card "Cuộc họp của dự án" with the meeting, its published
// decisions and its still-open items, and the card goes only to the people who may read the meeting. Another member of the org who is not a reader of the (attendees-only) meeting sees no card and no title on
// the project page, then sees it once the recorder makes them a reader (the same screen, so the empty answer was the rule and not a page that had not loaded), and it is gone with the link. Code only: no model
// is called. The meeting and its published outcome are stored directly (e2e/lib/meetings-seed.ts); the project is made on its own screen.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const PROJECT = 'Triển khai kế toán cho khách Hưng Phát';
const MEETING = 'Họp chốt lịch triển khai';

const linkCount = (meetingId: string) =>
  Number(sql<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_meetings.meeting_link WHERE meeting_id = :'id'::uuid AND project_id IS NOT NULL`, { id: meetingId })[0]?.n ?? '0');

test('a meeting linked to a project shows on the project page for its readers only, and goes with the link (#5887)', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const email = newEmail('meetings-project');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Họp Dự Án');
  let projectUrl = '';

  await test.step('the recorder makes a project and has a meeting of their own with one published decision and one open item', async () => {
    await page.goto(`/${slug}/projects`);
    await page.getByTestId('new-project-button').click();
    const dialog = page.getByTestId('create-project-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Tên dự án').fill(PROJECT);
    await dialog.getByLabel('Tên dự án').press('Control+Enter');
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
    projectUrl = new URL(page.url()).pathname;
    // Nothing is linked yet: the meetings card is not inside the Inspector drawer once its query has answered.
    await expect(page.getByTestId('project-empty-onboarding')).toBeVisible();
    const firstAnswer = page.waitForResponse((r) => /projectCard/.test(r.url()));
    await page.getByTestId('project-info-drawer-trigger').click();
    await expect(page.getByTestId('project-info-drawer')).toBeVisible();
    expect((await firstAnswer).status()).toBe(200);
    await expect(page.getByTestId('project-meetings')).toHaveCount(0);
    await page.keyboard.press('Escape');
  });

  const meetingId = seedMeeting(slug, email, MEETING);
  publishOutcome(meetingId, ['Chốt ngày go-live 15/1'], ['Gửi tài khoản dùng thử cho khách']);

  await test.step('the recorder links the meeting to the project on the meeting page, and it is one link', async () => {
    await page.goto(`/${slug}/meetings/${meetingId}`);
    const links = page.getByTestId('meeting-links');
    await expect(links).toBeVisible();
    await links.getByLabel('Dự án', { exact: true }).selectOption({ label: PROJECT });
    await links.getByRole('button', { name: 'Liên kết dự án' }).click();
    const row = links.getByTestId('meeting-link');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Dự án');
    await expect(row).toContainText(PROJECT);
    expect(linkCount(meetingId)).toBe(1);
    // One project per meeting: the form to add another is gone.
    await expect(links.getByLabel('Dự án', { exact: true })).toHaveCount(0);
  });

  await test.step('the project page shows the card with the meeting, its decision and its open item, and the title opens the meeting', async () => {
    await page.goto(projectUrl);
    await page.getByTestId('project-info-drawer-trigger').click();
    await expect(page.getByTestId('project-info-drawer')).toBeVisible();
    const card = page.getByTestId('project-meetings');
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { name: 'Cuộc họp của dự án' })).toBeVisible();
    const meeting = card.getByTestId('project-meeting');
    await expect(meeting).toHaveCount(1);
    await expect(meeting).toContainText(MEETING);
    await expect(meeting).toContainText('1 quyết định');
    await expect(meeting).toContainText('1 việc còn mở');
    await meeting.getByRole('link', { name: MEETING }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/meetings/${meetingId}$`));
  });

  // A second member of the org, with a browser of their own. The meeting is attendees-only and they are not one of its readers.
  const member = newEmail('meetings-project-member');
  const memberContext = await browser.newContext({ baseURL: new URL(page.url()).origin, locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh' });
  try {
    const memberPage = await memberContext.newPage();
    await signInNewUser(memberPage, member);
    await expect.poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: member }).length).toBe(1);
    exec(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
      { slug, email: member },
    );

    await test.step('a member who does not read the meeting sees the project and no card, no title and no count', async () => {
      await memberPage.goto(projectUrl);
      await expect(memberPage.getByTestId('project-empty-onboarding')).toBeVisible();
      const answered = memberPage.waitForResponse((r) => /projectCard/.test(r.url()));
      await memberPage.getByTestId('project-info-drawer-trigger').click();
      await expect(memberPage.getByTestId('project-info-drawer')).toBeVisible();
      expect((await answered).status()).toBe(200);
      await expect(memberPage.getByTestId('project-meetings')).toHaveCount(0);
      await expect(memberPage.getByText(MEETING)).toHaveCount(0);
      await expect(memberPage.getByText('1 quyết định')).toHaveCount(0);
    });

    await test.step('once the recorder makes them a reader the same page shows the card to them', async () => {
      exec(
        `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id)
         SELECT m.org_id, gen_random_uuid(), m.id, u.id FROM ludy_meetings.meeting m, ludy_kernel.user_account u WHERE m.id = :'id'::uuid AND lower(u.email) = lower(:'email')`,
        { id: meetingId, email: member },
      );
      await memberPage.reload();
      await memberPage.getByTestId('project-info-drawer-trigger').click();
      await expect(memberPage.getByTestId('project-info-drawer')).toBeVisible();
      const card = memberPage.getByTestId('project-meetings');
      await expect(card).toBeVisible();
      await expect(card.getByTestId('project-meeting')).toContainText(MEETING);
    });

    await test.step('the recorder removes the link: the card goes from the project page for everyone', async () => {
      await page.goto(`/${slug}/meetings/${meetingId}`);
      const links = page.getByTestId('meeting-links');
      await links.getByTestId('meeting-link').getByRole('button').click();
      await expect(links.getByTestId('meeting-link')).toHaveCount(0);
      expect(linkCount(meetingId)).toBe(0);
      // The card renders nothing while its query is out, so "no card" only counts once the answer came.
      await page.goto(projectUrl);
      await expect(page.getByTestId('project-empty-onboarding')).toBeVisible();
      const answered = page.waitForResponse((r) => /projectCard/.test(r.url()));
      await page.getByTestId('project-info-drawer-trigger').click();
      await expect(page.getByTestId('project-info-drawer')).toBeVisible();
      expect((await answered).status()).toBe(200);
      await expect(page.getByTestId('project-meetings')).toHaveCount(0);
      await memberPage.reload();
      await expect(memberPage.getByTestId('project-empty-onboarding')).toBeVisible();
      const memberAnswered = memberPage.waitForResponse((r) => /projectCard/.test(r.url()));
      await memberPage.getByTestId('project-info-drawer-trigger').click();
      await expect(memberPage.getByTestId('project-info-drawer')).toBeVisible();
      expect((await memberAnswered).status()).toBe(200);
      await expect(memberPage.getByTestId('project-meetings')).toHaveCount(0);
    });
  } finally {
    await memberContext.close();
  }
});
