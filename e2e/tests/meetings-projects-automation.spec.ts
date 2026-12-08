// SPDX-License-Identifier: AGPL-3.0-only
// Meetings to Projects, end to end (#7090): a member makes a "minutes published → create a task" rule in the Automations dialog of a project, the recorder shares the minutes of an org-visible meeting, and the
// task appears in the project once the worker has run. A second share of the same meeting makes no second task. A rule owned by a member who cannot read the meeting makes nothing.
// What the stack's worker does is waited for by polling what it leaves in the database (expect.poll), never by sleeping: the dispatch job of each publish is counted among the completed jobs, so "no second
// task" is asserted only after the worker has handled the second publish. The meeting is stored directly (recording one needs a microphone, meeting-record.spec.ts); sharing the minutes is the real click, because
// the event the rules start from is emitted by that command and by nothing else.
// The meeting is shared with the whole company (visibility 'org'): only such a meeting's minutes emit the event. A member can read it unless their legal-entity scope is limited, so the member of the negative case
// is limited to one legal entity after making their rule (the way an org narrows a member), which is the one thing that makes an org-visible meeting unreadable to a member.
import { expect, test, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ viewport: { width: 1680, height: 900 } });

const DISPATCH_QUEUE = 'projects-automation-dispatch';

// Opens the Automations dialog of the project, makes a rule that creates a task when minutes are published, and leaves the dialog closed.
// With no assignee given the form is left as it opens, which is "no assignee" (a member with no position in the org would make the run fail, POSITION_NOT_FOUND, #7150); with one, that member is chosen.
async function makeMinutesRule(page: Page, projectPath: string, ruleName: string, taskTitle: string, assigneeUserId: string | null = null): Promise<void> {
  await page.goto(projectPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-automations-button').click();
  const dialog = page.getByTestId('project-automations-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('automations-rule-name-input').fill(ruleName);
  await dialog.getByTestId('automations-rule-trigger-select').selectOption('meeting.minutes_published');
  // A rule that starts from a meeting has no condition (the contract allows none) and runs the actions that need no task.
  await expect(dialog.getByTestId('automation-meeting-no-conditions')).toBeVisible();
  await dialog.getByTestId('automations-rule-action-select').selectOption('create_task');
  await dialog.getByTestId('automation-create-task-title-0').fill(taskTitle);
  const assignee = dialog.locator('select[id$="-act-task-assignee-0"]');
  if (assigneeUserId) await assignee.selectOption(assigneeUserId);
  else await expect(assignee).toHaveValue('');
  await dialog.getByTestId('automations-rule-create-btn').click();
  await expect(dialog.getByTestId('automations-rules-list')).toContainText(ruleName);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
}

// Makes a project through the page's own dialog and returns its path; whoever makes it owns it, which is what lets them make rules in it.
async function createProject(page: Page, slug: string, name: string): Promise<string> {
  await page.goto(`/o/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill(name);
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/projects/[0-9a-f-]+$`));
  return new URL(page.url()).pathname;
}

const tasksTitled = (slug: string, title: string) =>
  sql<{ id: string; description: string | null }>(
    `SELECT t.id, t.description FROM ludy_kernel.task t JOIN ludy_kernel.tenant tn ON tn.org_id = t.org_id WHERE tn.slug = :'slug' AND t.title = :'title'`,
    { slug, title },
  );

// The dispatch jobs of this meeting the worker has finished: one per publish whose event reached it.
const finishedDispatches = (meetingId: string): number =>
  sql<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_jobs.job WHERE name = :'queue' AND state = 'completed' AND data ->> 'meetingId' = :'meeting'`, { queue: DISPATCH_QUEUE, meeting: meetingId })[0]?.n ?? 0;

// What the pipeline left, for a poll that timed out: the event of the publish (and whether it still waits in the outbox), the dispatch jobs, the rules the worker's database check finds for the meeting, and the runs. No
// minutes text is read. A step that cannot be read says so instead of hiding the rest.
function pipelineState(slug: string, meetingId: string): string {
  const read = (label: string, query: string): string => {
    try {
      return `${label}: ${sql<Record<string, unknown>>(query, { slug, meeting: meetingId, queue: DISPATCH_QUEUE }).map((r) => JSON.stringify(r)).join(' | ') || '(none)'}`;
    } catch (error: unknown) {
      return `${label}: unreadable (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`;
    }
  };
  return [
    read('outbox', `SELECT to_jsonb(e) - 'payload' AS event, (p.event_id IS NOT NULL) AS still_pending FROM ludy_kernel.outbox_event e JOIN ludy_kernel.tenant t ON t.org_id = e.org_id LEFT JOIN ludy_kernel.outbox_pending p ON p.org_id = e.org_id AND p.event_id = e.id WHERE t.slug = :'slug' AND e.type = 'meetings.minutes.published'`),
    read('jobs', `SELECT j.state, j.retry_count, left(j.output::text, 300) AS output FROM ludy_jobs.job j WHERE j.name = :'queue' AND j.data ->> 'meetingId' = :'meeting'`),
    read('rules found', `SELECT f.project_id, f.rule_id FROM ludy_projects.automation_meeting_rules((SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'), 'meeting.minutes_published', :'meeting'::uuid) f`),
    read('rules', `SELECT r.name, r.enabled, r.trigger_event, r.created_by FROM ludy_projects.project_automation_rule r JOIN ludy_kernel.tenant t ON t.org_id = r.org_id WHERE t.slug = :'slug'`),
    read('runs', `SELECT r.status, r.error_code, r.trigger_event FROM ludy_projects.project_automation_run r JOIN ludy_kernel.tenant t ON t.org_id = r.org_id WHERE t.slug = :'slug'`),
  ].join('\n');
}

// expect.poll that, when it times out, says what the pipeline left (pipelineState) next to the assertion.
async function pollWithState(slug: string, meetingId: string, message: string, read: () => number, expected: number): Promise<void> {
  try {
    await expect.poll(read, { message, timeout: 90_000 }).toBe(expected);
  } catch (error: unknown) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${pipelineState(slug, meetingId)}`);
  }
}

test('a rule that starts from published minutes creates one task per meeting, and none for a member who cannot read it', async ({ browser, page }) => {
  test.setTimeout(300_000);
  const ownerEmail = newEmail('mp-auto-owner');
  const limitedEmail = newEmail('mp-auto-limited');
  const suffix = Math.floor(Math.random() * 1e6);
  const ownerRule = `Từ biên bản họp ${suffix}`;
  const ownerTask = `Soạn báo giá sau họp ${suffix}`;
  const limitedRule = `Quy tắc của thành viên hẹp ${suffix}`;
  const limitedTask = `Việc không được tạo ${suffix}`;
  const summary = 'Chốt báo giá cho khách Bình Minh trong tuần này.';

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Họp Tự Động');

  const limitedContext = await browser.newContext({ baseURL: new URL(page.url()).origin, locale: 'vi-VN', viewport: { width: 1680, height: 900 } });
  const limited = await limitedContext.newPage();
  await limited.goto('/');
  await signInNewUser(limited, limitedEmail);
  exec(
    `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
     SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: limitedEmail },
  );

  // Each member makes a project of their own and a "minutes published → create a task" rule in it (a member manages only the projects they own).
  let projectPath = '';
  await test.step('two members each make a rule that starts from published minutes', async () => {
    projectPath = await createProject(page, slug, 'Báo giá sau cuộc họp');
    await makeMinutesRule(page, projectPath, ownerRule, ownerTask);
    const limitedPath = await createProject(limited, slug, 'Dự án của thành viên hẹp');
    await makeMinutesRule(limited, limitedPath, limitedRule, limitedTask);
  });

  await test.step('the org then limits the second member to one legal entity, so an org-visible meeting is no longer readable to them', async () => {
    exec(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       SELECT t.org_id, u.id, 'external_accountant', (SELECT le.id FROM ludy_kernel.legal_entity le WHERE le.org_id = t.org_id ORDER BY le.created_at LIMIT 1), g.id
         FROM ludy_kernel.tenant t, ludy_kernel.user_account u, ludy_kernel.user_account g
        WHERE t.slug = :'slug' AND lower(u.email) = lower(:'limited') AND lower(g.email) = lower(:'owner')`,
      { slug, limited: limitedEmail, owner: ownerEmail },
    );
  });

  // A meeting the owner recorded and shared with the whole company, with no transcript lines (only the summary is shared here).
  const meetingId = seedMeeting(slug, ownerEmail, 'Họp chốt giá riêng cho khách', { visibility: 'org', segments: [] });
  const meetingPath = `/o/${slug}/meetings/${meetingId}`;

  await test.step('the recorder shares the minutes with one click', async () => {
    await page.goto(meetingPath);
    const panel = page.getByTestId('meeting-results');
    await expect(panel).toBeVisible();
    await panel.getByLabel('Tóm tắt', { exact: true }).fill(summary);
    await panel.getByLabel('Quyết định', { exact: true }).fill('Giữ giá cũ');
    await panel.getByRole('button', { name: 'Lưu bản nháp' }).click();
    await page.getByRole('button', { name: 'Chia sẻ cho người dự họp' }).click();
    await expect(page.getByText('Đã chia sẻ cho người dự họp')).toBeVisible();
  });

  await test.step('the worker makes the owner\'s task in the project, and nothing for the member who cannot read the meeting', async () => {
    await pollWithState(slug, meetingId, 'the task of the owner\'s rule', () => tasksTitled(slug, ownerTask).length, 1);
    // The same job found the rules of the meeting: the owner's made its task, so the other rule has been looked at and refused, with no task and no run.
    expect(await finishedDispatches(meetingId)).toBeGreaterThanOrEqual(1);
    expect(tasksTitled(slug, limitedTask)).toHaveLength(0);
    // The task holds the rule's own words and none of the minutes.
    const [task] = tasksTitled(slug, ownerTask);
    expect(task?.description ?? null).toBeNull();
    const runs = sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM ludy_projects.project_automation_run r JOIN ludy_kernel.tenant t ON t.org_id = r.org_id WHERE t.slug = :'slug' AND r.status = 'applied' AND r.detail ->> 'meetingId' = :'meeting'`,
      { slug, meeting: meetingId },
    );
    expect(runs[0]?.n).toBe(1);
    await page.goto(projectPath);
    const card = page.locator('[data-testid="project-board"] [data-testid="project-task-card"]', { hasText: ownerTask });
    await expect(card).toHaveCount(1);
    await expect(card).not.toContainText('Bình Minh');
  });

  await test.step('the minutes are edited and shared again: the worker handles the second publish and makes no second task', async () => {
    const before = await finishedDispatches(meetingId);
    // A new draft of the summary, as the recorder's edit leaves it; the share itself is the real click.
    exec(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
       SELECT m.org_id, m.id, 'Chốt báo giá, gửi trước thứ Sáu.', '[]'::jsonb, 'manual', 'draft' FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
      { id: meetingId },
    );
    await page.goto(meetingPath);
    await page.getByRole('button', { name: 'Chia sẻ cho người dự họp' }).click();
    await expect(page.getByText('Đã chia sẻ cho người dự họp')).toBeVisible();
    // Waited for by what the worker leaves: the dispatch job of the second publish finishes. Only then is "no second task" asserted.
    await pollWithState(slug, meetingId, 'the dispatch job of the second publish', () => finishedDispatches(meetingId), before + 1);
    expect(tasksTitled(slug, ownerTask)).toHaveLength(1);
    expect(tasksTitled(slug, limitedTask)).toHaveLength(0);
  });

  await limitedContext.close();
});

