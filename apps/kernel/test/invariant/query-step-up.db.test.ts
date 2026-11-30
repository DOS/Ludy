// SPDX-License-Identifier: AGPL-3.0-only
// QueryDef.stepUp (#2745) on a real PostgreSQL 17: a query declared `stepUp: true` requires a user actor with aal2 and
// a second factor used in the last 5 minutes (policy P11) checked after membership and role checks and BEFORE any
// `before_read` audit row is committed, notes one security refusal event on refusal, blocks non-user actors on
// non-sensitive step-up queries too, and protects the bulk sealed-value queries (`hr.payroll.declaration.get`,
// `hr.payroll.bank_file.get`, `finance.supplier_payment.bank_file.get`).
// Keep this directory self-contained: import package code under test, never helpers from outside test/invariant/.
// Set CROVE_TEST_ADMIN_URL or LUDY_TEST_ADMIN_URL to a superuser URL; the run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  defineCommand,
  defineQuery,
  parseVaultKey,
  type AgentActor,
  type CommandDef,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 't2745-worker' };
const WINDOW_MS = 3600 * 1000;

describe('QueryDef.stepUp registration rules (#2745)', () => {
  const base = (over: Partial<QueryDef<unknown, unknown>> = {}): QueryDef<unknown, unknown> =>
    defineQuery({
      name: 't2745.reg_probe',
      input: z.object({}),
      access: ['owner'],
      handler: async () => ({ ok: true }),
      ...over,
    });

  it('rejects non-boolean stepUp and incompatible query declarations at register()', () => {
    const fresh = () => new Runtime({} as never, { manifests: TEST_MANIFESTS });
    expect(() => fresh().register({ queries: [base({ stepUp: 'required' as never })] })).toThrow(/boolean/);
    expect(() => fresh().register({ queries: [base({ access: 'system', stepUp: true })] })).toThrow(/role list/);
    expect(() => fresh().register({ queries: [base({ stepUp: true, memberVy: { reads: [] } })] })).toThrow(/step-up/);
    expect(() => fresh().register({ queries: [base({ stepUp: true, memberBriefing: {} })] })).toThrow(/step-up/);
    expect(() => fresh().register({ queries: [base({ stepUp: true, mcp: { scope: 'ludy.read' } })] })).toThrow(/MCP grant/);
    expect(() => fresh().register({ queries: [base({ stepUp: true, extension: { scope: 'meetings' } })] })).toThrow(/extension token/);

    expect(() => fresh().register({ queries: [base({ stepUp: true, sensitive: true })] })).not.toThrow();
    expect(() => fresh().register({ queries: [base({ stepUp: true, stream: true })] })).not.toThrow();
    expect(() => fresh().register({ queries: [base({ stepUp: false })] })).not.toThrow();
  });

  it('pins stepUp: true and sensitive: true on the sensitive bulk sealed-value queries', () => {
    const allQueries = [...hrQueries, ...financeQueries];
    for (const name of ['hr.payroll.declaration.get', 'hr.payroll.bank_file.get', 'finance.supplier_payment.bank_file.get']) {
      const def = allQueries.find((q) => q.name === name);
      expect(def, name).toBeDefined();
      expect(def?.sensitive, name).toBe(true);
      expect(def?.stepUp, name).toBe(true);
    }
  });
});

