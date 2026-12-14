// SPDX-License-Identifier: AGPL-3.0-only
// The overdue sweep of meeting action items (#7090, step 2b-sweep) on PostgreSQL 17: the two worker-only definers list only the open action items of published minutes that are late (not a draft, not a meeting with no
// published minutes, not an erased one, not a done task, not one due today or later, not one more than 14 days late), ids and the date only, bounded, and no request login can call them; the sweep makes exactly one task
// per rule, item and due date however often it runs, makes another when the due date moves, and gives nothing to a rule whose owner may not read the meeting; the run keeps ids only. Set LUDY_TEST_ADMIN_URL (or
// CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectAutomationRuleView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { MEETING_OVERDUE_SWEEP_ITEMS_PER_ORG, sweepMeetingActionItemOverdue, vietnamToday } from '../src/projects-automations-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TRIGGER = 'meeting.action_item_overdue';
const MEETING_TITLE = 'Họp chốt giá riêng cho khách Bình Minh';
const ITEM_TITLE = 'Gửi báo giá cho khách Bình Minh trước thứ Sáu';
const RULE_TASK_TITLE = 'Nhắc việc quá hạn sau cuộc họp';
// Noon in Hà Nội on this day: "today" for every call of the sweep and the definers below.
const NOW = new Date('2027-05-12T05:00:00Z');
const TODAY = '2027-05-12';

