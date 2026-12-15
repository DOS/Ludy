// SPDX-License-Identifier: AGPL-3.0-only
// The client portal status update drafted from published minutes, end to end (Meetings #6674, #7194, #7249, #8908): for a meeting linked to a project that has a live portal link, the published minutes' card
// prefills a draft built in code (no AI is involved): the title names the meeting and its day, the body holds the published decisions and the ACCEPTED items only, the free-text summary is never copied, and a
// decision that carries a phone number is left out and said so. The recorder edits the title and saves; the draft is stored as a draft of that portal link (nothing is published, so the client sees nothing).
// A published meeting with no project has no card. The project and its portal link are made through the app's own API as in the projects specs; the meetings and rows are written straight to
// the database. Its own user and org.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';

const TITLE = 'Họp chốt giá quý bốn';
const DECISION = 'Chốt giá mới cho quý bốn';
const PHONE_DECISION = 'Liên hệ anh Tuấn qua số 0912345678';
const ACCEPTED_ITEM = 'Gửi bảng giá cho khách A';
const OPEN_ITEM = 'Việc chưa duyệt, chưa gửi khách';
const PROJECT = 'Dự án Cổng Khách Hàng Acme';
const LINK_LABEL = 'Cổng Khách Hàng Acme Q4';

interface DraftRow {
  title: string;
  body_md: string;
  status: string;
  project_id: string;
  portal_link_id: string;
}

const draftsOf = (slug: string): DraftRow[] =>
  sql<DraftRow>(
    `SELECT u.title, u.body_md, u.status, u.project_id, u.portal_link_id FROM ludy_projects.portal_update u JOIN ludy_kernel.tenant t ON t.org_id = u.org_id WHERE t.slug = :'slug'`,
    { slug },
  );

test('a meeting linked to a project with a portal link prefills a draft from the published minutes, in code, and saves it as a draft only (#6674)', async ({ page }) => {
  test.setTimeout(150_000);
  const ownerEmail = newEmail('portal-update-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Cổng Khách Hàng');

  // The project (through its screen) and a live portal link (through the app's API), as the projects specs do.
  await page.goto(`/${slug}/projects`);
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill(PROJECT);
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectId = new URL(page.url()).pathname.split('/').pop() ?? '';
  expect(projectId).toBeTruthy();
  const session = await storedSession(page);
  const linkRes = await page.request.post('/api/rpc/projects/portal/linkCreate', {
    headers: { authorization: `Bearer ${session?.access_token ?? ''}`, 'x-ludy-org': slug, 'content-type': 'application/json' },
    data: { json: { projectId, label: LINK_LABEL, allowClientFeedback: false, showDueDate: true, expiresInDays: 30 } },
  });
  expect(linkRes.status(), await linkRes.text()).toBe(200);
  const portalLinkId = ((await linkRes.json()) as { json?: { link?: { id?: string } } }).json?.link?.id ?? '';
  expect(portalLinkId).toBeTruthy();

  // The meeting, its published minutes (one item accepted, one still open), and its link to the project.
  const linked = seedMeeting(slug, ownerEmail, TITLE, { visibility: 'org', segments: [] });
  publishOutcome(linked, [DECISION, PHONE_DECISION], [ACCEPTED_ITEM, OPEN_ITEM], 'Lan');
  exec(`UPDATE ludy_meetings.action_item SET status = 'accepted' WHERE meeting_id = :'id'::uuid AND title = :'title'`, { id: linked, title: ACCEPTED_ITEM });
  exec(
    `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, project_id, created_by)
     SELECT m.org_id, gen_random_uuid(), m.id, :'project'::uuid, m.recorder_user_id FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: linked, project: projectId },
  );
  const unlinked = seedMeeting(slug, ownerEmail, 'Họp không gắn dự án', { visibility: 'org', segments: [] });
  publishOutcome(unlinked, ['Một quyết định khác'], ['Một việc khác'], 'Lan');

  await page.goto(`/${slug}/meetings/${linked}`);
  const card = page.getByTestId('meeting-portal-update');
  const title = card.getByTestId('portal-update-title-input');
  const body = card.getByTestId('portal-update-body-input');

  await test.step('the card names the project and its live portal link', async () => {
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByTestId('portal-update-project-select')).toContainText(PROJECT);
    await expect(card.getByTestId('portal-update-link-select')).toContainText(LINK_LABEL);
    await expect(card.getByTestId('portal-update-warning')).toBeVisible();
  });

  await test.step('the draft is built in code: the meeting and its day, the published decisions and the accepted item only', async () => {
    await expect(title).toHaveValue(new RegExp(`^Cập nhật sau cuộc họp: ${TITLE} \\(\\d{2}/\\d{2}/\\d{4}\\)$`, 'u'));
    await expect(body).toHaveValue(new RegExp(`^Các nội dung đã thống nhất:\\n- ${DECISION}\\n\\nCác bước tiếp theo:\\n- ${ACCEPTED_ITEM}$`, 'u'));
    const text = await body.inputValue();
    expect(text).not.toContain(OPEN_ITEM);
    expect(text).not.toContain('Tóm tắt cuộc họp');
    expect(text).not.toContain('0912345678');
  });

  await test.step('what was left out of the draft is said: the summary, and the decision with a phone number', async () => {
    const leftOut = card.getByTestId('portal-update-left-out');
    await expect(leftOut).toContainText('Phần tóm tắt cuộc họp là nội bộ nên không được chép vào.');
    await expect(leftOut).toContainText('Đã bỏ 1 dòng quyết định hoặc việc có số tiền hoặc cách liên hệ');
  });

  await test.step('the recorder edits the title and saves: a draft of that portal link is stored, and nothing is published', async () => {
    expect(draftsOf(slug)).toEqual([]);
    await title.fill('Cập nhật tiến độ giá quý bốn cho khách');
    await card.getByTestId('portal-update-save-btn').click();
    await expect(card.getByTestId('portal-update-saved')).toContainText('Đã lưu bản nháp (chưa xuất bản).');
    await expect.poll(() => draftsOf(slug).length, { timeout: 30_000 }).toBe(1);
    const [draft] = draftsOf(slug) as [DraftRow];
    expect(draft.status).toBe('draft');
    expect(draft.title).toBe('Cập nhật tiến độ giá quý bốn cho khách');
    expect(draft.body_md).toContain(DECISION);
    expect(draft.body_md).toContain(ACCEPTED_ITEM);
    expect(draft.body_md).not.toContain('0912345678');
    expect(draft.project_id).toBe(projectId);
    expect(draft.portal_link_id).toBe(portalLinkId);
    // Saved once: the button does not make a second draft of the same text.
    await expect(card.getByTestId('portal-update-save-btn')).toBeDisabled();
  });

  await test.step('a published meeting with no project has no card', async () => {
    // The card draws only from the answer of the source read, so wait for that answer before checking it is absent.
    const answered = page.waitForResponse((r) => /portal[_-]?update/i.test(r.url()));
    await page.goto(`/${slug}/meetings/${unlinked}`);
    await answered;
    await expect(page.getByTestId('meeting-results')).toBeVisible();
    await expect(page.getByTestId('meeting-portal-update')).toHaveCount(0);
  });
});
