// SPDX-License-Identifier: AGPL-3.0-only
// The apps an org turned off (ADR-0053, issue #3313; slice a of #3307) on a real PostgreSQL 17: every org starts with
// every app on (apps_off empty, version 1); only an owner or admin changes it, through the audited R2 command
// kernel.org.set_app, one app at a time, never kernel, never an app the build does not ship; any other write of the
// column or its version is refused by the database (tenant_apps_guard, tenant_apps_requires_audit), and the shape holds
// for staff too; org_app_on answers the choice to the API and the worker only; another org is untouched.
// Set CROVE_TEST_ADMIN_URL to a superuser URL; the run creates and drops its own database.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type AgentActor, type CommandDef } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const ROLES = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader'];
const SHIPPED = ['kernel', 'finance', 'social', 'hr'] as const;
const suite = ADMIN ? describe : describe.skip;

type Actor = { type: 'user'; userId: string; aal: 'aal1' | 'aal2'; sessionId?: string; mfaAt?: number };

suite('apps an org turned off on PostgreSQL (ADR-0053)', () => {
  const dbName = `ludy_test_orgapps_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  // The worker login role's runtime and URL, where agents run.
  let worker: Runtime;
  let workerPool: pg.Pool;
  let workerUrl = '';
  // What the billing port answers for each org; absent means self-host's `full`.
  const entitlements = new Map<string, readonly string[]>();
  const clients: pg.Client[] = [];

  const asUser = (userId: string): Actor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): Actor => ({ type: 'user', userId, aal: 'aal2', sessionId: '7e1c2b4a-5d6f-4a8b-9c0d-1e2f3a4b5c6d', mfaAt: Math.floor(Date.now() / 1000) });

  async function connect(url: string): Promise<pg.Client> {
    const client = createDbClient({ connectionString: url }, dbIds, { canonicalizeCatalog: false });
    await client.connect();
    clients.push(client);
    return client;
  }

  async function withAdmin<T>(fn: (admin: pg.Client) => Promise<T>): Promise<T> {
    const admin = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await admin.connect();
    try {
      return await fn(admin);
    } finally {
      await admin.end();
    }
  }

  // Runs fn as the API login role in the user's sealed context of the org, then commits (so deferred triggers run).
  async function committedInContext(userId: string, orgId: string, fn: (c: pg.Client) => Promise<void>): Promise<void> {
    const app = await connect(appUrl);
    await app.query('BEGIN');
    try {
      await app.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      await fn(app);
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const person = (name: string) => upsertIdentity(createDb(pool), { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@orgapps.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Apps ${randomUUID().slice(0, 6)}`);
    const [admin, member, viewer] = [await person('admin'), await person('member'), await person('viewer')];
    await withAdmin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, admin, member, viewer]),
    );
    const exec = <T>(actor: Actor, command: string, input: unknown) => rt.execute<T>(command, input, { actor, orgId, idempotencyKey: randomUUID() });
    const setApp = (actor: Actor, module: string, enabled: boolean) => exec<{ module: string; enabled: boolean; version: number }>(actor, 'kernel.org.set_app', { module, enabled });
    const choice = () =>
      withAdmin(
        async (c) =>
          (await c.query<{ off: string[]; version: number }>('SELECT apps_off AS off, apps_version AS version FROM ludy_kernel.tenant WHERE org_id = $1', [orgId])).rows[0],
      );
    const apps = (actor: Actor) => rt.query<{ apps: Array<{ id: string; deployment: boolean; entitled: boolean; enabled: boolean; effective: boolean }>; version: number; canChange: boolean }>(
      'kernel.org.apps',
      {},
      { actor, orgId },
    );
    const audit = (command: string) =>
      withAdmin(
        async (c) =>
          (
            await c.query<{ detail: Record<string, unknown> }>(
              `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok' ORDER BY occurred_at DESC, id DESC LIMIT 1`,
              [orgId, command],
            )
          ).rows[0]?.detail,
      );
    return { orgId, owner, admin, member, viewer, exec, setApp, choice, apps, audit };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();
    pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds, { canonicalizeCatalog: false });
    const definitions = {
      commands: [...buildKernelCommands({ shippedModules: SHIPPED }), ...financeCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          // The deployment runs finance and social, not hr.
          apps: { shipped: SHIPPED, deployment: ['kernel', 'finance', 'social'], entitlements: async (orgId) => entitlements.get(orgId) ?? ['full'] },
        }),
        ...financeQueries,
      ],
    };
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(definitions);
    const wurl = new URL(adminUrl);
    wurl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    wurl.password = 'test-worker-pw';
    workerUrl = wurl.toString();
    workerPool = createDbPool({ connectionString: workerUrl, max: 2 }, dbIds, { canonicalizeCatalog: false });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(definitions);
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => {});
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('starts every org with every app on, and shows each member the apps and why one is not available', async () => {
    const o = await org();
    expect(await o.choice()).toEqual({ off: [], version: 1 });
    const seen = await o.apps(asUser(o.member));
    // kernel has no switch; hr is not run by this deployment.
    expect(seen.apps).toEqual([
      { id: 'finance', deployment: true, entitled: true, enabled: true, effective: true },
      { id: 'social', deployment: true, entitled: true, enabled: true, effective: true },
      { id: 'hr', deployment: false, entitled: true, enabled: true, effective: false },
    ]);
    expect(seen).toMatchObject({ version: 1, canChange: false });
    expect(await o.apps(asUser(o.viewer))).toMatchObject({ canChange: false });
    expect(await o.apps(asUser(o.admin))).toMatchObject({ canChange: true });
    expect(await o.apps(asUser(o.owner))).toMatchObject({ canChange: true });
  });

  it('applies the org\'s entitlements to the same answer', async () => {
    const o = await org();
    entitlements.set(o.orgId, ['finance']);
    const seen = await o.apps(asUser(o.owner));
    expect(seen.apps.map((a) => [a.id, a.entitled, a.effective])).toEqual([
      ['finance', true, true],
      ['social', false, false],
      ['hr', false, false],
    ]);
    // Switching an app on does not give the org what it does not hold.
    await o.setApp(asUser(o.owner), 'social', false);
    await o.setApp(asUser(o.owner), 'social', true);
    expect((await o.apps(asUser(o.owner))).apps.find((a) => a.id === 'social')).toMatchObject({ enabled: true, entitled: false, effective: false });
  });

  it('lets an owner or an admin turn an app off and on, audited, one app at a time, and tells the live app', async () => {
    const o = await org();
    await expect(o.setApp(asUser(o.owner), 'social', false)).resolves.toEqual({ module: 'social', enabled: false, version: 2 });
    expect(await o.choice()).toEqual({ off: ['social'], version: 2 });
    expect(await o.audit('kernel.org.set_app')).toMatchObject({ module: 'social', enabled: false, version: 2, changed: true });
    await expect(o.setApp(asUser(o.admin), 'hr', false)).resolves.toEqual({ module: 'hr', enabled: false, version: 3 });
    expect(await o.choice()).toEqual({ off: ['hr', 'social'], version: 3 });
    expect((await o.apps(asUser(o.member))).apps.map((a) => [a.id, a.enabled])).toEqual([
      ['finance', true],
      ['social', false],
      ['hr', false],
    ]);
    await expect(o.setApp(asUser(o.admin), 'social', true)).resolves.toEqual({ module: 'social', enabled: true, version: 4 });
    expect(await o.choice()).toEqual({ off: ['hr'], version: 4 });
    const events = await withAdmin(async (c) =>
      (
        await c.query<{ payload: Record<string, unknown> }>(
          "SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.org.apps_changed' ORDER BY payload->>'version'",
          [o.orgId],
        )
      ).rows.map((r) => r.payload),
    );
    expect(events).toEqual([
      { module: 'social', enabled: false, version: 2 },
      { module: 'hr', enabled: false, version: 3 },
      { module: 'social', enabled: true, version: 4 },
    ]);
  });

  it('changes nothing, and tells nobody, when the app is already in the asked state', async () => {
    const o = await org();
    await expect(o.setApp(asUser(o.owner), 'finance', true)).resolves.toEqual({ module: 'finance', enabled: true, version: 1 });
    await o.setApp(asUser(o.owner), 'finance', false);
    await expect(o.setApp(asUser(o.owner), 'finance', false)).resolves.toEqual({ module: 'finance', enabled: false, version: 2 });
    expect(await o.choice()).toEqual({ off: ['finance'], version: 2 });
    expect(await o.audit('kernel.org.set_app')).toMatchObject({ module: 'finance', enabled: false, version: 2, changed: false });
    const { rows } = await withAdmin((c) => c.query("SELECT 1 FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.org.apps_changed'", [o.orgId]));
    expect(rows).toHaveLength(1);
  });

  it('refuses a member, a viewer, a system actor, kernel, an app the build does not ship and a malformed id', async () => {
    const o = await org();
    await expect(o.setApp(asUser(o.member), 'social', false)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(o.setApp(asUser(o.viewer), 'social', false)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(rt.execute('kernel.org.set_app', { module: 'social', enabled: false }, { actor: { type: 'system', component: 'test' }, orgId: o.orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(o.setApp(asUser(o.owner), 'kernel', false)).rejects.toMatchObject({ code: 'APP_ALWAYS_ON', status: 422 });
    await expect(o.setApp(asUser(o.owner), 'payroll', false)).rejects.toMatchObject({ code: 'UNKNOWN_APP', status: 422 });
    for (const module of ['Social', 'social,hr', '', 'a b', 'x'.repeat(51)]) {
      await expect(o.setApp(asUser(o.owner), module, false)).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    }
    expect(await o.choice()).toEqual({ off: [], version: 1 });
  });

  it('refuses an MCP grant that tries to run it', async () => {
    const o = await org();
    // A real grant (the consent row), so the refusal is the scope rule, not a missing grant.
    const grantId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', ARRAY['ludy.read'], $4, now(), now() + interval '30 days', $3)`,
        [o.orgId, grantId, o.owner, `oauth-${grantId}`, `client-${grantId}`],
      ),
    );
    const mcp = { type: 'user' as const, userId: o.owner, aal: 'aal1' as const, mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Test client', scopes: ['ludy.read'] } };
    await expect(rt.execute('kernel.org.set_app', { module: 'social', enabled: false }, { actor: mcp, orgId: o.orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'mcp_scope' } });
    expect(await o.choice()).toEqual({ off: [], version: 1 });
  });

  it('refuses an AI agent, as a command and as a direct write', async () => {
    const o = await org();
    const { agentId, positionId } = await o.exec<{ agentId: string; positionId: string }>(asMfa(o.owner), 'kernel.agent.template.install', {
      templateKey: 'finance.chief_accountant',
      reportsTo: null,
    });
    await o.exec(asUser(o.owner), 'kernel.task.create', { title: 'Việc thử', assigneePositionId: positionId });
    const started = await worker.execute<{ runId: string | null }>('kernel.agent.run.start', { agentId }, { actor: { type: 'system', component: 'kernel.agent' }, orgId: o.orgId });
    expect(started.runId).toBeTruthy();
    const agent: AgentActor = { type: 'agent', agentId, runId: started.runId as string };
    await expect(worker.execute('kernel.org.set_app', { module: 'social', enabled: false }, { actor: agent, orgId: o.orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    // A direct write in the agent's own context: the database refuses it, whatever the agent's grants. The kernel's own agent
    // write guard (AGENT_FORBIDDEN, on every tenant table) answers first; tenant_apps_guard refuses a non-user context too.
    const direct = createDbClient({ connectionString: workerUrl }, dbIds, { canonicalizeCatalog: false });
    await direct.connect();
    clients.push(direct);
    await direct.query('BEGIN');
    try {
      await direct.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [o.orgId, agentId, agent.runId]);
      await expect(direct.query("UPDATE ludy_kernel.tenant SET apps_off = '{social}', apps_version = 2 WHERE org_id = $1", [o.orgId])).rejects.toMatchObject({ code: '42501', message: 'AGENT_FORBIDDEN' });
    } finally {
      await direct.query('ROLLBACK').catch(() => {});
    }
    expect(await o.choice()).toEqual({ off: [], version: 1 });
  });

  it('is a command no agent, MCP grant, extension token or member Vy can run', () => {
    const def = buildKernelCommands({ shippedModules: SHIPPED }).find((c) => c.name === 'kernel.org.set_app') as CommandDef<unknown, unknown>;
    expect(def).toBeDefined();
    expect(def.access).toEqual(['owner', 'admin']);
    expect(def.risk).toBe('R2');
    expect(def.agent).toBeUndefined();
    expect(def.mcp).toBeUndefined();
    expect(def.extension).toBeUndefined();
    expect(def.memberVy).toBeUndefined();
  });

  it('refuses every other write of the choice or its version, in the database', async () => {
    const o = await org();
    const write = (userId: string, sql: string) => committedInContext(userId, o.orgId, async (c) => void (await c.query(sql, [o.orgId])));
    const SET = "UPDATE ludy_kernel.tenant SET apps_off = '{social}', apps_version = 2 WHERE org_id = $1";
    // A member, a viewer, an owner or admin that skips the version or keeps it, and an owner or admin without the command's audit row.
    await expect(write(o.member, SET)).rejects.toMatchObject({ message: 'APPS_FORBIDDEN' });
    await expect(write(o.viewer, SET)).rejects.toMatchObject({ message: 'APPS_FORBIDDEN' });
    await expect(write(o.owner, "UPDATE ludy_kernel.tenant SET apps_off = '{social}', apps_version = 3 WHERE org_id = $1")).rejects.toMatchObject({ message: 'APPS_FORBIDDEN' });
    await expect(write(o.owner, "UPDATE ludy_kernel.tenant SET apps_off = '{social}' WHERE org_id = $1")).rejects.toMatchObject({ message: 'APPS_FORBIDDEN' });
    await expect(write(o.admin, 'UPDATE ludy_kernel.tenant SET apps_version = 9 WHERE org_id = $1')).rejects.toMatchObject({ message: 'APPS_FORBIDDEN' });
    await expect(write(o.owner, SET)).rejects.toMatchObject({ message: 'APPS_UNAUDITED' });
    await expect(write(o.admin, SET)).rejects.toMatchObject({ message: 'APPS_UNAUDITED' });
    expect(await o.choice()).toEqual({ off: [], version: 1 });

    // The audit row names one app and one version, and the write must be exactly that change. Each of these writes comes with
    // a matching 'ok' audit row of the command in the same transaction, so only the set and version checks can refuse it.
    await o.setApp(asUser(o.owner), 'social', false);
    const withAuditRow = (userId: string, row: { module: string; enabled: boolean; version: number }, sql: string) =>
      committedInContext(userId, o.orgId, async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, 'user', $2, 'kernel.org.set_app', $3, 'ok', 'test', $4::jsonb)`,
          [o.orgId, userId, randomUUID(), JSON.stringify({ ...row, changed: true })],
        );
        await c.query(sql, [o.orgId]);
      });
    // A second app switched in the same write.
    await expect(
      withAuditRow(o.owner, { module: 'hr', enabled: false, version: 3 }, "UPDATE ludy_kernel.tenant SET apps_off = '{finance,hr,social}', apps_version = 3 WHERE org_id = $1"),
    ).rejects.toMatchObject({ message: 'APPS_UNAUDITED' });
    // Enabling an app that was not off (the list does not change, the version does).
    await expect(withAuditRow(o.owner, { module: 'finance', enabled: true, version: 3 }, 'UPDATE ludy_kernel.tenant SET apps_version = 3 WHERE org_id = $1')).rejects.toMatchObject({
      message: 'APPS_UNAUDITED',
    });
    // Turning off an app that is already off, and a version bump with no change of the list.
    await expect(withAuditRow(o.owner, { module: 'social', enabled: false, version: 3 }, 'UPDATE ludy_kernel.tenant SET apps_version = 3 WHERE org_id = $1')).rejects.toMatchObject({
      message: 'APPS_UNAUDITED',
    });
    // The audit row says the opposite of the write.
    await expect(
      withAuditRow(o.owner, { module: 'hr', enabled: true, version: 3 }, "UPDATE ludy_kernel.tenant SET apps_off = '{hr,social}', apps_version = 3 WHERE org_id = $1"),
    ).rejects.toMatchObject({ message: 'APPS_UNAUDITED' });
    // A row for another version.
    await expect(
      withAuditRow(o.owner, { module: 'hr', enabled: false, version: 7 }, "UPDATE ludy_kernel.tenant SET apps_off = '{hr,social}', apps_version = 3 WHERE org_id = $1"),
    ).rejects.toMatchObject({ message: 'APPS_UNAUDITED' });
    // A row by a member is not the command's (members cannot run it).
    await expect(
      withAuditRow(o.member, { module: 'hr', enabled: false, version: 3 }, "UPDATE ludy_kernel.tenant SET apps_off = '{hr,social}', apps_version = 3 WHERE org_id = $1"),
    ).rejects.toMatchObject({ message: 'APPS_FORBIDDEN' });
    expect(await o.choice()).toEqual({ off: ['social'], version: 2 });
    // The same write with the exact row commits: the control that shows the cases above fail for their own reason.
    await withAuditRow(o.owner, { module: 'hr', enabled: false, version: 3 }, "UPDATE ludy_kernel.tenant SET apps_off = '{hr,social}', apps_version = 3 WHERE org_id = $1");
    expect(await o.choice()).toEqual({ off: ['hr', 'social'], version: 3 });
  });

  it('touches no other org: a member of one org changes nothing of another', async () => {
    const a = await org();
    const b = await org();
    await a.setApp(asUser(a.owner), 'social', false);
    expect(await b.choice()).toEqual({ off: [], version: 1 });
    // The other org's row is not visible to a's owner: the update finds no row.
    const { rowCount } = await (async () => {
      let count = 0;
      await committedInContext(a.owner, a.orgId, async (c) => {
        count = (await c.query("UPDATE ludy_kernel.tenant SET apps_off = '{finance}', apps_version = 2 WHERE org_id = $1", [b.orgId])).rowCount ?? 0;
      });
      return { rowCount: count };
    })();
    expect(rowCount).toBe(0);
    expect(await b.choice()).toEqual({ off: [], version: 1 });
    expect(await b.apps(asUser(b.owner))).toMatchObject({ version: 1 });
    expect((await b.apps(asUser(b.owner))).apps.every((app) => app.enabled)).toBe(true);
  });

  it('holds the shape of the choice for staff as well: no kernel, no duplicate, no NULL, no malformed id', async () => {
    const o = await org();
    const staff = (sql: string) => withAdmin((c) => c.query(sql, [o.orgId]));
    for (const bad of ["'{kernel}'", "'{social,social}'", "'{Social}'", "'{a b}'", "ARRAY[NULL]::text[]", "'{1x}'", "ARRAY[repeat('x', 51)]"]) {
      await expect(staff(`UPDATE ludy_kernel.tenant SET apps_off = ${bad}, apps_version = 2 WHERE org_id = $1`)).rejects.toMatchObject({ message: 'APPS_OFF_INVALID' });
    }
    await expect(staff('UPDATE ludy_kernel.tenant SET apps_off = NULL WHERE org_id = $1')).rejects.toMatchObject({ code: '23514', message: 'APPS_OFF_INVALID' });
    // A support fix of the authorization is allowed (a superuser), with a version that grows.
    await staff("UPDATE ludy_kernel.tenant SET apps_off = '{social}', apps_version = 2 WHERE org_id = $1");
    expect(await o.choice()).toEqual({ off: ['social'], version: 2 });
    await expect(staff('UPDATE ludy_kernel.tenant SET apps_version = 0 WHERE org_id = $1')).rejects.toMatchObject({ code: '23514', constraint: 'tenant_apps_version_check' });
  });

  it('answers org_app_on to the API and the worker only, and lets nobody call the guards', async () => {
    const o = await org();
    await o.setApp(asUser(o.owner), 'social', false);
    const answer = (role: string, module: string, org = o.orgId) =>
      withAdmin(async (c) => {
        await c.query(`SET ROLE ${role}`);
        try {
          return (await c.query<{ on: boolean }>('SELECT ludy_kernel.org_app_on($1::uuid, $2::text) AS on', [org, module])).rows[0]?.on;
        } finally {
          await c.query('RESET ROLE');
        }
      });
    for (const role of ['ludy_app', 'ludy_worker']) {
      expect(await answer(role, 'social')).toBe(false);
      expect(await answer(role, 'finance')).toBe(true);
      // kernel is always on; an org with no tenant row (purged) has nothing on.
      expect(await answer(role, 'kernel')).toBe(true);
      expect(await answer(role, 'finance', randomUUID())).toBe(false);
      expect(await answer(role, 'kernel', randomUUID())).toBe(true);
    }
    const { callers, writes } = await withAdmin(async (c) => ({
      callers: (
        await c.query<{ fn: string; role: string }>(
          `SELECT f AS fn, r AS role FROM unnest(ARRAY['ludy_kernel.tenant_apps_guard()', 'ludy_kernel.tenant_apps_requires_audit()', 'ludy_kernel.org_app_on(uuid,text)']) f, unnest($1::text[]) r
           WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE') ORDER BY 1, 2`,
          [ROLES],
        )
      ).rows,
      writes: (await c.query<{ public_exec: boolean }>("SELECT has_function_privilege('public', 'ludy_kernel.org_app_on(uuid,text)'::regprocedure, 'EXECUTE') AS public_exec")).rows[0],
    }));
    expect(callers).toEqual([
      { fn: 'ludy_kernel.org_app_on(uuid,text)', role: 'ludy_app' },
      { fn: 'ludy_kernel.org_app_on(uuid,text)', role: 'ludy_worker' },
    ]);
    expect(writes).toEqual({ public_exec: false });
  });
});
