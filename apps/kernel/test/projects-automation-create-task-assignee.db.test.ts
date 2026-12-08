// SPDX-License-Identifier: AGPL-3.0-only
// The assignee of a `create_task` automation action on PostgreSQL 17 (#7150, found by the e2e of #7136). The task of the action is given to the assignee's position, so rule create and update refuse a member who holds
// none; an assignee already stored on a rule is left alone by an update (a rule can still be renamed or switched off after its assignee lost the seat); and at run time a seat that is gone makes the task unassigned and the
// run says so (`detail.assigneeDropped`), instead of the whole run failing with nothing made. The rule starts from published minutes (#7090), which needs no task, so one meeting is one run. Set LUDY_TEST_ADMIN_URL (or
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
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { runProjectsAutomationDispatchJob } from '../src/projects-automations-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TRIGGER = 'meeting.minutes_published';
const INVALID_RULE = 'PROJECT_AUTOMATION_INVALID_RULE';

suite('the assignee of a create_task automation action (#7150)', () => {
  const dbName = `ludy_test_automation_assignee_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function person(key: string) {
    emails[key] = `${key}-${randomUUID().slice(0, 6)}@automation-assignee.test`;
    users[key] = await upsertIdentity(createDb(appPool), { issuer: 'automation-assignee', subject: randomUUID(), email: emails[key], name: key });
  }
  async function join(key: string, role: 'admin' | 'member') {
    const inv = await runtime.execute<{ acceptPath: string }>('kernel.member.invite.create', { email: emails[key], role }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
    await runtime.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(key) });
  }
  // A member of the org, with a seat of their own (a position they hold) or none. Returns the seat's id, or null.
  async function member(key: string, withSeat: boolean): Promise<string | null> {
    await person(key);
    await join(key, 'member');
    if (!withSeat) return null;
    const seat = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id) VALUES ($1, $2, $3, 'kernel', 'member', $4)`, [orgId, seat, `Vị trí của ${key}`, users[key]]);
    return seat;
  }
  const archiveSeat = (seat: string) => sqlAdmin(`UPDATE ludy_kernel.position SET status = 'archived' WHERE org_id = $1 AND id = $2`, [orgId, seat]);

  // A meeting of the owner shared with the whole company, with published minutes, and the job the relay hands the worker when they are published.
  async function publishedMeeting(): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp giao việc', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users.owner],
    );
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Chốt báo giá.', '[]'::jsonb, 'manual', 'published')`, [orgId, meetingId]);
    return meetingId;
  }
  const publish = (meetingId: string) =>
    runProjectsAutomationDispatchJob({ runtime: workerRuntime, workerDb }, { orgId, eventId: randomUUID(), triggerEvent: TRIGGER, meetingId, triggeredAt: new Date().toISOString() });
  const createRule = (title: string, assignUserId: string | null, name = `Quy tắc ${randomUUID().slice(0, 6)}`) =>
    exec<{ rule: ProjectAutomationRuleView }>('owner', 'projects.automation.rule.create', {
      projectId,
      name,
      triggerEvent: TRIGGER,
      actions: [{ type: 'create_task', title, priority: 'high', ...(assignUserId ? { assignUserId } : {}) }],
    });
  const tasksTitled = (title: string) => sqlAdmin<{ id: string; assignee_position_id: string | null }>('SELECT id, assignee_position_id FROM ludy_kernel.task WHERE org_id = $1 AND title = $2 ORDER BY created_at', [orgId, title]);
  const runsOf = (ruleId: string) =>
    sqlAdmin<{ status: string; task_id: string | null; error_code: string | null; detail: Record<string, unknown> }>(
      'SELECT status, task_id, error_code, detail FROM ludy_projects.project_automation_run WHERE org_id = $1 AND rule_id = $2 ORDER BY created_at',
      [orgId, ruleId],
    );

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'auto-assignee-app-pw', ludy_worker: 'auto-assignee-worker-pw' });
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'auto-assignee-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'auto-assignee-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    const registry = { commands: [...kernelCommands, ...projectsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(registry);
    workerDb = createDb(workerPool);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    await person('owner');
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Giao Việc')).orgId;
    projectId = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án giao việc' })).projectId;
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses at rule create and update an assignee who holds no position, and accepts one who does', async () => {
    await member('seated', true);
    await member('unseated', false);
    expect(await refuses(createRule('Việc cho người chưa có vị trí', users.unseated as string))).toBe(INVALID_RULE);
    const ok = await createRule('Việc cho người có vị trí', users.seated as string);
    expect(ok.rule.actions[0]).toMatchObject({ type: 'create_task', assignUserId: users.seated });
    // No assignee at all is always fine, and an update that names the unseated member is refused as the create is.
    const open = await createRule('Việc không có người nhận', null);
    expect(await refuses(exec('owner', 'projects.automation.rule.update', { projectId, ruleId: open.rule.id, actions: [{ type: 'create_task', title: 'Việc không có người nhận', assignUserId: users.unseated }] }))).toBe(INVALID_RULE);
    const updated = await exec<{ rule: ProjectAutomationRuleView }>('owner', 'projects.automation.rule.update', { projectId, ruleId: open.rule.id, actions: [{ type: 'create_task', title: 'Việc không có người nhận', assignUserId: users.seated }] });
    expect(updated.rule.actions[0]).toMatchObject({ assignUserId: users.seated });
  });

  it('leaves the assignee a rule already names alone on an update, so a rule can still be renamed after its assignee lost the seat', async () => {
    const seat = (await member('seatedThenGone', true)) as string;
    const title = 'Việc cho người sẽ mất vị trí';
    const { rule } = await createRule(title, users.seatedThenGone as string, 'Tên cũ');
    await archiveSeat(seat);
    const renamed = await exec<{ rule: ProjectAutomationRuleView }>('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, name: 'Tên mới', actions: rule.actions });
    expect(renamed.rule.name).toBe('Tên mới');
    // Naming a different member who holds no seat is a new assignee and is checked.
    expect(await refuses(exec('owner', 'projects.automation.rule.update', { projectId, ruleId: rule.id, actions: [{ type: 'create_task', title, assignUserId: users.unseated }] }))).toBe(INVALID_RULE);
  });

  it('gives the task to the assignee\'s seat, and makes it unassigned, with the run saying so, once the seat is gone', async () => {
    const seat = (await member('seatedLater', true)) as string;
    const title = 'Việc giao theo vị trí';
    const { rule } = await createRule(title, users.seatedLater as string);

    await publish(await publishedMeeting());
    const first = await tasksTitled(title);
    expect(first).toHaveLength(1);
    expect(first[0]?.assignee_position_id).toBe(seat);
    const firstRuns = await runsOf(rule.id);
    expect(firstRuns).toHaveLength(1);
    expect(firstRuns[0]).toMatchObject({ status: 'applied', error_code: null });
    expect(firstRuns[0]?.detail).not.toHaveProperty('assigneeDropped');

    // The seat is archived after the rule was saved: the next meeting still makes its task, with nobody to give it to, and the run records it. The run is applied, not failed.
    await archiveSeat(seat);
    await publish(await publishedMeeting());
    const all = await tasksTitled(title);
    expect(all).toHaveLength(2);
    expect(all[1]?.assignee_position_id).toBeNull();
    const runs = await runsOf(rule.id);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ status: 'applied', error_code: null, task_id: all[1]?.id });
    expect(runs[1]?.detail).toMatchObject({ assigneeDropped: true });
  });
});