suite('QueryDef.stepUp on PostgreSQL (#2745)', () => {
  const dbName = `ludy_test_qstepup_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let relaxedRt: Runtime;
  let workerRt: Runtime;

  const ran = new Map<string, number>();
  const key = (orgId: string, name: string) => `${orgId}:${name}`;
  const ranCount = (orgId: string, name: string) => ran.get(key(orgId, name)) ?? 0;
  const bumpRan = (orgId: string, name: string) => {
    ran.set(key(orgId, name), ranCount(orgId, name) + 1);
  };

  async function withAdmin<T>(fn: (admin: pg.Client) => Promise<T>): Promise<T> {
    const admin = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await admin.connect();
    try {
      return await fn(admin);
    } finally {
      await admin.end();
    }
  }

  const auditRows = (orgId: string, command: string) =>
    withAdmin(async (c) =>
      (
        await c.query<{ outcome: string; detail: Record<string, unknown> }>(
          'SELECT outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 ORDER BY id',
          [orgId, command],
        )
      ).rows,
    );

  const securityEvents = (caller: string, command?: string) =>
    withAdmin(async (c) =>
      (
        await c.query<{ command: string; code: string; target_org: string | null; refusals: number }>(
          command
            ? 'SELECT command, code, target_org, refusals::int FROM ludy_kernel.security_event WHERE caller = $1 AND command = $2 ORDER BY id'
            : 'SELECT command, code, target_org, refusals::int FROM ludy_kernel.security_event WHERE caller = $1 ORDER BY id',
          command ? [caller, command] : [caller],
        )
      ).rows,
    );

  const PROBE_QUERIES: QueryDef<unknown, unknown>[] = [
    defineQuery({
      name: 't2745.sensitive_step_up',
      input: z.object({ orgId: z.uuid() }),
      access: ['owner', 'admin'],
      sensitive: true,
      stepUp: true,
      handler: async (_ctx, input) => {
        bumpRan((input as { orgId: string }).orgId, 't2745.sensitive_step_up');
        return { opened: true };
      },
    }) as QueryDef<unknown, unknown>,
    defineQuery({
      name: 't2745.plain_step_up',
      input: z.object({ orgId: z.uuid() }),
      access: ['owner', 'admin'],
      agent: { roles: 'any' },
      stepUp: true,
      handler: async (_ctx, input) => {
        bumpRan((input as { orgId: string }).orgId, 't2745.plain_step_up');
        return { ok: true };
      },
    }) as QueryDef<unknown, unknown>,
    defineQuery({
      name: 't2745.sensitive_step_up_off',
      input: z.object({ orgId: z.uuid() }),
      access: ['owner'],
      sensitive: true,
      stepUp: false,
      handler: async (_ctx, input) => {
        bumpRan((input as { orgId: string }).orgId, 't2745.sensitive_step_up_off');
        return { ok: true };
      },
    }) as QueryDef<unknown, unknown>,
    defineQuery({
      name: 't2745.stream_step_up',
      input: z.object({ orgId: z.uuid() }),
      access: ['owner'],
      sensitive: true,
      stepUp: true,
      stream: true,
      handler: async (_ctx, input, sink) => {
        bumpRan((input as { orgId: string }).orgId, 't2745.stream_step_up');
        await sink?.({ batch: 1 });
        return { streamed: true };
      },
    }) as QueryDef<unknown, unknown>,
    defineQuery({
      name: 't2745.via_ctx_query',
      input: z.object({ orgId: z.uuid() }),
      access: ['owner'],
      handler: async (ctx, input) => ctx.query('t2745.plain_step_up', input),
    }) as QueryDef<unknown, unknown>,
  ];

  const PROBE_COMMAND = defineCommand({
    name: 't2745.cmd_via_ctx_query',
    input: z.object({ orgId: z.uuid() }),
    risk: 'R1',
    sideEffect: 'none',
    access: ['owner'],
    writes: [],
    handler: async (ctx, input) => ctx.query('t2745.plain_step_up', input),
  }) as CommandDef<unknown, unknown>;

  const person = (name: string) =>
    upsertIdentity(createDb(pool), { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@stepup.test`, name: null });
  const aal1User = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const mfaUser = (userId: string, ageSeconds = 10) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: '7e1c2b4a-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
    mfaAt: Math.floor(Date.now() / 1000) - ageSeconds,
  });

  async function org() {
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const outsider = await person('outsider');
    const { orgId } = await createOrg(rt, aal1User(owner), `StepUp ${randomUUID().slice(0, 6)}`);
    await withAdmin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [
        orgId,
        admin,
        member,
      ]),
    );
    return { orgId, owner, admin, member, outsider };
  }

  async function liveAgent(orgId: string, ownerId: string): Promise<AgentActor> {
    const { agentId, positionId } = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: mfaUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute('kernel.task.create', { title: 'Step-up probe', assigneePositionId: positionId }, { actor: aal1User(ownerId), orgId, idempotencyKey: randomUUID() });
    const started = await workerRt.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId },
      { actor: { type: 'system', component: 'kernel.agent' }, orgId, idempotencyKey: randomUUID() },
    );
    if (!started.runId) throw new Error('no run');
    return { type: 'agent', agentId, runId: started.runId };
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

    const subjectVault = new SubjectVault(new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO));
    const commands = [...kernelCommands, ...hrCommands, ...financeCommands, PROBE_COMMAND];
    const queries = [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries, ...PROBE_QUERIES];
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS, readAuditKey: randomBytes(32), subjectVault }).register({ commands, queries });
    relaxedRt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS, readAuditKey: randomBytes(32), subjectVault, stepUp: 'off' }).register({ commands, queries });

    url.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    url.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: url.toString(), max: 2 }, dbIds, { canonicalizeCatalog: false });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, readAuditKey: randomBytes(32), subjectVault }).register({ commands, queries });
  }, 120_000);

  // Windows are fixed hours: keep counts within one window when asserting exact event counts.
  beforeEach(async () => {
    const left = WINDOW_MS - (Date.now() % WINDOW_MS);
    if (left < 10_000) await new Promise((resolve) => setTimeout(resolve, left + 500));
  }, 15_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses stale, missing, or out-of-window MFA with STEP_UP_REQUIRED before writing before_read, and records one security event', async () => {
    const o = await org();
    const actors = [
      aal1User(o.owner),
      { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: null },
      mfaUser(o.owner, 301),
      mfaUser(o.owner, -60),
    ];

    for (const actor of actors) {
      await expect(rt.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor, orgId: o.orgId })).rejects.toMatchObject({
        code: 'STEP_UP_REQUIRED',
        status: 403,
      });
    }

    expect(ranCount(o.orgId, 't2745.sensitive_step_up')).toBe(0);
    expect(await auditRows(o.orgId, 't2745.sensitive_step_up')).toEqual([]);
    expect(await securityEvents(`user:${o.owner}`, 't2745.sensitive_step_up')).toEqual([
      { command: 't2745.sensitive_step_up', code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: actors.length },
    ]);

    // A fresh admin call (first refusal of a distinct caller gets 1 event; fresh call succeeds with 0 events).
    await expect(rt.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor: mfaUser(o.admin, 3600), orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    expect(await auditRows(o.orgId, 't2745.sensitive_step_up')).toEqual([]);
    expect(await securityEvents(`user:${o.admin}`, 't2745.sensitive_step_up')).toEqual([
      { command: 't2745.sensitive_step_up', code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
    ]);
  });

  it('allows fresh MFA, writes one before_read audit row as today, and leaves stepUp: false unaffected', async () => {
    const o = await org();
    expect(await rt.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor: mfaUser(o.owner, 10), orgId: o.orgId })).toEqual({ opened: true });
    expect(ranCount(o.orgId, 't2745.sensitive_step_up')).toBe(1);
    expect(await securityEvents(`user:${o.owner}`, 't2745.sensitive_step_up')).toEqual([]);
    const rows = await auditRows(o.orgId, 't2745.sensitive_step_up');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', detail: { read: 'sensitive', stage: 'before_read' } });

    expect(await rt.query('t2745.sensitive_step_up_off', { orgId: o.orgId }, { actor: aal1User(o.owner), orgId: o.orgId })).toEqual({ ok: true });
    expect(await auditRows(o.orgId, 't2745.sensitive_step_up_off')).toHaveLength(1);
  });

  it('keeps QueryDef.stepUp enforced even when RuntimeOptions.stepUp is off', async () => {
    const o = await org();
    await expect(relaxedRt.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor: aal1User(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    expect(ranCount(o.orgId, 't2745.sensitive_step_up')).toBe(0);
    expect(await auditRows(o.orgId, 't2745.sensitive_step_up')).toEqual([]);
    expect(await securityEvents(`user:${o.owner}`, 't2745.sensitive_step_up')).toEqual([
      { command: 't2745.sensitive_step_up', code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
    ]);
  });

  it('checks membership and role before QueryDef.stepUp, and blocks non-user actors on both sensitive and plain step-up queries', async () => {
    const o = await org();
    const agent = await liveAgent(o.orgId, o.owner);

    // Wrong role and outsider without fresh MFA get FORBIDDEN and NOT_A_MEMBER, not STEP_UP_REQUIRED.
    await expect(rt.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor: aal1User(o.member), orgId: o.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(rt.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor: aal1User(o.outsider), orgId: o.orgId })).rejects.toMatchObject({
      code: 'NOT_A_MEMBER',
      status: 403,
    });
    expect(await securityEvents(`user:${o.member}`, 't2745.sensitive_step_up')).toEqual([
      { command: 't2745.sensitive_step_up', code: 'FORBIDDEN', target_org: o.orgId, refusals: 1 },
    ]);
    expect(await securityEvents(`user:${o.outsider}`, 't2745.sensitive_step_up')).toEqual([
      { command: 't2745.sensitive_step_up', code: 'NOT_A_MEMBER', target_org: o.orgId, refusals: 1 },
    ]);

    // Sensitive step-up refuses agents and system with FORBIDDEN (sensitive_user_only) and zero audit rows.
    await expect(workerRt.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor: agent, orgId: o.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      details: { rule: 'sensitive_user_only' },
    });
    await expect(workerRt.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor: SYSTEM, orgId: o.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      details: { rule: 'sensitive_user_only' },
    });
    expect(ranCount(o.orgId, 't2745.sensitive_step_up')).toBe(0);
    expect(await auditRows(o.orgId, 't2745.sensitive_step_up')).toEqual([]);
    expect(await securityEvents(`agent:${agent.agentId}`, 't2745.sensitive_step_up')).toEqual([
      { command: 't2745.sensitive_step_up', code: 'FORBIDDEN', target_org: o.orgId, refusals: 1 },
    ]);

    // Non-sensitive step-up refuses non-user actors (agent even with agent.roles, and system) and stale users with STEP_UP_REQUIRED.
    await expect(workerRt.query('t2745.plain_step_up', { orgId: o.orgId }, { actor: agent, orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    await expect(workerRt.query('t2745.plain_step_up', { orgId: o.orgId }, { actor: SYSTEM, orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    await expect(rt.query('t2745.plain_step_up', { orgId: o.orgId }, { actor: aal1User(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    expect(ranCount(o.orgId, 't2745.plain_step_up')).toBe(0);
    expect(await securityEvents(`agent:${agent.agentId}`, 't2745.plain_step_up')).toEqual([
      { command: 't2745.plain_step_up', code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
    ]);
    expect(await securityEvents(`user:${o.owner}`, 't2745.plain_step_up')).toEqual([
      { command: 't2745.plain_step_up', code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
    ]);
    expect(await rt.query('t2745.plain_step_up', { orgId: o.orgId }, { actor: mfaUser(o.owner), orgId: o.orgId })).toEqual({ ok: true });
    expect(ranCount(o.orgId, 't2745.plain_step_up')).toBe(1);
  });

  it('enforces QueryDef.stepUp on Runtime.stream() and ctx.query() without writing before_read on refusal', async () => {
    const o = await org();
    const batches: unknown[] = [];
    await expect(
      rt.stream(
        't2745.stream_step_up',
        { orgId: o.orgId },
        { actor: aal1User(o.owner), orgId: o.orgId },
        async (b) => {
          batches.push(b);
        },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    expect(batches).toEqual([]);
    expect(ranCount(o.orgId, 't2745.stream_step_up')).toBe(0);
    expect(await auditRows(o.orgId, 't2745.stream_step_up')).toEqual([]);
    expect(await securityEvents(`user:${o.owner}`, 't2745.stream_step_up')).toEqual([
      { command: 't2745.stream_step_up', code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
    ]);

    await rt.stream(
      't2745.stream_step_up',
      { orgId: o.orgId },
      { actor: mfaUser(o.owner), orgId: o.orgId },
      async (b) => {
        batches.push(b);
      },
    );
    expect(batches).toEqual([{ batch: 1 }]);
    expect(await auditRows(o.orgId, 't2745.stream_step_up')).toHaveLength(1);

    await expect(rt.query('t2745.via_ctx_query', { orgId: o.orgId }, { actor: aal1User(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    expect(await securityEvents(`user:${o.owner}`, 't2745.via_ctx_query')).toEqual([
      { command: 't2745.via_ctx_query', code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
    ]);
    await expect(rt.execute('t2745.cmd_via_ctx_query', { orgId: o.orgId }, { actor: aal1User(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    expect(ranCount(o.orgId, 't2745.plain_step_up')).toBe(0);
    expect(await rt.query('t2745.via_ctx_query', { orgId: o.orgId }, { actor: mfaUser(o.owner), orgId: o.orgId })).toEqual({
      status: 'ok',
      value: { ok: true },
    });
    expect(await rt.execute('t2745.cmd_via_ctx_query', { orgId: o.orgId }, { actor: mfaUser(o.owner), orgId: o.orgId })).toEqual({
      status: 'ok',
      value: { ok: true },
    });
    expect(ranCount(o.orgId, 't2745.plain_step_up')).toBe(2);
  });

  it('notes STEP_UP_REQUIRED after closing the audit transaction so a single-connection pool never stalls', async () => {
    const o = await org();
    const single = createDbPool({ connectionString: appUrl, max: 1 }, dbIds, { canonicalizeCatalog: false });
    try {
      const alone = new Runtime(createDb(single), { manifests: TEST_MANIFESTS, readAuditKey: randomBytes(32) }).register({
        commands: kernelCommands,
        queries: [...kernelQueries({ inboundDomain: null }), ...PROBE_QUERIES],
      });
      const outcome = await Promise.race([
        alone.query('t2745.sensitive_step_up', { orgId: o.orgId }, { actor: aal1User(o.owner), orgId: o.orgId }).then(
          () => 'answered',
          (error: unknown) => (error as { code?: string }).code ?? 'error',
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve('stalled'), 8000)),
      ]);
      expect(outcome).toBe('STEP_UP_REQUIRED');
    } finally {
      await single.end();
    }
    expect(await auditRows(o.orgId, 't2745.sensitive_step_up')).toEqual([]);
    expect(await securityEvents(`user:${o.owner}`, 't2745.sensitive_step_up')).toEqual([
      { command: 't2745.sensitive_step_up', code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
    ]);
  });

  it('protects hr.payroll.declaration.get, hr.payroll.bank_file.get, and finance.supplier_payment.bank_file.get before before_read', async () => {
    const o = await org();
    const stale = mfaUser(o.owner, 600);
    const missingRunId = randomUUID();
    const missingPaymentId = randomUUID();

    await expect(rt.query('hr.payroll.declaration.get', { kind: 'kk', period: '2026-Q3' }, { actor: stale, orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    await expect(rt.query('hr.payroll.bank_file.get', { runId: missingRunId, bankName: 'VCB' }, { actor: stale, orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    await expect(rt.query('finance.supplier_payment.bank_file.get', { paymentIds: [missingPaymentId] }, { actor: stale, orgId: o.orgId })).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });

    for (const cmd of ['hr.payroll.declaration.get', 'hr.payroll.bank_file.get', 'finance.supplier_payment.bank_file.get']) {
      expect(await auditRows(o.orgId, cmd), cmd).toEqual([]);
      expect(await securityEvents(`user:${o.owner}`, cmd), cmd).toEqual([
        { command: cmd, code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
      ]);
    }

    // Fresh MFA passes the runtime gate and commits the before_read audit row before each handler runs.
    const doc = await rt.query('hr.payroll.declaration.get', { kind: 'kk', period: '2026-Q3' }, { actor: mfaUser(o.owner), orgId: o.orgId });
    expect(doc).toBeDefined();
    expect(await auditRows(o.orgId, 'hr.payroll.declaration.get')).toMatchObject([
      { outcome: 'ok', detail: { read: 'sensitive', stage: 'before_read', kind: 'kk' } },
    ]);

    await expect(rt.query('hr.payroll.bank_file.get', { runId: missingRunId, bankName: 'VCB' }, { actor: mfaUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_FOUND',
      status: 404,
    });
    expect(await auditRows(o.orgId, 'hr.payroll.bank_file.get')).toMatchObject([
      { outcome: 'ok', detail: { read: 'sensitive', stage: 'before_read', kind: 'bank_file' } },
    ]);

    await expect(
      rt.query('finance.supplier_payment.bank_file.get', { paymentIds: [missingPaymentId] }, { actor: mfaUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({
      code: 'SUPPLIER_PAYMENT_NOT_FOUND',
      status: 404,
    });
    expect(await auditRows(o.orgId, 'finance.supplier_payment.bank_file.get')).toMatchObject([
      { outcome: 'ok', detail: { read: 'sensitive', stage: 'before_read', kind: 'supplier_payment_bank_file' } },
    ]);

    for (const cmd of ['hr.payroll.declaration.get', 'hr.payroll.bank_file.get', 'finance.supplier_payment.bank_file.get']) {
      expect(await securityEvents(`user:${o.owner}`, cmd), cmd).toEqual([
        { command: cmd, code: 'STEP_UP_REQUIRED', target_org: o.orgId, refusals: 1 },
      ]);
    }
  });
});
