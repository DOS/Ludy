// SPDX-License-Identifier: AGPL-3.0-only
// A Projects automation rule that starts from published minutes (#7090, step 2a) on PostgreSQL 17: rule create and update refuse a meeting trigger with a condition or with an action that needs a task; the worker's
// database check finds only the rules whose owner is the meeting's recorder or has a reader row of it (a member with no such access, a rule with no owner, a disabled rule and a meeting with no published minutes get
// nothing, and no run row); the rule creates exactly one task per meeting however many times the minutes are published again; the task holds only what the rule held; the run keeps ids only; the checks are the
// worker's and no request login can call them. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectAutomationRuleView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { runProjectsAutomationDispatchJob } from '../src/projects-automations-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TRIGGER = 'meeting.minutes_published';
const MEETING_TITLE = 'Họp chốt giá riêng cho khách Bình Minh';
const RULE_TASK_TITLE = 'Soạn báo giá sau cuộc họp';

suite('a rule that starts from published minutes (#7090, step 2a)', () => {
  const dbName = `ludy_test_automation_meeting_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let workerDb: ReturnType<typeof createDb>;
  const users: Record<string, string> = {};
  const emails: Record<string, string> = {};
  let orgId = '';
  let projectId = '';
  let privateProjectId = '';

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (who: string) => ({ ...asUser(who), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
  const exec = <T>(who: string, name: string, input: unknown) => runtime.execute<T>(name, input, { actor: asUser(who), orgId, idempotencyKey: randomUUID() });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params)).then((r) => r.rows);

  // A meeting of `recorder`, with published minutes unless asked otherwise. It is private (attendees only): an org-visible meeting is readable by every member whose whole org is in scope (#7134), so the cases below
  // about a rule owner who is neither the recorder nor a reader need a meeting only those two can read.
  async function seedMeeting(recorder: string, opts: { published?: boolean } = {}): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users[recorder], MEETING_TITLE],
    );
    if (opts.published !== false) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Hai bên chốt giá và hẹn gửi báo giá.', '[]'::jsonb, 'manual', 'published')`,
        [orgId, meetingId],
      );
    }
    return meetingId;
  }
  const addReader = (meetingId: string, who: string) =>
    sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), meetingId, users[who]]);
  const createRule = (who: string, over: Record<string, unknown> = {}) =>
    exec<{ rule: ProjectAutomationRuleView }>(who, 'projects.automation.rule.create', {
      projectId,
      name: `Quy tắc ${randomUUID().slice(0, 6)}`,
      triggerEvent: TRIGGER,
      actions: [{ type: 'create_task', title: RULE_TASK_TITLE, priority: 'high' }],
      ...over,
    });
  // What the relay hands the worker when the minutes are published: the meeting's id, a new event id for every publish.
  const publish = (meetingId: string) =>
    runProjectsAutomationDispatchJob({ runtime: workerRuntime, workerDb }, { orgId, eventId: randomUUID(), triggerEvent: TRIGGER, meetingId, triggeredAt: new Date().toISOString() });
  const tasksTitled = (title: string) => sqlAdmin<{ id: string }>('SELECT id FROM ludy_kernel.task WHERE org_id = $1 AND title = $2', [orgId, title]);
  const runsOf = (ruleId: string) =>
    sqlAdmin<{ status: string; task_id: string | null; detail: Record<string, unknown> }>('SELECT status, task_id, detail FROM ludy_projects.project_automation_run WHERE org_id = $1 AND rule_id = $2', [orgId, ruleId]);

  async function person(key: string) {
    emails[key] = `${key}-${randomUUID().slice(0, 6)}@automation-meeting.test`;
    users[key] = await upsertIdentity(createDb(appPool), { issuer: 'automation-meeting', subject: randomUUID(), email: emails[key], name: key });
  }
  async function join(key: string, role: 'admin' | 'member') {
    const inv = await runtime.execute<{ acceptPath: string }>('kernel.member.invite.create', { email: emails[key], role }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
    await runtime.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(key) });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'auto-meeting-app-pw', ludy_worker: 'auto-meeting-worker-pw' });
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'auto-meeting-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'auto-meeting-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    const registry = { commands: [...kernelCommands, ...projectsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(registry);
    workerDb = createDb(workerPool);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'admin', 'outsider']) await person(key);
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Họp Tự động')).orgId;
    await join('admin', 'admin');
    projectId = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án sau cuộc họp' })).projectId;
    privateProjectId = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án riêng', visibility: 'private' })).projectId;
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses at rule create and update a meeting trigger with a condition or with an action that needs a task, and accepts the four it allows', async () => {
    expect(await refuses(createRule('owner', { conditions: [{ field: 'priority', op: 'eq', value: 'high' }] }))).not.toBeNull();
    expect(await refuses(createRule('owner', { actions: [{ type: 'set_priority', priority: 'high' }] }))).not.toBeNull();
    expect(await refuses(createRule('owner', { actions: [{ type: 'create_task', title: RULE_TASK_TITLE }, { type: 'set_status', status: 'done' }] }))).not.toBeNull();
    const ok = await createRule('owner', {
      enabled: false,
      actions: [
        { type: 'create_task', title: RULE_TASK_TITLE },
        { type: 'notify_member', target: 'project_owner' },
        { type: 'emit_webhook', url: 'https://hooks.example.com/auto' },
        { type: 'wake_mcp_agent' },
      ],
    });
    expect(ok.rule.triggerEvent).toBe(TRIGGER);
    // A rule of another trigger may not become a meeting rule while it holds a condition or an action that needs a task.
    const taskRule = await exec<{ rule: ProjectAutomationRuleView }>('owner', 'projects.automation.rule.create', {
      projectId,
      name: 'Khi tạo việc',
      triggerEvent: 'task.created',
      conditions: [{ field: 'priority', op: 'eq', value: 'high' }],
      actions: [{ type: 'set_priority', priority: 'low' }],
      enabled: false,
    });
    expect(await refuses(exec('owner', 'projects.automation.rule.update', { projectId, ruleId: taskRule.rule.id, triggerEvent: TRIGGER }))).not.toBeNull();
    // A column and an assignee of a create_task must belong to the project and the org.
    expect(await refuses(createRule('owner', { actions: [{ type: 'create_task', title: RULE_TASK_TITLE, columnId: randomUUID() }] }))).not.toBeNull();
    expect(await refuses(createRule('owner', { actions: [{ type: 'create_task', title: RULE_TASK_TITLE, assignUserId: randomUUID() }] }))).not.toBeNull();
  });

  it('makes exactly one task per meeting, however often the minutes are published, and the task and the run hold ids and the rule\'s own words only', async () => {
    const rule = (await createRule('owner')).rule;
    const meetingId = await seedMeeting('owner');
    const before = (await tasksTitled(RULE_TASK_TITLE)).length;
    await publish(meetingId);
    const afterFirst = await tasksTitled(RULE_TASK_TITLE);
    expect(afterFirst).toHaveLength(before + 1);
    // The minutes are edited and published again: a new event, no new task.
    await publish(meetingId);
    await publish(meetingId);
    expect(await tasksTitled(RULE_TASK_TITLE)).toHaveLength(before + 1);
    const runs = await runsOf(rule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'applied' });
    expect(runs[0]?.detail).toMatchObject({ actions: ['create_task'], meetingId });
    expect(JSON.stringify(runs)).not.toContain('Bình Minh');
    // The task is the rule's: its title, a priority, in this project, no meeting text, not tainted, linked to nothing of the meeting.
    const created = await sqlAdmin<{ title: string; description: string | null; tainted: boolean; source_ref: { type: string } | null; priority: string; project_id: string }>(
      `SELECT t.title, t.description, t.tainted, t.source_ref, pt.priority, pt.project_id FROM ludy_kernel.task t JOIN ludy_projects.project_task pt ON pt.org_id = t.org_id AND pt.task_id = t.id WHERE t.org_id = $1 AND t.id = $2`,
      [orgId, runs[0]?.task_id],
    );
    expect(created[0]).toMatchObject({ title: RULE_TASK_TITLE, description: null, tainted: false, priority: 'high', project_id: projectId });
    expect(JSON.stringify(created[0]?.source_ref)).not.toContain(meetingId);
    // A second meeting is a second task for the same rule.
    const second = await seedMeeting('owner');
    await publish(second);
    expect(await tasksTitled(RULE_TASK_TITLE)).toHaveLength(before + 2);
    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, enabled: false });
  });

  it('fires only for a rule whose owner is the recorder or has a reader row, and says nothing, with no run row, to any other', async () => {
    const title = `Việc của admin ${randomUUID().slice(0, 6)}`;
    const adminRule = (await createRule('admin', { actions: [{ type: 'create_task', title }] })).rule;
    const meetingId = await seedMeeting('owner');
    await publish(meetingId);
    // The admin made the rule but did not record the meeting and has no reader row: nothing, not even a skipped run.
    expect(await tasksTitled(title)).toHaveLength(0);
    expect(await runsOf(adminRule.id)).toHaveLength(0);
    // With an explicit reader row the same meeting now qualifies (no run exists yet for this rule and meeting).
    await addReader(meetingId, 'admin');
    await publish(meetingId);
    expect(await tasksTitled(title)).toHaveLength(1);
    expect(await runsOf(adminRule.id)).toHaveLength(1);
    await exec('admin', 'projects.automation.rule.update', { projectId, ruleId: adminRule.id, enabled: false });
  });

  it('gives nothing for a meeting with no published minutes, a disabled rule, a rule with no owner (its member left the org) and an owner who cannot see a private project', async () => {
    const title = `Việc không nên có ${randomUUID().slice(0, 6)}`;
    const ownerRule = (await createRule('owner', { actions: [{ type: 'create_task', title }] })).rule;
    const draftOnly = await seedMeeting('owner', { published: false });
    await publish(draftOnly);
    expect(await tasksTitled(title)).toHaveLength(0);
    // A disabled rule.
    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: ownerRule.id, enabled: false });
    const published = await seedMeeting('owner');
    await publish(published);
    expect(await tasksTitled(title)).toHaveLength(0);
    // A rule whose owner left the org has no owner: the foreign key sets created_by to NULL.
    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: ownerRule.id, enabled: true });
    await sqlAdmin('UPDATE ludy_projects.project_automation_rule SET created_by = NULL WHERE org_id = $1 AND id = $2', [orgId, ownerRule.id]);
    await publish(published);
    expect(await tasksTitled(title)).toHaveLength(0);
    expect(await runsOf(ownerRule.id)).toHaveLength(0);
    // The rule's owner is a member of the org, the recorder and a reader, but the rule sits in a private project they neither own nor belong to.
    await sqlAdmin('UPDATE ludy_projects.project_automation_rule SET enabled = false WHERE org_id = $1 AND id = $2', [orgId, ownerRule.id]);
    const privateTitle = `Việc dự án riêng ${randomUUID().slice(0, 6)}`;
    const privateRuleId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_projects.project_automation_rule (org_id, id, project_id, name, trigger_event, conditions, actions, enabled, created_by)
       VALUES ($1, $2, $3, 'Quy tắc dự án riêng', $4, '[]'::jsonb, $5::jsonb, true, $6)`,
      [orgId, privateRuleId, privateProjectId, TRIGGER, JSON.stringify([{ type: 'create_task', title: privateTitle }]), users.admin],
    );
    const adminMeeting = await seedMeeting('admin');
    await publish(adminMeeting);
    expect(await tasksTitled(privateTitle)).toHaveLength(0);
  });

  it('refuses at run time a rule row written another way that holds a condition or an action that needs a task: a skipped run, no task', async () => {
    const title = `Việc quy tắc sai ${randomUUID().slice(0, 6)}`;
    const ruleId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_projects.project_automation_rule (org_id, id, project_id, name, trigger_event, conditions, actions, enabled, created_by)
       VALUES ($1, $2, $3, 'Quy tắc ghi tay', $4, '[]'::jsonb, $5::jsonb, true, $6)`,
      [orgId, ruleId, projectId, TRIGGER, JSON.stringify([{ type: 'create_task', title }, { type: 'set_status', status: 'done' }]), users.owner],
    );
    const meetingId = await seedMeeting('owner');
    await publish(meetingId);
    expect(await tasksTitled(title)).toHaveLength(0);
    const runs = await runsOf(ruleId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'skipped', detail: { reason: 'meeting_rule_not_allowed' } });
    await sqlAdmin('UPDATE ludy_projects.project_automation_rule SET enabled = false WHERE org_id = $1 AND id = $2', [orgId, ruleId]);
  });

  it('the two checks are the worker\'s: the app login is refused, and a trigger that is not a meeting trigger lists nothing', async () => {
    const meetingId = await seedMeeting('owner');
    const asApp = async (text: string, params: unknown[]): Promise<string | null> => {
      try {
        await appPool.query(text, params);
        return null;
      } catch (error) {
        return (error as { code?: string }).code ?? 'ERR';
      }
    };
    expect(await asApp('SELECT ludy_meetings.automation_meeting_reader($1::uuid, $2::uuid, $3::uuid)', [orgId, meetingId, users.owner])).toBe('42501');
    expect(await asApp('SELECT * FROM ludy_projects.automation_meeting_rules($1::uuid, $2::text, $3::uuid)', [orgId, TRIGGER, meetingId])).toBe('42501');
    const listed = await workerPool.query('SELECT * FROM ludy_projects.automation_meeting_rules($1::uuid, $2::text, $3::uuid)', [orgId, 'task.created', meetingId]);
    expect(listed.rows).toEqual([]);
    const reader = await workerPool.query<{ ok: boolean }>('SELECT ludy_meetings.automation_meeting_reader($1::uuid, $2::uuid, $3::uuid) AS ok', [orgId, meetingId, users.outsider]);
    expect(reader.rows[0]?.ok).toBe(false);
  });
  it('the Meetings reader and the rules list say no for a disabled account, a meeting past its text retention date and an app the org switched off (Platform PO review of #7115)', async () => {
    const reads = async (meetingId: string, who: string) =>
      (await workerPool.query<{ ok: boolean }>('SELECT ludy_meetings.automation_meeting_reader($1::uuid, $2::uuid, $3::uuid) AS ok', [orgId, meetingId, users[who]])).rows[0]?.ok;
    const listsFor = async (meetingId: string) =>
      (await workerPool.query('SELECT * FROM ludy_projects.automation_meeting_rules($1::uuid, $2::text, $3::uuid)', [orgId, TRIGGER, meetingId])).rows.length;
    const setAppsOff = (apps: string[]) =>
      admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query('UPDATE ludy_kernel.tenant SET apps_off = $2::text[] WHERE org_id = $1', [orgId, apps]);
        await c.query('COMMIT');
      });
    const rule = (await createRule('admin', { actions: [{ type: 'create_task', title: `Việc kiểm tra ${randomUUID().slice(0, 6)}` }] })).rule;
    const meetingId = await seedMeeting('admin');
    expect(await reads(meetingId, 'admin')).toBe(true);
    expect(await listsFor(meetingId)).toBeGreaterThanOrEqual(1);

    // A disabled account keeps its member row but reads nothing.
    await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [users.admin]);
    try {
      expect(await reads(meetingId, 'admin')).toBe(false);
    } finally {
      await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [users.admin]);
    }
    expect(await reads(meetingId, 'admin')).toBe(true);

    // A meeting whose text retention date has passed (before the shred) reads as nothing.
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, meetingId]);
    expect(await reads(meetingId, 'admin')).toBe(false);
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date + 365 WHERE org_id = $1 AND id = $2', [orgId, meetingId]);
    expect(await reads(meetingId, 'admin')).toBe(true);

    // Meetings switched off: the reader says no, so no rule starts for a minutes event that was queued before.
    await setAppsOff(['meetings']);
    try {
      expect(await reads(meetingId, 'admin')).toBe(false);
      expect(await listsFor(meetingId)).toBe(0);
    } finally {
      await setAppsOff([]);
    }
    // Projects switched off: the rules list is empty even though the reader still says yes.
    await setAppsOff(['projects']);
    try {
      expect(await reads(meetingId, 'admin')).toBe(true);
      expect(await listsFor(meetingId)).toBe(0);
    } finally {
      await setAppsOff([]);
    }
    expect(await listsFor(meetingId)).toBeGreaterThanOrEqual(1);
    await exec('admin', 'projects.automation.rule.update', { projectId, ruleId: rule.id, enabled: false });
  });

  it('recovers a failed meeting-rule run after the rule is edited without burning the once-per-event key (#7597)', async () => {
    await exec('owner', 'projects.column.init_defaults', { projectId });
    const col = await exec<{ column: { id: string } }>('owner', 'projects.column.create', {
      projectId,
      name: `Cột tạm ${randomUUID().slice(0, 6)}`,
      taskStatus: 'todo',
    });
    const title = `Việc khôi phục ${randomUUID().slice(0, 6)}`;
    const rule = (
      await createRule('owner', {
        actions: [{ type: 'create_task', title, columnId: col.column.id }],
      })
    ).rule;
    // Remove the column after the rule is saved so the first dispatch fails with COLUMN_NOT_FOUND.
    await sqlAdmin('DELETE FROM ludy_projects.project_column WHERE org_id = $1 AND id = $2', [orgId, col.column.id]);
    const meetingId = await seedMeeting('owner');

    const first = await publish(meetingId);
    expect(first.applied).toBe(0);
    expect(await tasksTitled(title)).toHaveLength(0);
    const failedRuns = await sqlAdmin<{ status: string; error_code: string | null }>(
      'SELECT status, error_code FROM ludy_projects.project_automation_run WHERE org_id = $1 AND rule_id = $2',
      [orgId, rule.id],
    );
    expect(failedRuns).toHaveLength(1);
    expect(failedRuns[0]).toMatchObject({ status: 'failed', error_code: 'COLUMN_NOT_FOUND' });

    // Re-publishing before the rule is fixed does not loop-retry or create duplicate runs.
    const stillBroken = await publish(meetingId);
    expect(stillBroken.applied).toBe(0);
    expect(await runsOf(rule.id)).toHaveLength(1);

    // Fix the rule by removing the deleted columnId: bumps rule.updated_at above run.updated_at.
    await exec('owner', 'projects.automation.rule.update', {
      projectId,
      ruleId: rule.id,
      actions: [{ type: 'create_task', title }],
    });
    const recovered = await publish(meetingId);
    expect(recovered.applied).toBe(1);
    expect(await tasksTitled(title)).toHaveLength(1);
    const afterRecovery = await sqlAdmin<{ status: string; error_code: string | null; task_id: string | null }>(
      'SELECT status, error_code, task_id FROM ludy_projects.project_automation_run WHERE org_id = $1 AND rule_id = $2',
      [orgId, rule.id],
    );
    expect(afterRecovery).toHaveLength(1);
    expect(afterRecovery[0]?.status).toBe('applied');
    expect(afterRecovery[0]?.error_code).toBeNull();
    expect(afterRecovery[0]?.task_id).toBeTruthy();

    // Once applied, subsequent publishes stay permanently deduped.
    const again = await publish(meetingId);
    expect(again.applied).toBe(0);
    expect(await tasksTitled(title)).toHaveLength(1);
    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, enabled: false });
  });

  it('leaks zero meeting text into audit_event, outbox, notification or webhook payloads (#7597 item 7b)', async () => {
    const titleCanary = `CANARY_MEETING_TITLE_${randomUUID().slice(0, 8)}`;
    const summaryCanary = `CANARY_MEETING_SUMMARY_${randomUUID().slice(0, 8)}`;
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', now(), now() + interval '30 minutes', 1800, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users.owner, titleCanary],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, $3, '[]'::jsonb, 'manual', 'published')`,
      [orgId, meetingId, summaryCanary],
    );

    const taskTitle = `Việc canary ${randomUUID().slice(0, 6)}`;
    const webhookUrl = 'https://hooks.example.com/meeting-canary-7597';
    const rule = (
      await createRule('owner', {
        actions: [
          { type: 'create_task', title: taskTitle, priority: 'medium' },
          { type: 'notify_member', target: 'project_owner' },
          { type: 'emit_webhook', url: webhookUrl },
        ],
      })
    ).rule;

    const dispatched = await publish(meetingId);
    expect(dispatched.applied).toBe(1);

    const audits = await sqlAdmin<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command IN ('projects.automation.dispatch', 'projects.automation.queue_webhook')`,
      [orgId],
    );
    expect(audits.length).toBeGreaterThanOrEqual(2);

    const outboxWebhooks = await sqlAdmin<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.automation.webhook_requested' AND payload->>'ruleId' = $2`,
      [orgId, rule.id],
    );
    expect(outboxWebhooks).toHaveLength(1);
    expect(Object.keys(outboxWebhooks[0]?.payload ?? {}).sort()).toEqual([
      'projectId',
      'ruleId',
      'runId',
      'taskId',
      'triggerEvent',
      'triggeredAt',
      'url',
    ]);

    const notifications = await sqlAdmin<{ kind: string; detail: unknown }>(
      `SELECT kind, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'projects.automation_alert' AND detail->>'ruleId' = $2`,
      [orgId, rule.id],
    );
    expect(notifications).toHaveLength(1);

    const allOutbox = await sqlAdmin<{ type: string; payload: unknown }>('SELECT type, payload FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]);
    const runs = await runsOf(rule.id);
    const tasks = await sqlAdmin<{ title: string; description: string | null }>('SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND title = $2', [orgId, taskTitle]);

    const combined = JSON.stringify({ audits, allOutbox, notifications, runs, tasks });
    expect(combined).not.toContain(titleCanary);
    expect(combined).not.toContain(summaryCanary);
    expect(combined).not.toContain(MEETING_TITLE);

    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, enabled: false });
  });
});