test('a rule with an assignee who has a position makes a task assigned to that member', async ({ browser, page }) => {
  test.setTimeout(240_000);
  const ownerEmail = newEmail('mp-assign-owner');
  const memberEmail = newEmail('mp-assign-member');
  const suffix = Math.floor(Math.random() * 1e6);
  const ruleName = `Giao việc từ biên bản ${suffix}`;
  const taskTitle = `Gửi báo giá đã chốt ${suffix}`;

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Giao Việc Họp');

  // The member only needs an account, a place in the org and a position (the seat that receives the work); they never sign in again.
  const memberContext = await browser.newContext({ baseURL: new URL(page.url()).origin, locale: 'vi-VN' });
  const memberPage = await memberContext.newPage();
  await memberPage.goto('/');
  await signInNewUser(memberPage, memberEmail);
  await memberContext.close();
  exec(
    `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
     SELECT t.org_id, u.id, 'member' FROM ludy_kernel.tenant t, ludy_kernel.user_account u WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: memberEmail },
  );
  exec(
    `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id)
     SELECT t.org_id, gen_random_uuid(), 'Nhân viên báo giá', 'kernel', 'member', u.id
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: memberEmail },
  );
  const memberId = sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email: memberEmail })[0]!.id;

  const projectPath = await createProject(page, slug, 'Giao việc sau cuộc họp');
  await makeMinutesRule(page, projectPath, ruleName, taskTitle, memberId);

  const meetingId = seedMeeting(slug, ownerEmail, 'Họp chốt báo giá', { visibility: 'org', segments: [] });
  await page.goto(`/o/${slug}/meetings/${meetingId}`);
  const panel = page.getByTestId('meeting-results');
  await expect(panel).toBeVisible();
  await panel.getByLabel('Tóm tắt', { exact: true }).fill('Chốt báo giá cho khách trong tuần này.');
  await panel.getByRole('button', { name: 'Lưu bản nháp' }).click();
  await page.getByRole('button', { name: 'Chia sẻ cho người dự họp' }).click();
  await expect(page.getByText('Đã chia sẻ cho người dự họp')).toBeVisible();

  await pollWithState(slug, meetingId, 'the task of the rule with an assignee', () => tasksTitled(slug, taskTitle).length, 1);
  const [row] = sql<{ assignee: string | null; seat: string | null }>(
    `SELECT t.assignee_position_id AS assignee,
            (SELECT p.id FROM ludy_kernel.position p WHERE p.org_id = t.org_id AND p.holder_user_id = :'user'::uuid) AS seat
       FROM ludy_kernel.task t JOIN ludy_kernel.tenant tn ON tn.org_id = t.org_id WHERE tn.slug = :'slug' AND t.title = :'title'`,
    { slug, title: taskTitle, user: memberId },
  );
  expect(row?.assignee).not.toBeNull();
  expect(row?.assignee).toBe(row?.seat);
});
