// SPDX-License-Identifier: AGPL-3.0-only
// Database-side MCP context entry refusal auditing (#3249, follow-up of #3227):
// - When an MCP grant's database-side standing or context entry refuses entry (company read, member read, draft write),
//   the runtime records a bounded `denied` audit_event row in the org's audit log naming the grant and client from
//   `ludy_kernel.agent_grant`, never trusting caller-supplied org_id, client metadata, or fake grant IDs.
// - Unknown, fabricated, cross-org, cross-user, or state-contradicting calls write ZERO org audit_event and ZERO
//   refusal_tally rows, so an attacker cannot poison or probe another org's audit log.
// - Refusal writes are bounded through `ludy_kernel.refusal_tally` (per-actor, per-org, reserve, and first-of-each
//   (command, code) per window), so flooding with a dead grant cannot bloat `ludy_kernel.audit_event`.
// - Definer EXECUTE matrix, pinned search_path, no-ambient-context guard, and strict argument validation are pinned.
// Part of the invariant suite; imports package code under test and local test/invariant/fixtures/ only.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type RefusalAuditLimits, type UserActor } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { auditRoleFunctionExecute, createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const AUDIT_FN = 'ludy_kernel.mcp_entry_refusal_audit(uuid,uuid,uuid,text,text,integer,integer,integer,integer)';
const CHECK_FN = 'ludy_kernel.mcp_grant_check(uuid,uuid,uuid)';
const WINDOW_SECONDS = 3600;
const LIMITS: RefusalAuditLimits = { perActor: 3, perOrg: 5, reserve: 2, windowSeconds: WINDOW_SECONDS };

interface AuditRow {
  actor_type: string;
  actor_id: string | null;
  command: string;
  outcome: string;
  target_type: string | null;
  target_id: string | null;
  input_sha256: string;
  detail: Record<string, unknown>;
}

