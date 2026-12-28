// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#13531, Refs #13366; docs/plan/vy-routines.md Section 5 & Section 8 Slice 2):
// Vy Routines Slice 2 security, readiness, deprovisioning sync, chief-accountant read-only visibility,
// 1-click batch approval/rejection, and unified proposal settlement invariants on real PostgreSQL 17:
//   1. Definer privilege and search_path audit across all 5 Slice 2 SQL definers
//      (coworker_provision_bind_wake strictly ludy_worker-only; readiness and settle definers ludy_app/ludy_worker;
//      RLS helpers ludy_tenant) and kernel.coworker.readiness.list across all 6 states
//      (active_ready, provisioning, unhired, billing_disabled, kill_switched, app_disabled) + wakeBound.
//   2. Deprovisioning and entitlement revocation sync: disabling or revoking an add-on coworker via
//      kernel.coworker.entitlement.{set,reconcile} immediately halts pause_routine routines naming that coworker
//      (halted_permission / coworker_disabled + child runs halted/COWORKER_DISABLED) while leaving
//      deterministic_fallback routines active.
//   3. kernel.vy.routine.run.proposals grouping (batchEligibleItems, singleReviewItems, decidedItems, requiresStepUp),
//      cross-org / le_scope / private_read isolation, and org-wide finance.proposal.approve (chief_accountant)
//      read-only visibility (can view org-scoped non-private runs containing ledger proposals; cannot view
//      private_read or branch-scoped runs; cannot UPDATE/DELETE vy_routine, vy_routine_run, or vy_routine_run_proposal).
//   4. kernel.proposal.approve_run_batch: non-user refused (FORBIDDEN), R3 step-up MFA required once upfront
//      (STEP_UP_REQUIRED aborts whole batch), cross-run proposal ID injection refused (PROPOSAL_NOT_IN_RUN),
//      SINGLE_APPROVAL_COMMANDS and anomaly-flagged proposals refused (BULK_NOT_ALLOWED) while valid siblings approve
//      under savepoint isolation, P10 four-eyes partial refusal (FOUR_EYES_REQUIRED), P12 chief_accountant approves
//      ledger items while non-ledger ENGAGE returns NOT_ELIGIBLE, and per-item audit rows carry parent_command_id.
//   5. kernel.proposal.reject_run_batch: non-user refused, cross-run refused, FOR UPDATE explicit revision check
//      refuses concurrently edited items (STALE_REVISION) while valid siblings reject cleanly with parent_command_id.
//   6. Unified settlement hook across all 3 paths (batch approve/reject, individual approve/reject by chief_accountant,
//      and system kernel.proposal.expire): appends human_decision/completed vy_activity_step on routine_run,
//      transitions waiting_approval -> completed once zero pending proposals remain, does not clobber newer run status
//      on vy_routine.last_run_status, and refuses direct spoofed actor calls to vy_routine_run_settle_proposal.
// Part of the invariant suite: keep self-contained (import only workspace packages under test and ./fixtures/*).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createExtractApp } from '@ludy/extract';
import { createExtractClient } from '@ludy/extract-contract';
import {
  buildKernelCommands,
  createOrg,
  kernelQueries,
  MCP_WAKE_PROVIDER,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  CoworkerReadinessListResult,
  VyRoutineRunProposalsResult,
  VyRoutineView,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  fileKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { extractAndPropose, financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './fixtures/context-token.ts';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('./fixtures/einvoice-basic.xml', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'vy.routines.slice2.invariant' };
const SESSION = '1f6c3a52-8d3b-4c1e-9a77-5b2f0e9d1c22';
const suite = ADMIN ? describe : describe.skip;

const extractApp = createExtractApp({ concurrency: 2 });
const extract = createExtractClient({
  url: 'http://ludy-extract.test',
  fetch: async (input, init) => extractApp.fetch(new Request(input, init)),
});

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('Vy Routines Slice 2 readiness, deprovisioning sync, and 1-click batch approval invariants (#13531)', () => {
  const dbName = `ludy_test_vy_routines_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appDb!: Db;
  let workerDb!: Db;
  let appRt!: Runtime;
  let workerRt!: Runtime;
  const store = new MemoryStore();
  let invoiceNo = 7000;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let chiefA = '';
  let plainMemberA = '';
  let ownerB = '';
  let branchEntityA = '';

  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string, ageSeconds = 0): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: SESSION,
    mfaAt: Math.floor(Date.now() / 1000) - ageSeconds,
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function attemptMemberSql(
    orgId: string,
    userId: string,
    text: string,
    params: unknown[],
  ): Promise<{ ok: true; rowCount: number } | { ok: false; code: string; message: string }> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      await c.query('SAVEPOINT sp');
      try {
        const res = await c.query(text, params);
        await c.query('COMMIT');
        return { ok: true, rowCount: res.rowCount ?? 0 };
      } catch (err: unknown) {
        await c.query('ROLLBACK TO SAVEPOINT sp');
        await c.query('ROLLBACK');
        const pgErr = err as { code?: string; message?: string };
        return { ok: false, code: pgErr.code ?? '', message: pgErr.message ?? '' };
      }
    } finally {
      await c.end();
    }
  }

  async function insertCompanyGrant(orgId: string, userId: string): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Slice2 Test MCP', 'client.example.test', ARRAY['ludy.read']::text[], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, id, userId, `client-${id}`, `oauth-${id}`],
      ),
    );
    return id;
  }

  async function proposePurchaseIn(orgId: string, uploader: string): Promise<string> {
    invoiceNo += 1;
    const bytes = new TextEncoder().encode(
      FIXTURE.toString('utf8').replace('<SHDon>1234</SHDon>', `<SHDon>${invoiceNo}</SHDon>`),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await appRt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `hd-${invoiceNo}.xml`,
        contentType: 'application/xml',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'upload',
      },
      { actor: asUser(uploader), orgId, idempotencyKey: randomUUID() },
    );
    const { proposalId } = await extractAndPropose(
      { runtime: workerRt, store, extractor: null, extract, today: () => '2026-10-16' },
      orgId,
      fileId,
    );
    if (!proposalId) throw new Error('expected purchase proposal');
    return proposalId;
  }

  async function insertPendingProposal(
    orgId: string,
    opts: {
      kind: string;
      command: string;
      title: string;
      eligibleApprovers: string[];
      payload?: Record<string, unknown>;
      createdAtOffset?: string;
      requestedByGrant?: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    const grantId = opts.requestedByGrant ?? null;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, id, kind, command, status, title, payload, eligible_approvers, authors, tainted, created_at,
           requested_by_grant, mcp_client_name, mcp_client_host
         )
         VALUES (
           $1, $2, $3, $4, 'pending', $5, $6::jsonb, $7::uuid[], '[]'::jsonb, true, now() + ($8::text)::interval,
           $9, $10, $11
         )`,
        [
          orgId,
          id,
          opts.kind,
          opts.command,
          opts.title,
          JSON.stringify(opts.payload ?? {}),
          opts.eligibleApprovers,
          opts.createdAtOffset ?? '0 seconds',
          grantId,
          grantId ? 'Slice2 Test MCP' : null,
          grantId ? 'client.example.test' : null,
        ],
      ),
    );
    return id;
  }

  async function createRoutineWithWaitingRun(
    orgId: string,
    ownerUserId: string,
    opts?: {
      name?: string;
      legalEntityId?: string | null;
      privateRead?: boolean;
      coworkerPlan?: Array<{
        stepKey: string;
        coworkerKey: 'gm' | 'finance' | 'sales' | 'marketing';
        domainRead: 'today_summary' | 'finance_overview' | 'crm_sales_week' | 'social_summary' | 'ads_summary' | 'projects_today';
      }>;
      unhiredPolicy?: 'deterministic_fallback' | 'skip_step' | 'pause_routine';
    },
  ): Promise<{ routineId: string; runId: string }> {
    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: opts?.name ?? `Slice2 Routine ${randomUUID().slice(0, 6)}`,
        instruction: 'Routine instruction for batch approval tests',
        scheduleKind: 'manual',
        legalEntityId: opts?.legalEntityId ?? null,
        coworkerPlan: opts?.coworkerPlan ?? [{ stepKey: 'ly_step', coworkerKey: 'finance', domainRead: 'finance_overview' }],
        unhiredPolicy: opts?.unhiredPolicy ?? 'deterministic_fallback',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );

    const runId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (
           org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for,
           execution_mode, execution_owner, source_scope, private_read, status, started_at
         )
         VALUES ($1, $2, $3, $4, 'manual_run', now(), 'open_core_deterministic', 'worker', $5, $6, 'waiting_approval', now())`,
        [
          orgId,
          runId,
          routine.id,
          ownerUserId,
          opts?.privateRead ? 'member_private' : 'org',
          opts?.privateRead ?? false,
        ],
      );
      await c.query(
        `UPDATE ludy_kernel.vy_routine SET last_run_at = now(), last_run_status = 'waiting_approval' WHERE org_id = $1 AND id = $2`,
        [orgId, routine.id],
      );
    });

    return { routineId: routine.id, runId };
  }

  async function linkProposalToRun(
    orgId: string,
    runId: string,
    proposalId: string,
    coworkerKey: 'gm' | 'finance' | 'sales' | 'marketing' = 'finance',
  ): Promise<void> {
    await workerRt.execute(
      'kernel.vy.routine.link_proposal_system',
      { runId, proposalId, coworkerKey },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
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

    dbIds = await admin((c) => resolveDbIdentifiers(c));
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const mkUrl = (role: 'ludy_app' | 'ludy_worker', pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(role) : role;
      u.password = pw;
      return u.toString();
    };
    appUrl = mkUrl('ludy_app', 'test-app-pw');
    workerUrl = mkUrl('ludy_worker', 'test-worker-pw');

    const appPool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    const workerPool = createDbPool({ connectionString: workerUrl, max: 6 }, dbIds);
    pools.push(appPool, workerPool);

    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const kCommands = buildKernelCommands();
    const kQueries = kernelQueries({ inboundDomain: null });
    appRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kCommands, ...financeCommands],
      queries: [...kQueries, ...financeQueries],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kCommands, ...financeCommands],
      queries: [...kQueries, ...financeQueries],
    });

    const mkUser = (email: string) =>
      upsertIdentity(appDb, { issuer: 'vy-routines-s2', subject: randomUUID(), email, name: email });
    ownerA = await mkUser('owner-a@vy-s2.test');
    adminA = await mkUser('admin-a@vy-s2.test');
    chiefA = await mkUser('chief-a@vy-s2.test');
    plainMemberA = await mkUser('member-a@vy-s2.test');
    ownerB = await mkUser('owner-b@vy-s2.test');

    orgA = (await createOrg(appRt, asUser(ownerA), 'Vy Routines S2 Org A')).orgId;
    orgB = (await createOrg(appRt, asUser(ownerB), 'Vy Routines S2 Org B')).orgId;

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
        [orgA, adminA, chiefA, plainMemberA],
      ),
    );
    await appRt.execute(
      'kernel.member.role.assign',
      { userId: chiefA, roleKey: 'finance.chief_accountant', legalEntityId: null },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    branchEntityA = (
      await appRt.execute<{ id: string }>(
        'kernel.legal_entity.create',
        { name: 'Chi nhánh S2', kind: 'branch', taxCode: null, parentId: null },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).id;
  }, 300_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('hardens Slice 2 SQL definers and reports accurate coworker readiness across all 6 states', async () => {
    const definerSpecs = [
      {
        sig: 'ludy_kernel.coworker_provision_bind_wake(text, uuid, text, jsonb, text)',
        allowed: ['ludy_worker'],
      },
      {
        sig: 'ludy_kernel.coworker_company_grant_readiness()',
        allowed: ['ludy_app', 'ludy_worker'],
      },
      {
        sig: 'ludy_kernel.vy_routine_run_settle_proposal(uuid, text, text, uuid)',
        allowed: ['ludy_app', 'ludy_worker'],
      },
    ] as const;

    const tenantHelperSigs = [
      'ludy_kernel.vy_routine_has_ledger_proposal(uuid, uuid)',
      'ludy_kernel.vy_routine_run_has_ledger_proposal(uuid, uuid)',
    ] as const;

    await admin(async (c) => {
      for (const spec of definerSpecs) {
        const meta = await c.query<{ prosecdef: boolean; proconfig: string[] | null }>(
          `SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = ($1::text)::regprocedure`,
          [spec.sig],
        );
        expect(meta.rows[0]?.prosecdef, `${spec.sig} prosecdef`).toBe(true);
        expect(meta.rows[0]?.proconfig, `${spec.sig} search_path`).toContain('search_path=pg_catalog, pg_temp');
        expect((await c.query<{ ok: boolean }>(`SELECT has_function_privilege('public', $1, 'EXECUTE') AS ok`, [spec.sig])).rows[0]?.ok).toBe(false);
        const { rows: roles, activeAllowed } = await auditRoleFunctionExecute(c, dbIds, spec.sig, spec.allowed, 'brand');
        expect(roles.length, `${spec.sig} roles audited`).toBeGreaterThan(0);
        for (const role of activeAllowed) {
          expect(roles.some((r) => r.rolname === role && r.ok), `active role ${role} execute ${spec.sig}`).toBe(true);
        }
        for (const { rolname, ok, expected } of roles) {
          expect(ok, `${rolname} execute ${spec.sig}`).toBe(expected);
        }
      }

      const tenantRole = dbIds ? dbIds.roleName('ludy_tenant') : 'ludy_tenant';
      for (const sig of tenantHelperSigs) {
        const meta = await c.query<{ prosecdef: boolean; proconfig: string[] | null }>(
          `SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = ($1::text)::regprocedure`,
          [sig],
        );
        expect(meta.rows[0]?.prosecdef, `${sig} prosecdef`).toBe(true);
        expect(meta.rows[0]?.proconfig, `${sig} search_path`).toContain('search_path=pg_catalog, pg_temp');
        expect((await c.query<{ ok: boolean }>(`SELECT has_function_privilege('public', $1, 'EXECUTE') AS ok`, [sig])).rows[0]?.ok).toBe(false);
        expect((await c.query<{ ok: boolean }>(`SELECT has_function_privilege($2, $1, 'EXECUTE') AS ok`, [sig, tenantRole])).rows[0]?.ok).toBe(true);
        const nonTenant = await c.query<{ rolname: string; ok: boolean }>(
          `SELECT r.rolname, pg_catalog.has_function_privilege(r.oid, $1::regprocedure, 'EXECUTE') AS ok
             FROM pg_catalog.pg_roles r
            WHERE (r.rolname LIKE 'ludy\\_%' OR r.rolname LIKE 'crove\\_%')
              AND NOT r.rolsuper
              AND NOT pg_catalog.pg_has_role(r.oid, $2, 'MEMBER')`,
          [sig, tenantRole],
        );
        for (const row of nonTenant.rows) {
          expect(row.ok, `non-tenant ${row.rolname} execute ${sig}`).toBe(false);
        }
      }
    });

    // Configure distinct coworker states in orgA:
    // - gm: active + provisioned + company grant + bound wake -> active_ready (wakeBound: true)
    // - finance: active + agent present but grant still pending -> provisioning
    // - sales: billing_disabled = true -> billing_disabled
    // - marketing: no entitlement -> unhired
    const gmGrant = await insertCompanyGrant(orgA, ownerA);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, billing_entitled, billing_disabled, external_agent_id, external_grant_id)
         VALUES ($1, 'gm', 'active', true, false, 'agent-gm-ready', $2),
                ($1, 'finance', 'active', true, false, 'agent-fin-pending-grant', NULL),
                ($1, 'sales', 'disabled', false, true, NULL, NULL)
         ON CONFLICT (org_id, coworker_key) DO UPDATE
           SET status = EXCLUDED.status,
               billing_entitled = EXCLUDED.billing_entitled,
               billing_disabled = EXCLUDED.billing_disabled,
               external_agent_id = EXCLUDED.external_agent_id,
               external_grant_id = EXCLUDED.external_grant_id`,
        [orgA, gmGrant],
      ),
    );
    const dummyWakeSecret = 'test-readiness-wake-value-0001';
    const sealed = vault.seal(dummyWakeSecret, {
      orgId: orgA,
      provider: MCP_WAKE_PROVIDER,
      externalAccountId: gmGrant.toLowerCase(),
    });
    await workerRt.execute(
      'kernel.coworker.provision.bind_wake',
      {
        coworkerKey: 'gm',
        grantId: gmGrant,
        url: 'https://wake.readiness.example/hooks/gm',
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64'), hint: 'whk_aabbccdd' },
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );

    const r1 = await appRt.query<CoworkerReadinessListResult>(
      'kernel.coworker.readiness.list',
      {},
      { actor: asUser(plainMemberA), orgId: orgA },
    );
    const byKey1 = new Map(r1.coworkers.map((c) => [c.coworkerKey, c]));
    expect(byKey1.get('gm')).toMatchObject({
      coworkerKey: 'gm',
      displayName: 'Vy',
      state: 'active_ready',
      externalAgentProvisioned: true,
      externalGrantReady: true,
      wakeBound: true,
    });
    expect(byKey1.get('finance')).toMatchObject({
      coworkerKey: 'finance',
      displayName: 'Ly',
      state: 'provisioning',
      externalAgentProvisioned: true,
      externalGrantReady: false,
      wakeBound: false,
    });
    expect(byKey1.get('sales')).toMatchObject({
      coworkerKey: 'sales',
      displayName: 'Dy',
      state: 'billing_disabled',
    });
    expect(byKey1.get('marketing')).toMatchObject({
      coworkerKey: 'marketing',
      displayName: 'Uy',
      state: 'unhired',
    });

    // Turn off crm -> sales becomes app_disabled (takes precedence over unhired/active); engage finance module kill switch -> finance becomes kill_switched.
    await appRt.execute(
      'kernel.org.set_app',
      { module: 'crm', enabled: false },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'finance', 'slice2 test', $2)`,
        [orgA, ownerA],
      ),
    );

    const r2 = await appRt.query<CoworkerReadinessListResult>(
      'kernel.coworker.readiness.list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const byKey2 = new Map(r2.coworkers.map((c) => [c.coworkerKey, c]));
    expect(byKey2.get('sales')?.state).toBe('app_disabled');
    expect(byKey2.get('finance')?.state).toBe('kill_switched');
    expect(byKey2.get('gm')?.state).toBe('active_ready');

    // Revoking gm's active MCP grant must downgrade readiness from active_ready to provisioning (never report active_ready with externalGrantReady=false).
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.agent_grant SET revoked_at = now() WHERE org_id = $1 AND id = $2`, [orgA, gmGrant]),
    );
    const r3 = await appRt.query<CoworkerReadinessListResult>(
      'kernel.coworker.readiness.list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const byKey3 = new Map(r3.coworkers.map((c) => [c.coworkerKey, c]));
    expect(byKey3.get('gm')).toMatchObject({
      coworkerKey: 'gm',
      state: 'provisioning',
      externalAgentProvisioned: true,
      externalGrantReady: false,
      wakeBound: false,
    });

    // Clean up module kill switch and re-enable crm for later tests.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`,
        [orgA, ownerA],
      ),
    );
    await appRt.execute(
      'kernel.org.set_app',
      { module: 'crm', enabled: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
  });

  it('halts pause_routine routines naming an add-on coworker on disable or billing revoke while keeping deterministic_fallback active', async () => {
    await appRt.execute(
      'kernel.coworker.entitlement.set',
      { coworkerKey: 'finance', status: 'active', allowPendingProvision: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const pauseRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Ly pause policy routine',
        instruction: 'Pause when Ly disabled',
        scheduleKind: 'daily',
        scheduleCron: '0 8 * * *',
        coworkerPlan: [{ stepKey: 'ly_read', coworkerKey: 'finance', domainRead: 'finance_overview' }],
        unhiredPolicy: 'pause_routine',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const fallbackRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Ly fallback policy routine',
        instruction: 'Fallback when Ly disabled',
        scheduleKind: 'daily',
        scheduleCron: '0 9 * * *',
        coworkerPlan: [{ stepKey: 'ly_read', coworkerKey: 'finance', domainRead: 'finance_overview' }],
        unhiredPolicy: 'deterministic_fallback',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Seed an active running child run on pauseRoutine to verify it is also halted.
    const activeRunId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, source_scope, private_read, status)
         VALUES ($1, $2, $3, $4, 'manual_run', now(), 'open_core_deterministic', 'worker', 'org', false, 'running')`,
        [orgA, activeRunId, pauseRoutine.id, ownerA],
      ),
    );

    // 1. Owner disables finance via kernel.coworker.entitlement.set -> pauseRoutine halts, fallbackRoutine stays active.
    await appRt.execute(
      'kernel.coworker.entitlement.set',
      { coworkerKey: 'finance', status: 'disabled' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const afterDisable = await admin(async (c) => {
      const routines = await c.query<{ id: string; status: string; halt_reason: string | null; next_run_at: Date | null }>(
        `SELECT id, status, halt_reason, next_run_at FROM ludy_kernel.vy_routine WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA, [pauseRoutine.id, fallbackRoutine.id]],
      );
      const run = await c.query<{ status: string; error_code: string | null }>(
        `SELECT status, error_code FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2`,
        [orgA, activeRunId],
      );
      return {
        byId: new Map(routines.rows.map((r) => [r.id, r])),
        run: run.rows[0],
      };
    });

    expect(afterDisable.byId.get(pauseRoutine.id)).toEqual({
      id: pauseRoutine.id,
      status: 'halted_permission',
      halt_reason: 'coworker_disabled',
      next_run_at: null,
    });
    expect(afterDisable.byId.get(fallbackRoutine.id)?.status).toBe('active');
    expect(afterDisable.run).toEqual({ status: 'halted', error_code: 'COWORKER_DISABLED' });

    // 2. Re-enable finance + re-activate pauseRoutine, then revoke billing entitlement via system reconcile -> halts again.
    await appRt.execute(
      'kernel.coworker.entitlement.set',
      { coworkerKey: 'finance', status: 'active', allowPendingProvision: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await appRt.execute(
      'kernel.vy.routine.enable',
      { routineId: pauseRoutine.id },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await workerRt.execute(
      'kernel.coworker.entitlement.reconcile',
      {
        coworkers: [
          { coworkerKey: 'gm', active: true },
          { coworkerKey: 'finance', active: false },
          { coworkerKey: 'sales', active: false },
          { coworkerKey: 'marketing', active: false },
        ],
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );

    const afterRevoke = await admin(async (c) => {
      const routines = await c.query<{ id: string; status: string; halt_reason: string | null }>(
        `SELECT id, status, halt_reason FROM ludy_kernel.vy_routine WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA, [pauseRoutine.id, fallbackRoutine.id]],
      );
      return new Map(routines.rows.map((r) => [r.id, r]));
    });
    expect(afterRevoke.get(pauseRoutine.id)).toEqual({
      id: pauseRoutine.id,
      status: 'halted_permission',
      halt_reason: 'coworker_disabled',
    });
    expect(afterRevoke.get(fallbackRoutine.id)?.status).toBe('active');
  });

  it('enforces run.proposals grouping, privacy/le_scope isolation, and read-only chief_accountant visibility', async () => {
    const { routineId, runId } = await createRoutineWithWaitingRun(orgA, ownerA, { name: 'Chief Visibility Routine' });
    const privateRun = await createRoutineWithWaitingRun(orgA, ownerA, { name: 'Private Run', privateRead: true });
    const branchRun = await createRoutineWithWaitingRun(orgA, ownerA, {
      name: 'Branch Run',
      legalEntityId: branchEntityA,
    });

    // Create 2 clean ledger purchase proposals uploaded by adminA (so ownerA and chiefA are not authors).
    const cleanPurchase1 = await proposePurchaseIn(orgA, adminA);
    const cleanPurchase2 = await proposePurchaseIn(orgA, adminA);
    // Create 1 anomaly-flagged purchase proposal.
    const anomalyPurchase = await proposePurchaseIn(orgA, adminA);
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.proposal
            SET payload = jsonb_set(payload, '{checks}', '[{"id":"anomaly_amount_spike","status":"warn","message":"Spike"}]'::jsonb, true)
          WHERE org_id = $1 AND id = $2`,
        [orgA, anomalyPurchase],
      ),
    );
    // Create 1 SINGLE_APPROVAL_COMMANDS proposal (ads.campaign.launch) and 1 batch-eligible non-ledger ENGAGE proposal.
    const singleOnlyId = await insertPendingProposal(orgA, {
      kind: 'ads_launch',
      command: 'ads.campaign.launch',
      title: 'Launch campaign (single only)',
      eligibleApprovers: [ownerA, adminA],
    });
    const engageId = await insertPendingProposal(orgA, {
      kind: 'crm_retainer_renewal',
      command: 'crm.retainer.renewal_approve',
      title: 'Retainer renewal (batch-eligible non-ledger)',
      eligibleApprovers: [ownerA, adminA],
    });

    for (const pid of [cleanPurchase1, cleanPurchase2, anomalyPurchase, singleOnlyId, engageId]) {
      await linkProposalToRun(orgA, runId, pid, 'finance');
    }

    // Link ledger proposals to privateRun and branchRun as well to verify chiefA still cannot read them.
    const privPurchase = await proposePurchaseIn(orgA, adminA);
    await linkProposalToRun(orgA, privateRun.runId, privPurchase, 'finance');
    const branchPurchase = await proposePurchaseIn(orgA, adminA);
    await linkProposalToRun(orgA, branchRun.runId, branchPurchase, 'finance');

    // Owner view: 3 batch-eligible (2 purchases with unverified XML signature warn + batch-eligible retainer renewal), 2 single-review (anomaly, single-only), 0 decided.
    const ownerView = await appRt.query<VyRoutineRunProposalsResult>(
      'kernel.vy.routine.run.proposals',
      { runId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerView.requiresStepUp).toBe(true);
    expect(ownerView.batchEligibleItems.map((i) => i.id).sort()).toEqual([cleanPurchase1, cleanPurchase2, engageId].sort());
    const purchasePreview = ownerView.batchEligibleItems.find((i) => i.id === cleanPurchase1);
    expect(purchasePreview?.total).toBeTruthy();
    expect(purchasePreview?.signatureStatus).toBe('unverified');
    expect(ownerView.singleReviewItems.map((i) => i.id).sort()).toEqual([anomalyPurchase, singleOnlyId].sort());
    expect(ownerView.singleReviewItems.find((i) => i.id === anomalyPurchase)?.anomalyChecks).toBe(1);
    expect(ownerView.singleReviewItems.find((i) => i.id === singleOnlyId)?.isSingleApprovalOnly).toBe(true);
    expect(ownerView.decidedItems).toEqual([]);

    // Chief accountant view: can read org-scoped non-private run with ledger proposals; canApprove true on ledger, false (NOT_ELIGIBLE) on non-ledger ENGAGE.
    const chiefView = await appRt.query<VyRoutineRunProposalsResult>(
      'kernel.vy.routine.run.proposals',
      { runId },
      { actor: asUser(chiefA), orgId: orgA },
    );
    expect(chiefView.batchEligibleItems.map((i) => i.id).sort()).toEqual([cleanPurchase1, cleanPurchase2].sort());
    expect(chiefView.singleReviewItems.find((i) => i.id === engageId)).toMatchObject({
      canApprove: false,
      approveRefusalCode: 'NOT_ELIGIBLE',
    });

    // Chief accountant CANNOT view private_read or legal-entity-scoped runs, and plainMember / orgB owner get NOT_FOUND.
    await expect(
      appRt.query('kernel.vy.routine.run.proposals', { runId: privateRun.runId }, { actor: asUser(chiefA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(
      appRt.query('kernel.vy.routine.run.proposals', { runId: branchRun.runId }, { actor: asUser(chiefA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(
      appRt.query('kernel.vy.routine.run.proposals', { runId }, { actor: asUser(plainMemberA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(
      appRt.query('kernel.vy.routine.run.proposals', { runId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Chief accountant has strictly READ-ONLY RLS on vy_routine, vy_routine_run, vy_routine_run_proposal, and vy_activity_step.
    const updRoutine = await attemptMemberSql(
      orgA,
      chiefA,
      `UPDATE ludy_kernel.vy_routine SET name = 'Hijacked' WHERE org_id = $1 AND id = $2`,
      [orgA, routineId],
    );
    expect(updRoutine.ok ? updRoutine.rowCount : 0).toBe(0);

    const insRunUnderOtherRoutine = await attemptMemberSql(
      orgA,
      chiefA,
      `INSERT INTO ludy_kernel.vy_routine_run (org_id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, source_scope, private_read, status)
       VALUES ($1, $2, $3, 'manual_run', now(), 'open_core_deterministic', 'worker', 'org', false, 'queued')`,
      [orgA, routineId, chiefA],
    );
    expect(insRunUnderOtherRoutine.ok).toBe(false);

    const updRun = await attemptMemberSql(
      orgA,
      chiefA,
      `UPDATE ludy_kernel.vy_routine_run SET summary = 'Hijacked' WHERE org_id = $1 AND id = $2`,
      [orgA, runId],
    );
    expect(updRun.ok ? updRun.rowCount : 0).toBe(0);

    const delLink = await attemptMemberSql(
      orgA,
      chiefA,
      `DELETE FROM ludy_kernel.vy_routine_run_proposal WHERE org_id = $1 AND routine_run_id = $2`,
      [orgA, runId],
    );
    expect(delLink.ok ? delLink.rowCount : 0).toBe(0);

    const insStepOnOtherRun = await attemptMemberSql(
      orgA,
      chiefA,
      `INSERT INTO ludy_kernel.vy_activity_step (org_id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
       VALUES ($1, 'routine_run', $2, 99, 'checkpoint', 'done', 'gm', 'user', $3, 'Injected step', '{}'::jsonb)`,
      [orgA, runId, chiefA],
    );
    expect(insStepOnOtherRun.ok).toBe(false);
  });

  it('enforces R3 step-up, run membership, zero-bypass SINGLE_APPROVAL/anomaly, four-eyes, chief_accountant P12, and audit parentCommandId on approve_run_batch', async () => {
    const { runId } = await createRoutineWithWaitingRun(orgA, ownerA, { name: 'Approve Batch Invariants' });
    const otherRun = await createRoutineWithWaitingRun(orgA, ownerA, { name: 'Other Run' });

    const validForOwner = await proposePurchaseIn(orgA, adminA);
    const validForChief = await proposePurchaseIn(orgA, adminA);
    const ownerAuthored = await proposePurchaseIn(orgA, ownerA);
    const anomalyId = await proposePurchaseIn(orgA, adminA);
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.proposal
            SET payload = jsonb_set(payload, '{checks}', '[{"id":"anomaly_duplicate","status":"warn","message":"Dup"}]'::jsonb, true)
          WHERE org_id = $1 AND id = $2`,
        [orgA, anomalyId],
      ),
    );
    const singleOnlyId = await insertPendingProposal(orgA, {
      kind: 'ads_launch',
      command: 'ads.campaign.launch',
      title: 'Ads launch single-only',
      eligibleApprovers: [ownerA, adminA],
    });
    const engageId = await insertPendingProposal(orgA, {
      kind: 'crm_retainer_renewal',
      command: 'crm.retainer.renewal_approve',
      title: 'Batch-eligible non-ledger retainer renewal',
      eligibleApprovers: [ownerA, adminA],
    });
    const otherRunProposal = await proposePurchaseIn(orgA, adminA);

    for (const pid of [validForOwner, validForChief, ownerAuthored, anomalyId, singleOnlyId, engageId]) {
      await linkProposalToRun(orgA, runId, pid, 'finance');
    }
    await linkProposalToRun(orgA, otherRun.runId, otherRunProposal, 'finance');

    // 1. Non-user (system) actor refused.
    await expect(
      workerRt.execute(
        'kernel.proposal.approve_run_batch',
        { runId, items: [{ id: validForOwner, revision: 1, acceptUnverifiedSignature: true }] },
        { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 2. Missing MFA (aal1) or stale MFA (>5m) aborts the entire batch upfront with STEP_UP_REQUIRED.
    await expect(
      appRt.execute(
        'kernel.proposal.approve_run_batch',
        { runId, items: [{ id: validForOwner, revision: 1, acceptUnverifiedSignature: true }] },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    await expect(
      appRt.execute(
        'kernel.proposal.approve_run_batch',
        { runId, items: [{ id: validForOwner, revision: 1, acceptUnverifiedSignature: true }] },
        { actor: asMfa(ownerA, 600), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    // 3. Cross-run proposal ID injection refused with PROPOSAL_NOT_IN_RUN (zero partial approval).
    await expect(
      appRt.execute(
        'kernel.proposal.approve_run_batch',
        {
          runId,
          items: [
            { id: validForOwner, revision: 1, acceptUnverifiedSignature: true },
            { id: otherRunProposal, revision: 1, acceptUnverifiedSignature: true },
          ],
        },
        { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'PROPOSAL_NOT_IN_RUN' });

    // Confirm validForOwner is still pending after cross-run refusal.
    const stillPending = await admin(async (c) =>
      (await c.query<{ status: string }>(`SELECT status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [orgA, validForOwner])).rows[0]?.status,
    );
    expect(stillPending).toBe('pending');

    // 4. Owner batch with mixed items: valid approves; SINGLE_APPROVAL_COMMANDS & anomaly -> BULK_NOT_ALLOWED; owner-authored -> FOUR_EYES_REQUIRED.
    const ownerBatch = await appRt.execute<{
      runId: string;
      results: Array<{ id: string; outcome: 'approved' | 'refused'; code?: string }>;
    }>(
      'kernel.proposal.approve_run_batch',
      {
        runId,
        items: [
          { id: validForOwner, revision: 1, acceptUnverifiedSignature: true },
          { id: singleOnlyId, revision: 1 },
          { id: anomalyId, revision: 1, acceptUnverifiedSignature: true },
          { id: ownerAuthored, revision: 1, acceptUnverifiedSignature: true },
        ],
      },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const ownerMap = new Map(ownerBatch.results.map((r) => [r.id, r]));
    expect(ownerMap.get(validForOwner)).toMatchObject({ outcome: 'approved' });
    expect(ownerMap.get(singleOnlyId)).toMatchObject({ outcome: 'refused', code: 'BULK_NOT_ALLOWED' });
    expect(ownerMap.get(anomalyId)).toMatchObject({ outcome: 'refused', code: 'BULK_NOT_ALLOWED' });
    expect(ownerMap.get(ownerAuthored)).toMatchObject({ outcome: 'refused', code: 'FOUR_EYES_REQUIRED' });

    // Verify outer batch audit row, approved nested ok row, and refused nested row's detail.parentCommandId linkage.
    const auditLink = await admin(async (c) => {
      const batchRow = await c.query<{ command_id: string; detail: Record<string, unknown> }>(
        `SELECT command_id, detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.proposal.approve_run_batch' AND target_id = $2
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA, runId],
      );
      const okItemRow = await c.query<{ outcome: string }>(
        `SELECT outcome FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.proposal.approve' AND target_id = $2
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA, validForOwner],
      );
      const refusedItemRow = await c.query<{ outcome: string; detail: Record<string, unknown> }>(
        `SELECT outcome, detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.proposal.approve' AND target_id = $2
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA, ownerAuthored],
      );
      return {
        batchCommandId: batchRow.rows[0]?.command_id,
        batchDetail: batchRow.rows[0]?.detail,
        okItem: okItemRow.rows[0],
        refusedItem: refusedItemRow.rows[0],
      };
    });
    expect(auditLink.batchCommandId).toBeTruthy();
    expect(auditLink.batchDetail).toMatchObject({ run_id: runId, approved: 1, refused: 3 });
    expect(auditLink.okItem).toEqual({ outcome: 'ok' });
    expect(auditLink.refusedItem?.outcome).toBe('denied');
    expect(auditLink.refusedItem?.detail).toMatchObject({
      code: 'FOUR_EYES_REQUIRED',
      rule: 'P10',
      parentCommand: 'kernel.proposal.approve_run_batch',
      parentCommandId: auditLink.batchCommandId,
    });

    // 5. Chief accountant batch: ledger item approves, batch-eligible non-ledger ENGAGE item returns NOT_ELIGIBLE (P12).
    const chiefBatch = await appRt.execute<{
      runId: string;
      results: Array<{ id: string; outcome: 'approved' | 'refused'; code?: string }>;
    }>(
      'kernel.proposal.approve_run_batch',
      {
        runId,
        items: [
          { id: validForChief, revision: 1, acceptUnverifiedSignature: true },
          { id: engageId, revision: 1 },
        ],
      },
      { actor: asMfa(chiefA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const chiefMap = new Map(chiefBatch.results.map((r) => [r.id, r]));
    expect(chiefMap.get(validForChief)).toMatchObject({ outcome: 'approved' });
    expect(chiefMap.get(engageId)).toMatchObject({ outcome: 'refused', code: 'NOT_ELIGIBLE' });
  });

  it('enforces explicit revision check (STALE_REVISION), run membership, and parent_command_id audit linkage on reject_run_batch', async () => {
    const { runId } = await createRoutineWithWaitingRun(orgA, ownerA, { name: 'Reject Batch Invariants' });
    const otherRun = await createRoutineWithWaitingRun(orgA, ownerA, { name: 'Reject Other Run' });

    const pFresh = await proposePurchaseIn(orgA, adminA);
    const pEdited = await proposePurchaseIn(orgA, adminA);
    const pOther = await proposePurchaseIn(orgA, adminA);
    await linkProposalToRun(orgA, runId, pFresh, 'finance');
    await linkProposalToRun(orgA, runId, pEdited, 'finance');
    await linkProposalToRun(orgA, otherRun.runId, pOther, 'finance');

    // Concurrent edit bumps pEdited revision from 1 -> 2.
    const detail = await appRt.query<{ revision: number; payload: { lines: Array<{ lineNo: number; account: string }> } }>(
      'kernel.inbox.get',
      { id: pEdited },
      { actor: asUser(adminA), orgId: orgA },
    );
    const firstLine = detail.payload.lines[0] as { lineNo: number; account: string };
    await appRt.execute(
      'kernel.proposal.edit',
      {
        id: pEdited,
        revision: detail.revision,
        lineAccounts: [{ lineNo: firstLine.lineNo, account: firstLine.account === '6421' ? '6422' : '6421' }],
      },
      { actor: asUser(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Non-user refused; cross-run proposal refused.
    await expect(
      workerRt.execute(
        'kernel.proposal.reject_run_batch',
        { runId, items: [{ id: pFresh, revision: 1 }], reason: 'System cannot reject' },
        { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      appRt.execute(
        'kernel.proposal.reject_run_batch',
        { runId, items: [{ id: pOther, revision: 1 }], reason: 'Cross run' },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'PROPOSAL_NOT_IN_RUN' });

    // Batch reject with stale revision on pEdited (sending revision: 1 when DB has revision: 2) refuses pEdited and rejects pFresh.
    const rejectBatch = await appRt.execute<{
      runId: string;
      results: Array<{ id: string; outcome: 'rejected' | 'refused'; code?: string }>;
    }>(
      'kernel.proposal.reject_run_batch',
      {
        runId,
        items: [
          { id: pFresh, revision: 1 },
          { id: pEdited, revision: 1 },
        ],
        reason: 'Khong phu hop ky nay',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const rejectMap = new Map(rejectBatch.results.map((r) => [r.id, r]));
    expect(rejectMap.get(pFresh)).toEqual({ id: pFresh, outcome: 'rejected' });
    expect(rejectMap.get(pEdited)).toMatchObject({ id: pEdited, outcome: 'refused', code: 'STALE_REVISION' });

    const states = await admin(async (c) => {
      const props = await c.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA, [pFresh, pEdited]],
      );
      const run = await c.query<{ status: string }>(
        `SELECT status FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2`,
        [orgA, runId],
      );
      const batchAudit = await c.query<{ command_id: string; detail: Record<string, unknown> }>(
        `SELECT command_id, detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.proposal.reject_run_batch' AND target_id = $2
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA, runId],
      );
      const itemAudit = await c.query<{ outcome: string }>(
        `SELECT outcome FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.proposal.reject' AND target_id = $2
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA, pFresh],
      );
      return {
        props: new Map(props.rows.map((r) => [r.id, r.status])),
        runStatus: run.rows[0]?.status,
        batchCommandId: batchAudit.rows[0]?.command_id,
        batchDetail: batchAudit.rows[0]?.detail,
        itemOutcome: itemAudit.rows[0]?.outcome,
      };
    });
    expect(states.props.get(pFresh)).toBe('rejected');
    expect(states.props.get(pEdited)).toBe('pending');
    expect(states.runStatus).toBe('waiting_approval');
    expect(states.batchCommandId).toBeTruthy();
    expect(states.batchDetail).toMatchObject({ run_id: runId, rejected: 1, refused: 1 });
    expect(states.itemOutcome).toBe('ok');
  });

  it('settles waiting_approval runs and appends timeline steps across batch, individual chief_accountant approve/reject, and expiry sweep', async () => {
    // Path 1: Individual approve by chief_accountant + individual reject by owner settles the run to completed.
    const { routineId: rt1, runId: run1 } = await createRoutineWithWaitingRun(orgA, ownerA, {
      name: 'Individual Settlement Routine',
    });
    const p1 = await proposePurchaseIn(orgA, adminA);
    const p2 = await proposePurchaseIn(orgA, adminA);
    await linkProposalToRun(orgA, run1, p1, 'finance');
    await linkProposalToRun(orgA, run1, p2, 'finance');

    // Chief accountant approves p1 individually -> appends human_decision step; run stays waiting_approval while p2 is pending.
    await appRt.execute(
      'kernel.proposal.approve',
      { id: p1, revision: 1, acceptUnverifiedSignature: true },
      { actor: asMfa(chiefA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const mid1 = await admin(async (c) => {
      const run = await c.query<{ status: string }>(
        `SELECT status FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2`,
        [orgA, run1],
      );
      const steps = await c.query<{ kind: string; actor_type: string; actor_id: string | null; detail: Record<string, unknown> }>(
        `SELECT kind, actor_type, actor_id, detail FROM ludy_kernel.vy_activity_step
          WHERE org_id = $1 AND subject_type = 'routine_run' AND subject_id = $2
          ORDER BY step_order ASC`,
        [orgA, run1],
      );
      return { status: run.rows[0]?.status, steps: steps.rows };
    });
    expect(mid1.status).toBe('waiting_approval');
    expect(mid1.steps).toEqual([
      expect.objectContaining({
        kind: 'human_decision',
        actor_type: 'user',
        actor_id: chiefA,
        detail: { proposal_id: p1, outcome: 'approved' },
      }),
    ]);

    // Spoofed direct call to vy_routine_run_settle_proposal by plainMemberA (not decided_by) or with 'expired' is refused with 42501.
    const spoofExpired = await attemptMemberSql(
      orgA,
      chiefA,
      `SELECT ludy_kernel.vy_routine_run_settle_proposal($1::uuid, 'expired', 'user', $2::uuid)`,
      [p1, chiefA],
    );
    expect(spoofExpired.ok).toBe(false);
    const spoofOtherUser = await attemptMemberSql(
      orgA,
      plainMemberA,
      `SELECT ludy_kernel.vy_routine_run_settle_proposal($1::uuid, 'approved', 'user', $2::uuid)`,
      [p1, plainMemberA],
    );
    expect(spoofOtherUser.ok).toBe(false);

    // Owner rejects p2 individually -> appends second human_decision step and transitions run1 + rt1.last_run_status to completed.
    await appRt.execute(
      'kernel.proposal.reject',
      { id: p2, reason: 'Khong can thiet' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const end1 = await admin(async (c) => {
      const run = await c.query<{ status: string; finished_at: Date | null }>(
        `SELECT status, finished_at FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2`,
        [orgA, run1],
      );
      const routine = await c.query<{ last_run_status: string | null }>(
        `SELECT last_run_status FROM ludy_kernel.vy_routine WHERE org_id = $1 AND id = $2`,
        [orgA, rt1],
      );
      const steps = await c.query<{ kind: string; detail: Record<string, unknown> }>(
        `SELECT kind, detail FROM ludy_kernel.vy_activity_step
          WHERE org_id = $1 AND subject_type = 'routine_run' AND subject_id = $2
          ORDER BY step_order ASC`,
        [orgA, run1],
      );
      return { run: run.rows[0], lastRunStatus: routine.rows[0]?.last_run_status, steps: steps.rows };
    });
    expect(end1.run?.status).toBe('completed');
    expect(end1.run?.finished_at).not.toBeNull();
    expect(end1.lastRunStatus).toBe('completed');
    expect(end1.steps).toHaveLength(2);
    expect(end1.steps[1]).toEqual({ kind: 'human_decision', detail: { proposal_id: p2, outcome: 'rejected' } });

    // Path 2: System expiry sweep (kernel.proposal.expire) settles an older run without clobbering a newer run's last_run_status.
    const { routineId: rt2, runId: olderRunId } = await createRoutineWithWaitingRun(orgA, ownerA, {
      name: 'Expiry Settlement Routine',
    });
    const newerRunId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (
           org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for,
           execution_mode, execution_owner, source_scope, private_read, status, created_at
         )
         VALUES ($1, $2, $3, $4, 'manual_run', now() + interval '1 minute', 'open_core_deterministic', 'worker', 'org', false, 'waiting_approval', now() + interval '1 minute')`,
        [orgA, newerRunId, rt2, ownerA],
      ),
    );
    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_kernel.proposal_policy WHERE org_id = $1`, [orgA]);
      await c.query(
        `INSERT INTO ludy_kernel.proposal_policy (org_id, remind_after_days, escalate_after_days, expire_after_days, updated_by)
         VALUES ($1, 3, 7, 14, $2)`,
        [orgA, ownerA],
      );
    });
    const expiringId = await insertPendingProposal(orgA, {
      kind: 'ads_launch',
      command: 'ads.campaign.launch',
      title: 'Old expiring proposal',
      eligibleApprovers: [ownerA],
      createdAtOffset: '-60 days',
    });
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.proposal SET escalated_at = now() - interval '30 days' WHERE org_id = $1 AND id = $2`,
        [orgA, expiringId],
      ),
    );
    await linkProposalToRun(orgA, olderRunId, expiringId, 'marketing');

    const expRes = await workerRt.execute<{ expired: boolean }>(
      'kernel.proposal.expire',
      { proposalId: expiringId },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(expRes.expired).toBe(true);

    const end2 = await admin(async (c) => {
      const older = await c.query<{ status: string }>(
        `SELECT status FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2`,
        [orgA, olderRunId],
      );
      const routine = await c.query<{ last_run_status: string | null }>(
        `SELECT last_run_status FROM ludy_kernel.vy_routine WHERE org_id = $1 AND id = $2`,
        [orgA, rt2],
      );
      const steps = await c.query<{ kind: string; actor_type: string; actor_id: string | null; detail: Record<string, unknown> }>(
        `SELECT kind, actor_type, actor_id, detail FROM ludy_kernel.vy_activity_step
          WHERE org_id = $1 AND subject_type = 'routine_run' AND subject_id = $2`,
        [orgA, olderRunId],
      );
      return { olderStatus: older.rows[0]?.status, lastRunStatus: routine.rows[0]?.last_run_status, steps: steps.rows };
    });
    expect(end2.olderStatus).toBe('completed');
    // Newer run is still waiting_approval, so settling olderRunId must NOT clobber rt2.last_run_status.
    expect(end2.lastRunStatus).toBe('waiting_approval');
    expect(end2.steps).toEqual([
      {
        kind: 'completed',
        actor_type: 'system',
        actor_id: null,
        detail: { proposal_id: expiringId, outcome: 'expired' },
      },
    ]);

    // Path 3: Deciding all linked proposals BEFORE a running run finishes finalizes directly to 'completed' (never stuck in 'waiting_approval').
    const { runId: preDecidedRunId } = await createRoutineWithWaitingRun(orgA, ownerA, {
      name: 'Pre-Decided Finish Routine',
    });
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine_run SET status = 'running' WHERE org_id = $1 AND id = $2`, [orgA, preDecidedRunId]),
    );
    const pEarly = await proposePurchaseIn(orgA, adminA);
    await linkProposalToRun(orgA, preDecidedRunId, pEarly, 'finance');
    await appRt.execute(
      'kernel.proposal.reject',
      { id: pEarly, reason: 'Decided while still running' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const finishRes = await workerRt.execute<{ finished: boolean; run: { status: string } | null }>(
      'kernel.vy.routine.finish_run',
      { runId: preDecidedRunId, status: 'waiting_approval', summary: 'Finished after human already decided' },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(finishRes.finished).toBe(true);
    expect(finishRes.run?.status).toBe('completed');

    // Path 4: MCP proposal supersession via kernel.mcp.proposal_notify settles the linked run cleanly (never stranded in waiting_approval).
    const { runId: supRunId } = await createRoutineWithWaitingRun(orgA, ownerA, {
      name: 'Superseded Reply Settlement Routine',
    });
    const supGrant = await insertCompanyGrant(orgA, ownerA);
    const convId = randomUUID();
    const olderReplyId = await insertPendingProposal(orgA, {
      kind: 'conversation_reply',
      command: 'kernel.conversation.reply_approved',
      title: 'Older MCP reply proposal',
      payload: { conversationId: convId, body: 'old reply' },
      eligibleApprovers: [ownerA],
      createdAtOffset: '-2 minutes',
      requestedByGrant: supGrant,
    });
    const newerReplyId = await insertPendingProposal(orgA, {
      kind: 'conversation_reply',
      command: 'kernel.conversation.reply_approved',
      title: 'Newer MCP reply proposal',
      payload: { conversationId: convId, body: 'new reply' },
      eligibleApprovers: [ownerA],
      createdAtOffset: '-10 seconds',
      requestedByGrant: supGrant,
    });
    await linkProposalToRun(orgA, supRunId, olderReplyId, 'sales');

    await workerRt.execute<{ sent: number }>(
      'kernel.mcp.proposal_notify',
      { proposalId: newerReplyId },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );

    const end4 = await admin(async (c) => {
      const prop = await c.query<{ status: string; superseded_by: string | null }>(
        `SELECT status, superseded_by FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgA, olderReplyId],
      );
      const run = await c.query<{ status: string }>(
        `SELECT status FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2`,
        [orgA, supRunId],
      );
      const steps = await c.query<{ kind: string; actor_type: string; actor_id: string | null; detail: Record<string, unknown> }>(
        `SELECT kind, actor_type, actor_id, detail FROM ludy_kernel.vy_activity_step
          WHERE org_id = $1 AND subject_type = 'routine_run' AND subject_id = $2`,
        [orgA, supRunId],
      );
      return { prop: prop.rows[0], runStatus: run.rows[0]?.status, steps: steps.rows };
    });
    expect(end4.prop).toEqual({ status: 'expired', superseded_by: newerReplyId });
    expect(end4.runStatus).toBe('completed');
    expect(end4.steps).toEqual([
      {
        kind: 'completed',
        actor_type: 'system',
        actor_id: null,
        detail: { proposal_id: olderReplyId, outcome: 'expired' },
      },
    ]);

    // Path 5: System/agent approval settlement (e.g., kernel.agent.proposal.approve) settles the linked run with kind='completed' and actor_type='system' (never mislabeled as human_decision).
    const { runId: agentRunId } = await createRoutineWithWaitingRun(orgA, ownerA, {
      name: 'Agent Approval Settlement Routine',
    });
    const agentApprovedId = await insertPendingProposal(orgA, {
      kind: 'ads_launch',
      command: 'ads.campaign.launch',
      title: 'Agent-approved proposal',
      eligibleApprovers: [ownerA],
    });
    await linkProposalToRun(orgA, agentRunId, agentApprovedId, 'marketing');
    const wc = createDbClient({ connectionString: workerUrl }, dbIds);
    await wc.connect();
    try {
      await wc.query('BEGIN');
      try {
        await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
        await wc.query(
          `UPDATE ludy_kernel.proposal
              SET status = 'approved', decided_at = now(), executed_command_id = $3
            WHERE org_id = $1 AND id = $2`,
          [orgA, agentApprovedId, randomUUID()],
        );
        const res = await wc.query<{ settled: number }>(
          `SELECT ludy_kernel.vy_routine_run_settle_proposal($1::uuid, 'approved', 'system', NULL) AS settled`,
          [agentApprovedId],
        );
        expect(res.rows[0]?.settled).toBe(1);
        await wc.query('COMMIT');
      } catch (e) {
        await wc.query('ROLLBACK');
        throw e;
      }
    } finally {
      await wc.end();
    }
    const end5 = await admin(async (c) => {
      const run = await c.query<{ status: string }>(
        `SELECT status FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2`,
        [orgA, agentRunId],
      );
      const steps = await c.query<{ kind: string; actor_type: string; actor_id: string | null; detail: Record<string, unknown> }>(
        `SELECT kind, actor_type, actor_id, detail FROM ludy_kernel.vy_activity_step
          WHERE org_id = $1 AND subject_type = 'routine_run' AND subject_id = $2`,
        [orgA, agentRunId],
      );
      return { runStatus: run.rows[0]?.status, steps: steps.rows };
    });
    expect(end5.runStatus).toBe('completed');
    expect(end5.steps).toEqual([
      {
        kind: 'completed',
        actor_type: 'system',
        actor_id: null,
        detail: { proposal_id: agentApprovedId, outcome: 'approved' },
      },
    ]);
  });
});