suite('the overdue sweep of meeting action items (#7090, step 2b-sweep)', () => {
  const dbName = `ludy_test_automation_overdue_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (who: string) => ({ ...asUser(who), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
  const exec = <T>(who: string, name: string, input: unknown) => runtime.execute<T>(name, input, { actor: asUser(who), orgId, idempotencyKey: randomUUID() });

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

  // A meeting of `recorder`, with published minutes unless asked otherwise. It is private (attendees only): an org-visible meeting is readable by every member whose whole org is in scope (#7134), so the case below
  // about a rule owner who is neither the recorder nor a reader needs a meeting only those two can read.
  async function seedMeeting(recorder: string, opts: { published?: boolean; retentionDays?: number } = {}): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + $5::int)`,
      [orgId, meetingId, users[recorder], MEETING_TITLE, opts.retentionDays ?? 365],
    );
    if (opts.published !== false) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Hai bên chốt giá và hẹn gửi báo giá.', '[]'::jsonb, 'manual', 'published')`,
        [orgId, meetingId],
      );
    }
    return meetingId;
  }
  // An action item of a meeting: published and with a parsed date unless asked otherwise.
  async function seedItem(meetingId: string, over: { stage?: string; whenParsed?: string | null; taskId?: string } = {}): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status, when_parsed, task_id) VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8)`,
      [orgId, id, meetingId, ITEM_TITLE, over.stage ?? 'published', over.taskId ? 'accepted' : 'suggested', over.whenParsed === undefined ? '2027-05-09' : over.whenParsed, over.taskId ?? null],
    );
    return id;
  }
  // A task of the org made as a person makes one, in the status asked for (the commands set it, not a write of ours).
  async function seedTask(status: 'in_progress' | 'done', due: string): Promise<string> {
    const title = `Việc nối với ý họp ${randomUUID().slice(0, 6)}`;
    await exec('owner', 'kernel.task.create', { title, assigneePositionId: null, due });
    const id = (await sqlAdmin<{ id: string }>('SELECT id FROM ludy_kernel.task WHERE org_id = $1 AND title = $2', [orgId, title]))[0]?.id as string;
    await exec('owner', 'kernel.task.set_status', { id, status });
    return id;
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
  const sweep = () => sweepMeetingActionItemOverdue({ runtime: workerRuntime, workerDb, now: () => NOW });
  const listed = (limit = 200) =>
    workerPool.query<{ meeting_id: string; action_item_id: string; due_on: string }>(
      'SELECT meeting_id, action_item_id, due_on::text AS due_on FROM ludy_meetings.automation_overdue_action_items($1, $2::date, $3)',
      [orgId, TODAY, limit],
    );
  const tasksTitled = (title: string) => sqlAdmin<{ id: string }>('SELECT id FROM ludy_kernel.task WHERE org_id = $1 AND title = $2', [orgId, title]);
  const runsOf = (ruleId: string) =>
    sqlAdmin<{ status: string; task_id: string | null; detail: Record<string, unknown> }>('SELECT status, task_id, detail FROM ludy_projects.project_automation_run WHERE org_id = $1 AND rule_id = $2', [orgId, ruleId]);

  async function person(key: string) {
    emails[key] = `${key}-${randomUUID().slice(0, 6)}@automation-overdue.test`;
    users[key] = await upsertIdentity(createDb(appPool), { issuer: 'automation-overdue', subject: randomUUID(), email: emails[key], name: key });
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
    await setRolePasswords(adminUrl, { ludy_app: 'auto-overdue-app-pw', ludy_worker: 'auto-overdue-worker-pw' });
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'auto-overdue-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'auto-overdue-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    // Meetings is registered too: the sweep asks the runtime whether Meetings is on for the org, and a module the runtime did not register is never on.
    const registry = { commands: [...kernelCommands, ...projectsCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries, ...meetingsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(registry);
    workerDb = createDb(workerPool);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'admin', 'outsider']) await person(key);
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Họp Tự động')).orgId;
    await join('admin', 'admin');
    projectId = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án sau cuộc họp' })).projectId;
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists only the open action items of published minutes that are late, ids and the date only, newest first, and bounded', async () => {
    const meetingId = await seedMeeting('owner');
    const late = await seedItem(meetingId, { whenParsed: '2027-05-09' });
    const lateButOlder = await seedItem(meetingId, { whenParsed: '2027-05-02' });
    await seedItem(meetingId, { whenParsed: TODAY });
    await seedItem(meetingId, { whenParsed: '2027-05-13' });
    await seedItem(meetingId, { whenParsed: null });
    await seedItem(meetingId, { whenParsed: '2027-04-01' });
    await seedItem(meetingId, { stage: 'draft', whenParsed: '2027-05-09' });
    // A linked task decides: a done one is not open, an open one brings its own due day (a day in Hà Nội).
    await seedItem(meetingId, { whenParsed: '2027-05-09', taskId: await seedTask('done', '2027-05-09T05:00:00Z') });
    const withTask = await seedItem(meetingId, { whenParsed: '2027-05-11', taskId: await seedTask('in_progress', '2027-05-08T20:00:00Z') });
    // Another meeting with no published minutes, and one whose text is erased: nothing.
    const unpublished = await seedMeeting('owner', { published: false });
    await seedItem(unpublished, { whenParsed: '2027-05-09' });
    const erased = await seedMeeting('owner', { retentionDays: -1 });
    await seedItem(erased, { whenParsed: '2027-05-09' });
    const rows = (await listed()).rows.filter((r) => r.meeting_id === meetingId);
    // Newest due date first: the two items of 9 May (the second by its task's due day, 20:00 UTC on the 8th is 9 May in Hà Nội) in id order, then the one of 2 May.
    const ids = rows.map((r) => r.action_item_id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids.slice(0, 2))).toEqual(new Set([late, withTask]));
    expect(ids[2]).toBe(lateButOlder);
    expect(rows.map((r) => r.due_on)).toEqual(['2027-05-09', '2027-05-09', '2027-05-02']);
    expect((await listed()).rows.filter((r) => r.meeting_id === unpublished || r.meeting_id === erased)).toEqual([]);
    // Ids and a date, never text.
    expect(JSON.stringify((await listed()).rows)).not.toContain('Bình Minh');
    expect(Object.keys((await listed()).rows[0] ?? {}).sort()).toEqual(['action_item_id', 'due_on', 'meeting_id']);
    // The bound: one row when asked for one, the newest late.
    expect((await listed(1)).rows).toHaveLength(1);
    expect(MEETING_OVERDUE_SWEEP_ITEMS_PER_ORG).toBe(200);
  });

  it('lists the orgs that have such an item and an enabled overdue rule, after a cursor, and nothing for an org with none, with the app off, or for no date (#7240)', async () => {
    const orgsList = async (after: string | null = null) =>
      (await workerPool.query<{ org_id: string }>('SELECT org_id FROM ludy_meetings.automation_overdue_orgs($1::date, $2::uuid, 50)', [TODAY, after])).rows.map((r) => r.org_id);
    const setAppsOff = (apps: string[]) =>
      admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query('UPDATE ludy_kernel.tenant SET apps_off = $2::text[] WHERE org_id = $1', [orgId, apps]);
        await c.query('COMMIT');
      });

    // Late items but no overdue rule: nothing for the sweep to start, so the org is not listed.
    expect(await orgsList()).not.toContain(orgId);

    const rule = (await createRule('owner')).rule;
    try {
      expect(await orgsList()).toContain(orgId);
      expect(await orgsList(orgId)).not.toContain(orgId);
      const noDate = await workerPool.query('SELECT org_id FROM ludy_meetings.automation_overdue_orgs(NULL, NULL, 50)');
      expect(noDate.rows).toEqual([]);
      const farBefore = await workerPool.query('SELECT org_id FROM ludy_meetings.automation_overdue_orgs($1::date, NULL, 50)', ['2027-04-01']);
      expect(farBefore.rows).toEqual([]);

      // A disabled rule, and the Meetings or Projects app switched off, each leave the org out.
      await sqlAdmin('UPDATE ludy_projects.project_automation_rule SET enabled = false WHERE org_id = $1 AND id = $2', [orgId, rule.id]);
      expect(await orgsList()).not.toContain(orgId);
      await sqlAdmin('UPDATE ludy_projects.project_automation_rule SET enabled = true WHERE org_id = $1 AND id = $2', [orgId, rule.id]);
      expect(await orgsList()).toContain(orgId);
      for (const app of ['meetings', 'projects']) {
        await setAppsOff([app]);
        try {
          expect(await orgsList()).not.toContain(orgId);
        } finally {
          await setAppsOff([]);
        }
      }
      expect(await orgsList()).toContain(orgId);
    } finally {
      // The later tests count the tasks of their own rule: this one must not stay.
      await sqlAdmin('DELETE FROM ludy_projects.project_automation_rule WHERE org_id = $1 AND id = $2', [orgId, rule.id]);
    }
  });

  it('is the worker\'s: no request login can call either definer', async () => {
    await expect(appPool.query('SELECT * FROM ludy_meetings.automation_overdue_action_items($1, $2::date, 5)', [orgId, TODAY])).rejects.toThrow(/permission denied/);
    await expect(appPool.query('SELECT * FROM ludy_meetings.automation_overdue_orgs($1::date, NULL, 5)', [TODAY])).rejects.toThrow(/permission denied/);
  });

  it('makes one task per rule, item and due date however often it runs, another when the due date moves, and none for a rule whose owner may not read the meeting', async () => {
    // The late items of the first test would start the rule too: this test is about its own item.
    await sqlAdmin('DELETE FROM ludy_meetings.action_item WHERE org_id = $1', [orgId]);
    const rule = (await createRule('owner')).rule;
    const adminTitle = `Việc của admin ${randomUUID().slice(0, 6)}`;
    const adminRule = (await createRule('admin', { actions: [{ type: 'create_task', title: adminTitle }] })).rule;
    const disabled = (await createRule('owner', { enabled: false, actions: [{ type: 'create_task', title: 'Quy tắc đã tắt' }] })).rule;
    const meetingId = await seedMeeting('owner');
    const itemId = await seedItem(meetingId, { whenParsed: '2027-05-09' });
    const before = (await tasksTitled(RULE_TASK_TITLE)).length;
    const first = await sweep();
    expect(first.applied).toBeGreaterThanOrEqual(1);
    expect(await tasksTitled(RULE_TASK_TITLE)).toHaveLength(before + 1);
    // Another pass finds the item late again: the same event, no new task.
    await sweep();
    await sweep();
    expect(await tasksTitled(RULE_TASK_TITLE)).toHaveLength(before + 1);
    const runs = await runsOf(rule.id);
    const ofItem = runs.filter((r) => r.detail.actionItemId === itemId);
    expect(ofItem).toHaveLength(1);
    expect(ofItem[0]).toMatchObject({ status: 'applied' });
    expect(ofItem[0]?.detail).toMatchObject({ actions: ['create_task'], meetingId, actionItemId: itemId });
    expect(JSON.stringify(runs)).not.toContain('Bình Minh');
    // The admin owns a rule but is neither the recorder nor a reader of the meeting: no task, no run. A disabled rule: none either.
    expect(await tasksTitled(adminTitle)).toHaveLength(0);
    expect(await runsOf(adminRule.id)).toHaveLength(0);
    expect(await runsOf(disabled.id)).toHaveLength(0);
    // The due date is moved: a new event, one more task, and the first stays.
    await sqlAdmin('UPDATE ludy_meetings.action_item SET when_parsed = $3::date WHERE org_id = $1 AND id = $2', [orgId, itemId, '2027-05-10']);
    await sweep();
    expect(await tasksTitled(RULE_TASK_TITLE)).toHaveLength(before + 2);
    expect((await runsOf(rule.id)).filter((r) => r.detail.actionItemId === itemId)).toHaveLength(2);
    // The admin becomes a reader of the meeting: now their rule fires, once.
    await addReader(meetingId, 'admin');
    await sweep();
    await sweep();
    expect(await tasksTitled(adminTitle)).toHaveLength(1);
    // The same task of the rule is never made from the item's words.
    const made = await sqlAdmin<{ title: string; description: string | null }>('SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND title IN ($2, $3)', [orgId, RULE_TASK_TITLE, adminTitle]);
    expect(JSON.stringify(made)).not.toContain('Bình Minh');
    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, enabled: false });
    await exec('admin', 'projects.automation.rule.update', { projectId, ruleId: adminRule.id, enabled: false });
  });

  it('asks for the rules once per meeting, skips every item of a meeting with no rule, and dispatches each item of the others with the same rules', async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.action_item WHERE org_id = $1', [orgId]);
    const title = `Nhắc hai ý họp ${randomUUID().slice(0, 6)}`;
    const first = await seedMeeting('owner');
    const second = await seedMeeting('owner');
    for (const [meetingId, whenParsed] of [[first, '2027-05-09'], [first, '2027-05-08'], [second, '2027-05-09']] as const) await seedItem(meetingId, { whenParsed });
    // An org with no enabled rule of the overdue trigger is not listed at all (#7240): nothing is looked up, nothing dispatched.
    expect(await sweep()).toMatchObject({ checked: 0, ruleLookups: 0, applied: 0, failures: 0 });
    // A rule whose owner cannot read these meetings (a member who is neither the recorder nor a reader of an attendees-only meeting) matches nothing in the anti-join (#7597):
    // zero items checked, zero rule lookups, nothing dispatched.
    const blind = (await createRule('admin', { actions: [{ type: 'create_task', title: `Việc không đọc được ${randomUUID().slice(0, 6)}` }] })).rule;
    const none = await sweep();
    expect(none).toMatchObject({ checked: 0, ruleLookups: 0, applied: 0, failures: 0 });
    expect(await tasksTitled(title)).toHaveLength(0);
    // A rule: two rule lookups (once per meeting), and one task for each of the three items.
    const rule = (await createRule('owner', { actions: [{ type: 'create_task', title }] })).rule;
    const withRule = await sweep();
    expect(withRule).toMatchObject({ checked: 3, ruleLookups: 2, applied: 3, failures: 0 });
    expect(await tasksTitled(title)).toHaveLength(3);
    // Another pass skips every already-fired item (#7597): zero checked, zero lookups, zero extra dispatch audit rows.
    const auditsBefore = (
      await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'projects.automation.dispatch'`, [orgId])
    )[0]?.n;
    expect(await sweep()).toMatchObject({ checked: 0, ruleLookups: 0, applied: 0, failures: 0 });
    const auditsAfter = (
      await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'projects.automation.dispatch'`, [orgId])
    )[0]?.n;
    expect(auditsAfter).toBe(auditsBefore);
    expect(await tasksTitled(title)).toHaveLength(3);
    expect((await runsOf(rule.id)).filter((r) => r.status === 'applied')).toHaveLength(3);
    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, enabled: false });
    await exec('admin', 'projects.automation.rule.update', { projectId, ruleId: blind.id, enabled: false });
  });

  it('recovers a failed overdue rule once the rule is fixed, without re-failing on every sweep while broken (#7597)', async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.action_item WHERE org_id = $1', [orgId]);
    await exec('owner', 'projects.column.init_defaults', { projectId });
    const col = await exec<{ column: { id: string } }>('owner', 'projects.column.create', {
      projectId,
      name: `Cột quá hạn ${randomUUID().slice(0, 6)}`,
      taskStatus: 'todo',
    });
    const title = `Nhắc khôi phục ${randomUUID().slice(0, 6)}`;
    const rule = (await createRule('owner', { actions: [{ type: 'create_task', title, columnId: col.column.id }] })).rule;
    await sqlAdmin('DELETE FROM ludy_projects.project_column WHERE org_id = $1 AND id = $2', [orgId, col.column.id]);
    const meetingId = await seedMeeting('owner');
    await seedItem(meetingId, { whenParsed: '2027-05-09' });

    const first = await sweep();
    expect(first).toMatchObject({ checked: 1, applied: 0, failures: 0 });
    expect(await tasksTitled(title)).toHaveLength(0);
    expect((await runsOf(rule.id))[0]?.status).toBe('failed');

    // While the rule is unedited, the anti-join skips the already-failed item.
    expect(await sweep()).toMatchObject({ checked: 0, ruleLookups: 0, applied: 0 });

    // Once the rule is fixed, the next sweep re-admits the item and applies it in-place.
    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, actions: [{ type: 'create_task', title }] });
    expect(await sweep()).toMatchObject({ checked: 1, applied: 1, failures: 0 });
    expect(await tasksTitled(title)).toHaveLength(1);
    const runs = await runsOf(rule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('applied');
    expect(await sweep()).toMatchObject({ checked: 0, ruleLookups: 0, applied: 0 });
    await exec('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, enabled: false });
  });

  it('takes an item\'s due date from its task once there is one: a cleared due is not late, a moved one follows the task, in both definers (#8869)', async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.action_item WHERE org_id = $1', [orgId]);
    const orgsList = async () => (await workerPool.query<{ org_id: string }>('SELECT org_id FROM ludy_meetings.automation_overdue_orgs($1::date, NULL, 50)', [TODAY])).rows.map((r) => r.org_id);
    // A task as a person leaves it: in progress, with the due date asked for (NULL when it was cleared on accept).
    const taskWithDue = async (due: string | null) => {
      const id = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, due) VALUES ($1, $2, $3, 'human', 'system', 'in_progress', $4::timestamptz)`, [orgId, id, `Việc hạn ${id.slice(0, 6)}`, due]);
      return id;
    };
    const rule = (await createRule('owner')).rule;
    try {
      const meetingId = await seedMeeting('owner');
      // Spoken on 9 May (late), but the task carries no due date (cleared on accept) or one in the future: neither is late any more.
      const cleared = await seedItem(meetingId, { whenParsed: '2027-05-09', taskId: await taskWithDue(null) });
      const moved = await seedItem(meetingId, { whenParsed: '2027-05-09', taskId: await taskWithDue('2027-05-20T05:00:00Z') });
      expect((await listed()).rows.filter((r) => r.meeting_id === meetingId)).toEqual([]);
      expect(await orgsList()).not.toContain(orgId);

      // Spoken for the future, but the task is late (20:00 UTC on the 8th is 9 May in Hà Nội): late by the task's date. An item with no task keeps its spoken date.
      const late = await seedItem(meetingId, { whenParsed: '2027-05-20', taskId: await taskWithDue('2027-05-08T20:00:00Z') });
      const noTask = await seedItem(meetingId, { whenParsed: '2027-05-09' });
      const rows = (await listed()).rows.filter((r) => r.meeting_id === meetingId);
      expect(new Set(rows.map((r) => r.action_item_id))).toEqual(new Set([late, noTask]));
      expect(rows.map((r) => r.due_on)).toEqual(['2027-05-09', '2027-05-09']);
      expect(rows.map((r) => r.action_item_id)).not.toContain(cleared);
      expect(rows.map((r) => r.action_item_id)).not.toContain(moved);
      expect(await orgsList()).toContain(orgId);
    } finally {
      await sqlAdmin('DELETE FROM ludy_projects.project_automation_rule WHERE org_id = $1 AND id = $2', [orgId, rule.id]);
      await sqlAdmin('DELETE FROM ludy_meetings.action_item WHERE org_id = $1', [orgId]);
    }
  });

  it('gives a date in Asia/Ho_Chi_Minh as today', () => {
    expect(vietnamToday(new Date('2027-05-12T16:59:00Z'))).toBe('2027-05-12');
    expect(vietnamToday(new Date('2027-05-12T17:00:00Z'))).toBe('2027-05-13');
  });
});