suite('MCP context entry refusal auditing in the org audit log (#3249)', () => {
  const dbName = `ludy_test_mcp_entry_audit_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let db: Db;
  let runtime: Runtime;
  let boundedRuntime: Runtime;
  let orgA = '';
  let orgB = '';
  let connA = '';
  const users = { ownerA: '', adminA: '', memberA: '', ownerB: '' };

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const mcpActor = (
    userId: string,
    grantId: string,
    options: { scopes?: readonly string[]; kind?: 'company' | 'member'; clientId?: string; clientName?: string } = {},
  ): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: options.clientId ?? 'spoofed-client-id',
      clientName: options.clientName ?? 'Spoofed Client Name',
      scopes: options.scopes ?? ['ludy.read'],
      ...(options.kind ? { kind: options.kind } : {}),
    },
  });

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const admin = <T>(fn: (c: pg.Client) => Promise<T>) => withClient(adminUrl, fn);

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  let grantSeq = 0;
  async function insertGrant(
    orgId: string,
    userId: string,
    opts: {
      kind?: 'company' | 'member';
      scopes?: string[];
      revoked?: boolean;
      expired?: boolean;
      clientId?: string;
      clientName?: string;
    } = {},
  ): Promise<{ id: string; clientId: string; clientName: string }> {
    const id = randomUUID();
    grantSeq += 1;
    const kind = opts.kind ?? 'company';
    const scopes = opts.scopes ?? (kind === 'member' ? ['ludy.member.read'] : ['ludy.read']);
    const clientId = opts.clientId ?? `db-client-${grantSeq}`;
    const clientName = opts.clientName ?? `DB Client ${grantSeq}`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (
           org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id,
           created_at, expires_at, revoked_at, created_by, kind, member_id
         )
         VALUES (
           $1, $2, $3, $4, $5, 'client.example.com', $6::text[], $7,
           ${opts.expired ? "now() - interval '40 days'" : 'clock_timestamp()'},
           ${opts.expired ? "now() - interval '1 day'" : "now() + interval '30 days'"},
           ${opts.revoked ? 'now()' : 'NULL'},
           $3, $8, ${kind === 'member' ? '$3' : 'NULL'}
         )`,
        [orgId, id, userId, clientId, clientName, scopes, `oauth-${id}`, kind],
      ),
    );
    return { id, clientId, clientName };
  }

  const auditRowsForGrant = (orgId: string, grantId: string) =>
    admin(async (c) => {
      const { rows } = await c.query<AuditRow>(
        `SELECT actor_type, actor_id, command, outcome, target_type, target_id, input_sha256, detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND detail ->> 'mcpGrant' = $2
          ORDER BY occurred_at, id`,
        [orgId, grantId],
      );
      return rows;
    });

  const tallyForGrant = (orgId: string, grantId: string) =>
    admin(async (c) => {
      const { rows } = await c.query<{ actor_key: string; command: string; code: string; refusals: number; audited: number }>(
        `SELECT actor_key, command, code, refusals::int, audited::int
           FROM ludy_kernel.refusal_tally
          WHERE org_id = $1 AND actor_key = $2
          ORDER BY command, code`,
        [orgId, `agent:${grantId}`],
      );
      return rows;
    });

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(username) : username;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');
    const pool = createDbPool({ connectionString: appUrl, max: 8 }, dbIds);
    pools.push(pool);
    db = createDb(pool);
    const defs = {
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...socialQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(defs);
    boundedRuntime = new Runtime(db, { manifests: TEST_MANIFESTS, refusalAudit: LIMITS }).register(defs);

    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-entry-audit', subject: key, email: `${key}@mcp-entry-audit.test`, name: null });
    }
    orgA = (await createOrg(runtime, browser(users.ownerA), 'Org A')).orgId;
    orgB = (await createOrg(runtime, browser(users.ownerB), 'Org B')).orgId;
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgA, users.adminA, users.memberA]),
    );
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]));
    connA = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'sandbox', 'acct-mcp-entry', 'Sandbox A', $3)`,
        [orgA, connA, users.ownerA],
      ),
    );
  }, 180_000);

  beforeEach(async () => {
    const left = WINDOW_SECONDS * 1000 - (Date.now() % (WINDOW_SECONDS * 1000));
    if (left < 10_000) await new Promise((resolve) => setTimeout(resolve, left + 500));
  }, 15_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER, search_path, EXECUTE matrix, no-context guard, and argument checks', async () => {
    await admin(async (c) => {
      const { rows: auditLogins, activeAllowed: auditAllowed } = await auditRoleFunctionExecute(c, dbIds, AUDIT_FN, ['crove_app'], 'non_system');
      expect(auditLogins.some((r) => r.rolname === auditAllowed[0] && r.ok), `${auditAllowed[0]} executes mcp_entry_refusal_audit`).toBe(true);
      for (const { rolname, ok, expected } of auditLogins) {
        expect(ok, `${rolname} execute mcp_entry_refusal_audit`).toBe(expected);
      }
      expect((await c.query(`SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS ok`, [AUDIT_FN])).rows[0]?.ok).toBe(false);

      const { rows: checkLogins } = await auditRoleFunctionExecute(c, dbIds, CHECK_FN, ['crove_app'], 'non_system');
      for (const { rolname, ok, expected } of checkLogins) {
        expect(ok, `${rolname} execute mcp_grant_check`).toBe(expected);
      }
      expect((await c.query(`SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS ok`, [CHECK_FN])).rows[0]?.ok).toBe(false);

      const { rows: meta } = await c.query<{ fn: string; definer: boolean; config: string[]; volatile: string }>(
        `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS definer, p.proconfig AS config, p.provolatile::text AS volatile
           FROM pg_proc p
          WHERE p.oid IN ($1::regprocedure, $2::regprocedure)
          ORDER BY 1`,
        [AUDIT_FN, CHECK_FN],
      );
      expect(meta).toEqual([
        { fn: AUDIT_FN, definer: true, config: ['search_path=pg_catalog, pg_temp'], volatile: 'v' },
        { fn: CHECK_FN, definer: true, config: ['search_path=pg_catalog, pg_temp'], volatile: 's' },
      ]);
    });

    const g = await insertGrant(orgA, users.ownerA, { revoked: true });
    await withClient(appUrl, async (app) => {
      // Refuses when called inside a tenant context.
      await app.query('BEGIN');
      try {
        await app.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgA, contextToken(users.ownerA, orgA)]);
        await expect(
          app.query(`SELECT ludy_kernel.mcp_entry_refusal_audit($1::uuid, $2::uuid, $3::uuid, 'kernel.mcp.about', 'MCP_GRANT_REVOKED', 50, 500, 10, 3600)`, [orgA, g.id, users.ownerA]),
        ).rejects.toMatchObject({ code: '42501', message: 'MCP_AUDIT_IN_CONTEXT' });
      } finally {
        await app.query('ROLLBACK');
      }

      // Refuses malformed command names, unapproved codes, and out-of-range tally limits.
      const invalidCases: Array<[unknown[], string]> = [
        [[null, g.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_REVOKED', 50, 500, 10, 3600], 'MCP_INVALID'],
        [[orgA, g.id, users.ownerA, 'BAD COMMAND', 'MCP_GRANT_REVOKED', 50, 500, 10, 3600], 'MCP_INVALID'],
        [[orgA, g.id, users.ownerA, 'singleword', 'MCP_GRANT_REVOKED', 50, 500, 10, 3600], 'MCP_INVALID'],
        [[orgA, g.id, users.ownerA, 'kernel.mcp.about', 'ARBITRARY_CODE', 50, 500, 10, 3600], 'MCP_INVALID'],
        [[orgA, g.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_REVOKED', 0, 500, 0, 3600], 'REFUSAL_TALLY_INVALID'],
        [[orgA, g.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_REVOKED', 50, 1_000_000, 10, 3600], 'REFUSAL_TALLY_INVALID'],
        [[orgA, g.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_REVOKED', 50, 500, 51, 3600], 'REFUSAL_TALLY_INVALID'],
        [[orgA, g.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_REVOKED', 50, 500, 10, 59], 'REFUSAL_TALLY_INVALID'],
        [[orgA, g.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_REVOKED', 50, 500, 10, 86_401], 'REFUSAL_TALLY_INVALID'],
      ];
      for (const [args, expectedMessage] of invalidCases) {
        await expect(
          app.query(`SELECT ludy_kernel.mcp_entry_refusal_audit($1, $2, $3, $4, $5, $6, $7, $8, $9)`, args),
        ).rejects.toMatchObject({ code: '22023', message: expectedMessage });
      }
    });

    // Worker login is refused EXECUTE (least privilege; wake-sweep races stay out of org audit logs).
    await withClient(workerUrl, async (worker) => {
      await expect(
        worker.query(
          `SELECT ludy_kernel.mcp_entry_refusal_audit($1::uuid, $2::uuid, $3::uuid, 'kernel.wake.conversations', 'MCP_GRANT_REVOKED', 50, 500, 10, 3600) AS ok`,
          [orgA, g.id, users.ownerA],
        ),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it('writes zero audit_event and zero refusal_tally rows for unknown, cross-org, cross-user, or state-contradicting claims', async () => {
    const liveCompanyA = await insertGrant(orgA, users.ownerA, { kind: 'company', scopes: ['ludy.read', 'ludy.social.draft'] });
    const liveMemberA = await insertGrant(orgA, users.memberA, { kind: 'member', scopes: ['ludy.read'] });
    const grantB = await insertGrant(orgB, users.ownerB, { kind: 'company', revoked: true });
    const fakeGrantId = randomUUID();

    const auditCount = async (orgId: string) =>
      (await admin((c) => c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.audit_event WHERE org_id = $1`, [orgId]))).rows[0]!.n;
    const tallyCount = async (orgId: string) =>
      (await admin((c) => c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.refusal_tally WHERE org_id = $1`, [orgId]))).rows[0]!.n;

    const beforeAuditA = await auditCount(orgA);
    const beforeAuditB = await auditCount(orgB);
    const beforeTallyA = await tallyCount(orgA);
    const beforeTallyB = await tallyCount(orgB);

    // 1. Runtime probes with unknown grant, wrong org, and wrong user.
    expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(users.ownerA, fakeGrantId), orgId: orgA }))).code).toBe('MCP_GRANT_INVALID');
    expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(users.ownerB, grantB.id), orgId: orgA }))).code).toBe('MCP_GRANT_INVALID');
    expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(users.adminA, liveCompanyA.id), orgId: orgA }))).code).toBe('MCP_GRANT_INVALID');
    expect(
      (await refusal(runtime.execute('social.mcp.draft_create', { body: 'probe', channels: [{ connectionId: connA }] }, { actor: mcpActor(users.ownerA, fakeGrantId, { scopes: ['ludy.read', 'ludy.social.draft'] }), orgId: orgA }))).code,
    ).toBe('MCP_GRANT_INVALID');

    // 2. Direct definer probes with fake grant, cross-org, cross-user, and state-contradicting refusal codes.
    await withClient(appUrl, async (app) => {
      const rejectedCalls: Array<[string, string, string, string, string]> = [
        [orgA, fakeGrantId, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_INVALID'],
        [orgA, grantB.id, users.ownerB, 'kernel.mcp.about', 'MCP_GRANT_REVOKED'],
        [orgB, liveCompanyA.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_INVALID'],
        [orgA, liveCompanyA.id, users.adminA, 'kernel.mcp.about', 'MCP_GRANT_INVALID'],
        // Contradicts monotonic/immutable grant columns:
        [orgA, liveCompanyA.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_REVOKED'],
        [orgA, liveCompanyA.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_EXPIRED'],
        [orgA, liveCompanyA.id, users.ownerA, 'kernel.mcp.about', 'MCP_GRANT_NOT_COMPANY'],
        [orgA, liveCompanyA.id, users.ownerA, 'kernel.mcp.about', 'MCP_MEMBER_GRANTS_OFF'],
        [orgA, liveMemberA.id, users.memberA, 'kernel.mcp.about', 'MCP_GRANT_NOT_MEMBER'],
      ];
      for (const [orgId, grantId, userId, command, code] of rejectedCalls) {
        const { rows } = await app.query<{ ok: boolean }>(
          `SELECT ludy_kernel.mcp_entry_refusal_audit($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, 50, 500, 10, 3600) AS ok`,
          [orgId, grantId, userId, command, code],
        );
        expect(rows, `${command} ${code}`).toEqual([{ ok: false }]);
      }
    });

    expect(await auditCount(orgA)).toBe(beforeAuditA);
    expect(await auditCount(orgB)).toBe(beforeAuditB);
    expect(await tallyCount(orgA)).toBe(beforeTallyA);
    expect(await tallyCount(orgB)).toBe(beforeTallyB);
  });

  it('audits every company read entry refusal code with DB-verified grant metadata and shows it in kernel.audit.list', async () => {
    const revoked = await insertGrant(orgA, users.ownerA, { kind: 'company', revoked: true, clientId: 'real-co-rev', clientName: 'Real Revoked App' });
    const expired = await insertGrant(orgA, users.ownerA, { kind: 'company', expired: true, clientId: 'real-co-exp', clientName: 'Real Expired App' });
    const demoted = await insertGrant(orgA, users.adminA, { kind: 'company', clientId: 'real-co-dem', clientName: 'Real Demoted App' });
    const standingFail = await insertGrant(orgA, users.memberA, { kind: 'company', clientId: 'real-co-inv', clientName: 'Real Invalid App' });
    const wrongKind = await insertGrant(orgA, users.ownerA, { kind: 'member', scopes: ['ludy.read'], clientId: 'real-co-kind', clientName: 'Real Member App' });

    // Demote adminA (trigger revokes their company grants), then restore adminA so later tests keep adminA as admin.
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [orgA, users.adminA]));
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [orgA, users.adminA]));

    const cases: Array<{ grant: { id: string; clientId: string; clientName: string }; userId: string; expectedCode: string; expectedKind: string }> = [
      { grant: revoked, userId: users.ownerA, expectedCode: 'MCP_GRANT_REVOKED', expectedKind: 'company' },
      { grant: expired, userId: users.ownerA, expectedCode: 'MCP_GRANT_EXPIRED', expectedKind: 'company' },
      { grant: demoted, userId: users.adminA, expectedCode: 'MCP_GRANT_REVOKED', expectedKind: 'company' },
      { grant: standingFail, userId: users.memberA, expectedCode: 'MCP_GRANT_INVALID', expectedKind: 'company' },
      { grant: wrongKind, userId: users.ownerA, expectedCode: 'MCP_GRANT_NOT_COMPANY', expectedKind: 'member' },
    ];

    for (const tc of cases) {
      const err = await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(tc.userId, tc.grant.id), orgId: orgA }));
      expect([err.status, err.code], tc.expectedCode).toEqual([401, 'MCP_GRANT_INVALID']);

      const rows = await auditRowsForGrant(orgA, tc.grant.id);
      expect(rows, tc.expectedCode).toHaveLength(1);
      expect(rows[0], tc.expectedCode).toMatchObject({
        actor_type: 'user',
        actor_id: tc.userId,
        command: 'kernel.mcp.about',
        outcome: 'denied',
        target_type: 'agent_grant',
        target_id: tc.grant.id,
        detail: {
          code: tc.expectedCode,
          rule: 'mcp_context',
          mcpCall: true,
          mcpGrant: tc.grant.id,
          // Always from ludy_kernel.agent_grant, never from actor.mcp spoofed values.
          mcpClient: tc.grant.clientId,
          mcpClientName: tc.grant.clientName,
          mcpGrantKind: tc.expectedKind,
        },
      });
      expect(rows[0]!.input_sha256, tc.expectedCode).toMatch(/^k1:[0-9a-f]{64}$/);
      expect(JSON.stringify(rows[0]!.detail)).not.toContain('spoofed-client-id');
      expect(JSON.stringify(rows[0]!.detail)).not.toContain('Spoofed Client Name');
    }

    // Owner's audit log query reads these rows with `via: { kind: 'mcp', clientName }`.
    const log = await runtime.query<{ items: Array<{ command: string; outcome: string; via: { kind: string; clientName: string } | null }> }>(
      'kernel.audit.list',
      { command: 'kernel.mcp.about', outcome: 'denied' },
      { actor: browser(users.ownerA), orgId: orgA },
    );
    const clientNames = new Set(log.items.map((i) => i.via?.clientName));
    for (const tc of cases) {
      expect(clientNames.has(tc.grant.clientName), `audit list contains ${tc.grant.clientName}`).toBe(true);
    }
  });

  it('audits every member read entry refusal code (revoked, expired, switch off, wrong kind, standing invalid)', async () => {
    const revoked = await insertGrant(orgA, users.memberA, { kind: 'member', scopes: ['ludy.read'], revoked: true });
    const expired = await insertGrant(orgA, users.memberA, { kind: 'member', scopes: ['ludy.read'], expired: true });
    const switchOff = await insertGrant(orgA, users.memberA, { kind: 'member', scopes: ['ludy.read'] });
    const wrongKind = await insertGrant(orgA, users.ownerA, { kind: 'company', scopes: ['ludy.read'] });
    const killSwitch = await insertGrant(orgA, users.memberA, { kind: 'member', scopes: ['ludy.read'] });

    expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(users.memberA, revoked.id, { kind: 'member' }), orgId: orgA }))).code).toBe('MCP_GRANT_INVALID');
    expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(users.memberA, expired.id, { kind: 'member' }), orgId: orgA }))).code).toBe('MCP_GRANT_INVALID');
    expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(users.ownerA, wrongKind.id, { kind: 'member' }), orgId: orgA }))).code).toBe('MCP_GRANT_INVALID');

    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = false WHERE org_id = $1`, [orgA]));
    try {
      expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(users.memberA, switchOff.id, { kind: 'member' }), orgId: orgA }))).code).toBe('MCP_GRANT_INVALID');
    } finally {
      await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]));
    }

    await admin((c) => c.query(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'org', '*', $2)`, [orgA, users.ownerA]));
    try {
      expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcpActor(users.memberA, killSwitch.id, { kind: 'member' }), orgId: orgA }))).code).toBe('MCP_GRANT_INVALID');
    } finally {
      await admin((c) => c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = engaged_by WHERE org_id = $1 AND released_at IS NULL`, [orgA]));
    }

    const expected: Array<[string, string, string, string]> = [
      [revoked.id, users.memberA, 'MCP_GRANT_REVOKED', 'member'],
      [expired.id, users.memberA, 'MCP_GRANT_EXPIRED', 'member'],
      [switchOff.id, users.memberA, 'MCP_MEMBER_GRANTS_OFF', 'member'],
      [wrongKind.id, users.ownerA, 'MCP_GRANT_NOT_MEMBER', 'company'],
      [killSwitch.id, users.memberA, 'MCP_GRANT_INVALID', 'member'],
    ];
    for (const [grantId, userId, code, kind] of expected) {
      const rows = await auditRowsForGrant(orgA, grantId);
      expect(rows, code).toHaveLength(1);
      expect(rows[0], code).toMatchObject({
        actor_type: 'user',
        actor_id: userId,
        command: 'kernel.mcp.about',
        outcome: 'denied',
        target_type: 'agent_grant',
        target_id: grantId,
        detail: { code, rule: 'mcp_context', mcpCall: true, mcpGrant: grantId, mcpGrantKind: kind },
      });
    }
  });

  it('audits every draft entry refusal code (scope, revoked, expired, invalid, wrong kind, member grant, and guard codes)', async () => {
    const draftInput = { body: 'secret draft body should never appear in audit', channels: [{ connectionId: connA }] };
    const missingScope = await insertGrant(orgA, users.ownerA, { kind: 'company', scopes: ['ludy.read'] });
    const revoked = await insertGrant(orgA, users.ownerA, { kind: 'company', scopes: ['ludy.read', 'ludy.social.draft'], revoked: true });
    const expired = await insertGrant(orgA, users.ownerA, { kind: 'company', scopes: ['ludy.read', 'ludy.social.draft'], expired: true });
    const standingFail = await insertGrant(orgA, users.memberA, { kind: 'company', scopes: ['ludy.read', 'ludy.social.draft'] });
    const wrongKind = await insertGrant(orgA, users.ownerA, { kind: 'member', scopes: ['ludy.read'] });
    const memberDraftAttempt = await insertGrant(orgA, users.memberA, { kind: 'member', scopes: ['ludy.member.read'] });

    const scopeErr = await refusal(
      runtime.execute('social.mcp.draft_create', draftInput, {
        actor: mcpActor(users.ownerA, missingScope.id, { scopes: ['ludy.read', 'ludy.social.draft'] }),
        orgId: orgA,
      }),
    );
    expect([scopeErr.status, scopeErr.code, scopeErr.details]).toEqual([403, 'FORBIDDEN', { rule: 'mcp_scope' }]);

    expect(
      (await refusal(runtime.execute('social.mcp.draft_create', draftInput, { actor: mcpActor(users.ownerA, revoked.id, { scopes: ['ludy.read', 'ludy.social.draft'] }), orgId: orgA }))).code,
    ).toBe('MCP_GRANT_INVALID');
    expect(
      (await refusal(runtime.execute('social.mcp.draft_create', draftInput, { actor: mcpActor(users.ownerA, expired.id, { scopes: ['ludy.read', 'ludy.social.draft'] }), orgId: orgA }))).code,
    ).toBe('MCP_GRANT_INVALID');
    expect(
      (await refusal(runtime.execute('social.mcp.draft_create', draftInput, { actor: mcpActor(users.memberA, standingFail.id, { scopes: ['ludy.read', 'ludy.social.draft'] }), orgId: orgA }))).code,
    ).toBe('MCP_GRANT_INVALID');
    expect(
      (await refusal(runtime.execute('social.mcp.draft_create', draftInput, { actor: mcpActor(users.ownerA, wrongKind.id, { scopes: ['ludy.read', 'ludy.social.draft'] }), orgId: orgA }))).code,
    ).toBe('MCP_GRANT_INVALID');
    expect(
      (
        await refusal(
          runtime.execute('social.mcp.draft_create', draftInput, {
            actor: mcpActor(users.memberA, memberDraftAttempt.id, { kind: 'member', scopes: ['ludy.read', 'ludy.social.draft'] }),
            orgId: orgA,
          }),
        )
      ).code,
    ).toBe('FORBIDDEN');

    const cases: Array<[string, string, string, string, string]> = [
      [missingScope.id, users.ownerA, 'MCP_GRANT_SCOPE', 'mcp_scope', 'company'],
      [revoked.id, users.ownerA, 'MCP_GRANT_REVOKED', 'mcp_context', 'company'],
      [expired.id, users.ownerA, 'MCP_GRANT_EXPIRED', 'mcp_context', 'company'],
      [standingFail.id, users.memberA, 'MCP_GRANT_INVALID', 'mcp_context', 'company'],
      [wrongKind.id, users.ownerA, 'MCP_GRANT_NOT_COMPANY', 'mcp_context', 'member'],
      [memberDraftAttempt.id, users.memberA, 'MCP_GRANT_SCOPE', 'mcp_scope', 'member'],
    ];
    for (const [grantId, userId, code, rule, kind] of cases) {
      const rows = await auditRowsForGrant(orgA, grantId);
      expect(rows, code).toHaveLength(1);
      expect(rows[0], code).toMatchObject({
        actor_type: 'user',
        actor_id: userId,
        command: 'social.mcp.draft_create',
        outcome: 'denied',
        target_type: 'agent_grant',
        target_id: grantId,
        detail: { code, rule, mcpCall: true, mcpGrant: grantId, mcpGrantKind: kind },
      });
      // No draft body or input content leaks into audit_event.detail.
      expect(JSON.stringify(rows[0]!.detail)).not.toContain('secret draft body');
    }

    // Remaining MCP_* guard codes supported by the definer.
    const guardGrant = await insertGrant(orgA, users.ownerA, { kind: 'company', scopes: ['ludy.read', 'ludy.social.draft'] });
    await withClient(appUrl, async (app) => {
      for (const code of ['MCP_WRITE_READ_ONLY', 'MCP_CONTEXT_READ_ONLY', 'MCP_CONTEXT_API_ONLY', 'MCP_CONTEXT_WORKER_ONLY'] as const) {
        const { rows } = await app.query<{ ok: boolean }>(
          `SELECT ludy_kernel.mcp_entry_refusal_audit($1::uuid, $2::uuid, $3::uuid, 'social.mcp.draft_create', $4::text, 50, 500, 10, 3600) AS ok`,
          [orgA, guardGrant.id, users.ownerA, code],
        );
        expect(rows, code).toEqual([{ ok: true }]);
      }
    });
    const guardRows = await auditRowsForGrant(orgA, guardGrant.id);
    expect(guardRows.map((r) => r.detail.code)).toEqual(['MCP_WRITE_READ_ONLY', 'MCP_CONTEXT_READ_ONLY', 'MCP_CONTEXT_API_ONLY', 'MCP_CONTEXT_WORKER_ONLY']);
  });

  it('bounds audit_event writes through refusal_tally (per-actor, per-org, reserve, first-seen, and next window)', async () => {
    const owner = await upsertIdentity(db, { issuer: 'mcp-entry-bound', subject: randomUUID(), email: `bound-${randomUUID().slice(0, 8)}@mcp-entry-audit.test`, name: null });
    const { orgId: boundOrg } = await createOrg(boundedRuntime, browser(owner), 'Bounded Org');
    const grant1 = await insertGrant(boundOrg, owner, { kind: 'company', scopes: ['ludy.read', 'ludy.social.draft'], revoked: true });
    const grant2 = await insertGrant(boundOrg, owner, { kind: 'company', scopes: ['ludy.read', 'ludy.social.draft'], revoked: true });

    // Flood 7 calls on grant1: perActor=3 caps audit_event at 3 while refusal_tally counts all 7.
    for (let i = 0; i < 7; i++) {
      await refusal(boundedRuntime.query('kernel.mcp.about', {}, { actor: mcpActor(owner, grant1.id), orgId: boundOrg }));
    }
    expect(await auditRowsForGrant(boundOrg, grant1.id)).toHaveLength(3);
    expect(await tallyForGrant(boundOrg, grant1.id)).toEqual([
      { actor_key: `agent:${grant1.id}`, command: 'kernel.mcp.about', code: 'MCP_GRANT_REVOKED', refusals: 7, audited: 3 },
    ]);

    // A new (command, code) pair on grant1 past perActor still gets its first row (NOT v_seen), then stops.
    const draftInput = { body: 'x', channels: [{ connectionId: randomUUID() }] };
    for (let i = 0; i < 3; i++) {
      await refusal(
        boundedRuntime.execute('social.mcp.draft_create', draftInput, {
          actor: mcpActor(owner, grant1.id, { scopes: ['ludy.read', 'ludy.social.draft'] }),
          orgId: boundOrg,
        }),
      );
    }
    expect(await auditRowsForGrant(boundOrg, grant1.id)).toHaveLength(4);
    expect(await tallyForGrant(boundOrg, grant1.id)).toEqual([
      { actor_key: `agent:${grant1.id}`, command: 'kernel.mcp.about', code: 'MCP_GRANT_REVOKED', refusals: 7, audited: 3 },
      { actor_key: `agent:${grant1.id}`, command: 'social.mcp.draft_create', code: 'MCP_GRANT_REVOKED', refusals: 3, audited: 1 },
    ]);

    // Org budget (perOrg=5) is already exhausted by grant1 (10 refusals). grant2 still gets its per-actor reserve (2)
    // independently of NOT v_seen, then subsequent identical refusals are only counted.
    for (let i = 0; i < 4; i++) {
      await refusal(boundedRuntime.query('kernel.mcp.about', {}, { actor: mcpActor(owner, grant2.id), orgId: boundOrg }));
    }
    expect(await auditRowsForGrant(boundOrg, grant2.id)).toHaveLength(2);
    expect(await tallyForGrant(boundOrg, grant2.id)).toEqual([
      { actor_key: `agent:${grant2.id}`, command: 'kernel.mcp.about', code: 'MCP_GRANT_REVOKED', refusals: 4, audited: 2 },
    ]);

    // Moving the tally rows to the previous window resets the budget for the current window.
    await admin((c) => c.query(`UPDATE ludy_kernel.refusal_tally SET window_start = window_start - interval '1 hour' WHERE org_id = $1`, [boundOrg]));
    await refusal(boundedRuntime.query('kernel.mcp.about', {}, { actor: mcpActor(owner, grant2.id), orgId: boundOrg }));
    expect(await auditRowsForGrant(boundOrg, grant2.id)).toHaveLength(3);
  });
});
