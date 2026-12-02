// SPDX-License-Identifier: AGPL-3.0-only
// Security properties of calendar credential reseal (#2134, #776, ADR-0025) on a real PostgreSQL 17:
// - calendar_credential_usable(uuid, uuid) is internal-only (no EXECUTE for PUBLIC or any non-owner role);
// - calendar_credential_reseal_due and calendar_credential_key_counts execute for the worker login alone,
//   require SESSION_USER in ludy_worker, refuse any sealed org/actor context, pin search_path = pg_catalog, pg_temp,
//   and run as SECURITY DEFINER with zero table privileges on ludy_kernel.calendar_credential;
// - kernel.calendar.reseal is system-only (API login and user actors refused), org-isolated, and a compare-and-swap on
//   (fromKeyId, fromEnvelopeSha256) that never rotates under the same key, never reseals expired or owner-left active
//   connections, reseals disconnecting connections without mutating calendar_connection.updated_at, and logs key ids
//   only (never tokens or envelopes).
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md). Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type SealedCalendarCredential } from '@ludy/kernel';
import { calendarBinding } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import {
  auditRoleFunctionExecute,
  auditRoleTablePrivileges,
  createDbClient,
  createDbPool,
  rawQuery,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = JSON.stringify({ accessToken: 'ya29.cal-reseal-access', refreshToken: '1//cal-reseal-refresh' });

const STACK_ROLES = [
  'ludy_app',
  'ludy_worker',
  'ludy_tenant',
  'ludy_prober',
  'ludy_reporter',
  'ludy_auth_reader',
  'ludy_definer_tenant',
  'ludy_definer_einvoice',
] as const;

const WORKER_DEFINERS = [
  'calendar_credential_reseal_due(text,integer,timestamp with time zone,uuid)',
  'calendar_credential_key_counts()',
] as const;
const ALL_DEFINERS = ['calendar_credential_usable(uuid,uuid)', ...WORKER_DEFINERS] as const;

suite('calendar credential reseal invariants on PostgreSQL (#2134)', () => {
  const dbName = `ludy_test_cal_reseal_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;
  let appDb: Db;
  const oldKey = parseVaultKey(randomBytes(32).toString('base64'));
  const newKey = parseVaultKey(randomBytes(32).toString('base64'));
  const oldVault = new CredentialVault([oldKey]);
  const rotatedVault = new CredentialVault([newKey, oldKey]);
  const newVault = new CredentialVault([newKey]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'kernel.calendar.reseal' };

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@cal-reseal-inv.test`,
      name: null,
    });

  async function orgWith(roles: Array<'admin' | 'member' | 'viewer'>) {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const others: string[] = [];
    for (const role of roles) {
      const id = await person(role);
      await withAdmin((c) =>
        c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, id, role]),
      );
      others.push(id);
    }
    return { orgId, owner, others };
  }

  async function connect(orgId: string, userId: string, secret = SECRET, account = `acct-${randomUUID().slice(0, 8)}@gmail.test`) {
    const sealed = oldVault.seal(secret, calendarBinding(orgId, 'google', account));
    const done = await api.execute<{ connectionId: string }>(
      'kernel.calendar.connect',
      {
        provider: 'google',
        externalAccount: account,
        displayName: account,
        scopes: ['https://www.googleapis.com/auth/calendar.freebusy'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(userId), orgId },
    );
    return { connectionId: done.connectionId, account };
  }

  async function asAppUserSql<T extends pg.QueryResultRow>(
    userId: string,
    orgId: string,
    text: string,
    values: unknown[],
  ): Promise<pg.QueryResult<T>> {
    const client = createDbClient({ connectionString: urlFor('ludy_app', 'test-app-pw') }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      return await client.query<T>(text, values);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  }

  async function asWorkerSystemSql<T extends pg.QueryResultRow>(
    orgId: string,
    text: string,
    values: unknown[],
  ): Promise<pg.QueryResult<T>> {
    const client = createDbClient({ connectionString: urlFor('ludy_worker', 'test-worker-pw') }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      return await client.query<T>(text, values);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  }

  const sealedOf = (orgId: string, connectionId: string) =>
    worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId }, { actor: system, orgId });

  const keyRowOf = (orgId: string, connectionId: string) =>
    withAdmin(async (c) =>
      (
        await c.query<{ key_id: string; envelope: Buffer }>(
          'SELECT key_id, envelope FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2',
          [orgId, connectionId],
        )
      ).rows[0],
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    appDb = createDb(appPool);
    const defs = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER, search_path, PUBLIC revocation, least-privilege EXECUTE grants, and zero table privileges', async () => {
    await withAdmin(async (c) => {
      const expectedStackRoles = STACK_ROLES.map((r) => (dbIds ? dbIds.roleName(r) : r));
      const expectedWorkerRole = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
      const kernelSchema = dbIds ? dbIds.schema('kernel') : 'ludy_kernel';

      const rows = (
        await rawQuery<{ sig: string; secdef: boolean; config: string[] | null; public_execute: boolean }>(
          c,
          `SELECT p.oid::pg_catalog.regprocedure::text AS sig, p.prosecdef AS secdef, p.proconfig AS config,
                  COALESCE(bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE'), false) AS public_execute
             FROM pg_catalog.pg_proc p
             LEFT JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a ON true
            WHERE p.pronamespace = $1::regnamespace AND p.proname = ANY($2::text[])
            GROUP BY p.oid ORDER BY 1`,
          [kernelSchema, ALL_DEFINERS.map((d) => d.slice(0, d.indexOf('(')))],
        )
      ).rows;
      const stripSchema = (qualified: string) => (qualified.startsWith(`${kernelSchema}.`) ? qualified.slice(kernelSchema.length + 1) : qualified);
      expect(rows.map((r) => stripSchema(r.sig)).sort()).toEqual([...ALL_DEFINERS].sort());

      for (const row of rows) {
        const sig = stripSchema(row.sig);
        const activeFn = `${kernelSchema}.${sig}`;
        const isWorkerDefiner = (WORKER_DEFINERS as readonly string[]).includes(sig);
        expect(row.secdef, sig).toBe(true);
        expect(row.config, sig).toEqual(['search_path=pg_catalog, pg_temp']);
        expect(row.public_execute, sig).toBe(false);

        const execAudit = await auditRoleFunctionExecute(c, dbIds, `ludy_kernel.${sig}`, isWorkerDefiner ? ['ludy_worker'] : [], 'non_system');
        expect(execAudit.rows.length, sig).toBeGreaterThan(0);
        const auditedExecRoles = new Set(execAudit.rows.map((r) => r.rolname));
        for (const role of expectedStackRoles) {
          expect(auditedExecRoles.has(role), `${sig} audit covers ${role}`).toBe(true);
        }
        expect(execAudit.activeAllowed, sig).toEqual(isWorkerDefiner ? [expectedWorkerRole] : []);
        expect(execAudit.rows.filter((r) => r.ok !== r.expected), sig).toEqual([]);

        const publicExec = (
          await rawQuery<{ ok: boolean }>(c, `SELECT pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS ok`, [activeFn])
        ).rows[0]?.ok;
        expect(publicExec, `${sig} PUBLIC EXECUTE`).toBe(false);

        const acl = (
          await rawQuery<{ grantee: string; grantable: boolean }>(
            c,
            `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee, a.is_grantable AS grantable
               FROM pg_catalog.pg_proc p
               CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
               LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
              WHERE p.oid = $1::regprocedure
                AND a.privilege_type = 'EXECUTE'
                AND a.grantee <> p.proowner
              ORDER BY 1`,
            [activeFn],
          )
        ).rows;
        expect(acl, `${sig} ACL`).toEqual(isWorkerDefiner ? [{ grantee: expectedWorkerRole, grantable: false }] : []);
      }

      const tablePrivs = await auditRoleTablePrivileges(
        c,
        dbIds,
        'ludy_kernel.calendar_credential',
        ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
        'non_system',
      );
      expect(tablePrivs.length).toBeGreaterThan(0);
      expect(tablePrivs.filter((r) => r.ok)).toEqual([]);
    });
  });

  it('enforces worker session checks and refuses sealed contexts on calendar_credential_reseal_due and calendar_credential_key_counts', async () => {
    const { orgId, owner } = await orgWith([]);
    // Non-worker login role is denied by EXECUTE grants.
    await expect(
      appPool.query("SELECT * FROM ludy_kernel.calendar_credential_reseal_due('k1-0000000000000000', 10, NULL, NULL)"),
    ).rejects.toThrow(/permission denied/);
    await expect(appPool.query('SELECT * FROM ludy_kernel.calendar_credential_key_counts()')).rejects.toThrow(/permission denied/);
    await expect(
      asAppUserSql(owner, orgId, "SELECT * FROM ludy_kernel.calendar_credential_reseal_due('k1-0000000000000000', 10, NULL, NULL)", []),
    ).rejects.toThrow(/permission denied/);
    await expect(asAppUserSql(owner, orgId, 'SELECT * FROM ludy_kernel.calendar_credential_key_counts()', [])).rejects.toThrow(/permission denied/);

    // Even if a non-worker role somehow gained EXECUTE, SESSION_USER check refuses inside the definer.
    const appRole = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    for (const call of [
      "SELECT * FROM ludy_kernel.calendar_credential_reseal_due('k1-0000000000000000', 10, NULL, NULL)",
      'SELECT * FROM ludy_kernel.calendar_credential_key_counts()',
    ]) {
      const client = createDbClient({ connectionString: adminUrl }, dbIds);
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(`GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_credential_reseal_due(text, integer, timestamptz, uuid) TO ${pg.escapeIdentifier(appRole)}`);
        await client.query(`GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_credential_key_counts() TO ${pg.escapeIdentifier(appRole)}`);
        await client.query(`SET LOCAL SESSION AUTHORIZATION ${pg.escapeIdentifier(appRole)}`);
        await expect(client.query(call)).rejects.toMatchObject({ code: '42501', message: 'CALENDAR_CREDENTIAL_WORKER_ONLY' });
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await client.end();
      }
    }

    // Worker login inside a sealed system context is refused by the no-context guard.
    await expect(
      asWorkerSystemSql(orgId, "SELECT * FROM ludy_kernel.calendar_credential_reseal_due('k1-0000000000000000', 10, NULL, NULL)", []),
    ).rejects.toMatchObject({ code: '42501', message: 'CALENDAR_CREDENTIAL_NO_CONTEXT_ALLOWED' });
    await expect(asWorkerSystemSql(orgId, 'SELECT * FROM ludy_kernel.calendar_credential_key_counts()', [])).rejects.toMatchObject({
      code: '42501',
      message: 'CALENDAR_CREDENTIAL_NO_CONTEXT_ALLOWED',
    });

    // Worker login outside any context succeeds.
    await expect(workerPool.query('SELECT * FROM ludy_kernel.calendar_credential_key_counts()')).resolves.toBeDefined();
  });

  it('keeps kernel.calendar.reseal system-only, org-isolated, compare-and-swap, and free of secrets in audit logs', async () => {
    const a = await orgWith(['member']);
    const b = await orgWith([]);
    const memberA = a.others[0] as string;
    const c = await connect(a.orgId, memberA);
    const sealed = await sealedOf(a.orgId, c.connectionId);
    const readSha = createHash('sha256').update(Buffer.from(sealed.envelope, 'base64')).digest('hex');
    const next = rotatedVault.seal(SECRET, calendarBinding(a.orgId, 'google', c.account));
    const credNext = { keyId: next.keyId, envelope: next.envelope.toString('base64') };

    // API login (user actor or system actor) and worker login with a user actor are refused.
    await expect(
      api.execute('kernel.calendar.reseal', { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: readSha, credential: credNext }, { actor: asUser(memberA), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      api.execute('kernel.calendar.reseal', { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: readSha, credential: credNext }, { actor: system, orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      worker.execute('kernel.calendar.reseal', { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: readSha, credential: credNext }, { actor: asUser(memberA), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org call returns resealed: false and leaves org A untouched.
    expect(
      await worker.execute('kernel.calendar.reseal', { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: readSha, credential: credNext }, { actor: system, orgId: b.orgId }),
    ).toEqual({ connectionId: c.connectionId, resealed: false });

    // Stale key id, stale envelope sha256, or same key id returns resealed: false and changes nothing.
    expect(
      await worker.execute('kernel.calendar.reseal', { connectionId: c.connectionId, fromKeyId: newKey.id, fromEnvelopeSha256: readSha, credential: credNext }, { actor: system, orgId: a.orgId }),
    ).toEqual({ connectionId: c.connectionId, resealed: false });
    expect(
      await worker.execute('kernel.calendar.reseal', { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: '0'.repeat(64), credential: credNext }, { actor: system, orgId: a.orgId }),
    ).toEqual({ connectionId: c.connectionId, resealed: false });
    const sameKeySealed = oldVault.seal(SECRET, calendarBinding(a.orgId, 'google', c.account));
    expect(
      await worker.execute(
        'kernel.calendar.reseal',
        { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: readSha, credential: { keyId: sameKeySealed.keyId, envelope: sameKeySealed.envelope.toString('base64') } },
        { actor: system, orgId: a.orgId },
      ),
    ).toEqual({ connectionId: c.connectionId, resealed: false });
    expect((await keyRowOf(a.orgId, c.connectionId))?.key_id).toBe(oldKey.id);

    // Matching compare-and-swap reseals once without touching calendar_connection.updated_at.
    const updatedBefore = await withAdmin(async (cl) =>
      (await cl.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [a.orgId, c.connectionId])).rows[0]?.updated_at,
    );
    expect(
      await worker.execute('kernel.calendar.reseal', { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: readSha, credential: credNext }, { actor: system, orgId: a.orgId }),
    ).toEqual({ connectionId: c.connectionId, resealed: true });
    expect((await keyRowOf(a.orgId, c.connectionId))?.key_id).toBe(newKey.id);
    const updatedAfter = await withAdmin(async (cl) =>
      (await cl.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [a.orgId, c.connectionId])).rows[0]?.updated_at,
    );
    expect(updatedAfter).toEqual(updatedBefore);

    // Replaying the old read does nothing.
    expect(
      await worker.execute('kernel.calendar.reseal', { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: readSha, credential: credNext }, { actor: system, orgId: a.orgId }),
    ).toEqual({ connectionId: c.connectionId, resealed: false });

    // Opens with newVault alone; audit trail records key ids only, never tokens or envelopes.
    const reopened = await sealedOf(a.orgId, c.connectionId);
    expect(newVault.open({ keyId: reopened.keyId, envelope: Buffer.from(reopened.envelope, 'base64') }, calendarBinding(a.orgId, 'google', c.account))).toBe(SECRET);
    const audits = await withAdmin(async (cl) =>
      (await cl.query<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.calendar.reseal'", [a.orgId])).rows,
    );
    const resealedAudits = audits.filter((row) => 'key_id' in row.detail);
    expect(resealedAudits).toHaveLength(1);
    expect(resealedAudits[0]?.detail).toMatchObject({ connection_id: c.connectionId, provider: 'google', from_key_id: oldKey.id, key_id: newKey.id });
    expect(JSON.stringify(audits)).not.toMatch(/cal-reseal-access|cal-reseal-refresh|envelope/);
  });

  it('refuses owner-left, viewer-demoted, disabled, and expired active connections while admitting disconnecting ones', async () => {
    const o = await orgWith(['member', 'member', 'member', 'member']);
    const [left, demoted, disabled, disconnecting] = o.others as [string, string, string, string];
    const cLeft = await connect(o.orgId, left);
    const cDemoted = await connect(o.orgId, demoted);
    const cDisabled = await connect(o.orgId, disabled);
    const cDisconnecting = await connect(o.orgId, disconnecting);
    await api.execute('kernel.calendar.disconnect', { connectionId: cDisconnecting.connectionId }, { actor: asUser(disconnecting), orgId: o.orgId });

    // Even if the disconnecting owner then leaves, the disconnecting credential stays usable until finish_disconnect.
    await withAdmin(async (cl) => {
      await cl.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = ANY($2::uuid[])', [o.orgId, [left, disconnecting]]);
      await cl.query("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [o.orgId, demoted]);
      await cl.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [disabled]);
    });

    const due = await workerPool.query<{ connection_id: string }>(
      'SELECT connection_id FROM ludy_kernel.calendar_credential_reseal_due($1, 1000, NULL, NULL) WHERE org_id = $2',
      [newKey.id, o.orgId],
    );
    expect(due.rows.map((r) => r.connection_id)).toEqual([cDisconnecting.connectionId]);

    // Active connections of left/demoted/disabled members are refused by kernel.calendar.reseal (via calendar_credential_get).
    for (const c of [cLeft, cDemoted, cDisabled]) {
      const row = await keyRowOf(o.orgId, c.connectionId);
      const sha = createHash('sha256').update(row!.envelope).digest('hex');
      const next = rotatedVault.seal(SECRET, calendarBinding(o.orgId, 'google', c.account));
      await expect(
        worker.execute(
          'kernel.calendar.reseal',
          { connectionId: c.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: sha, credential: { keyId: next.keyId, envelope: next.envelope.toString('base64') } },
          { actor: system, orgId: o.orgId },
        ),
      ).rejects.toMatchObject({ code: 'CALENDAR_OWNER_LEFT' });
      expect((await keyRowOf(o.orgId, c.connectionId))?.key_id).toBe(oldKey.id);
    }

    // Disconnecting connection reseals cleanly without mutating updated_at.
    const discBefore = await withAdmin(async (cl) =>
      (await cl.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [o.orgId, cDisconnecting.connectionId])).rows[0]?.updated_at,
    );
    const discSealed = await sealedOf(o.orgId, cDisconnecting.connectionId);
    const discSha = createHash('sha256').update(Buffer.from(discSealed.envelope, 'base64')).digest('hex');
    const discNext = rotatedVault.seal(SECRET, calendarBinding(o.orgId, 'google', cDisconnecting.account));
    expect(
      await worker.execute(
        'kernel.calendar.reseal',
        { connectionId: cDisconnecting.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: discSha, credential: { keyId: discNext.keyId, envelope: discNext.envelope.toString('base64') } },
        { actor: system, orgId: o.orgId },
      ),
    ).toEqual({ connectionId: cDisconnecting.connectionId, resealed: true });
    expect((await keyRowOf(o.orgId, cDisconnecting.connectionId))?.key_id).toBe(newKey.id);
    const discAfter = await withAdmin(async (cl) =>
      (await cl.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [o.orgId, cDisconnecting.connectionId])).rows[0]?.updated_at,
    );
    expect(discAfter).toEqual(discBefore);

    // An expired connection (even if a credential row were left) returns resealed: false and is counted as inactive.
    const active = await connect(o.orgId, o.owner);
    await withAdmin((cl) => cl.query("UPDATE ludy_kernel.calendar_connection SET status = 'expired' WHERE org_id = $1 AND id = $2", [o.orgId, active.connectionId]));
    const expRow = await keyRowOf(o.orgId, active.connectionId);
    const expSha = createHash('sha256').update(expRow!.envelope).digest('hex');
    const expNext = rotatedVault.seal(SECRET, calendarBinding(o.orgId, 'google', active.account));
    expect(
      await worker.execute(
        'kernel.calendar.reseal',
        { connectionId: active.connectionId, fromKeyId: oldKey.id, fromEnvelopeSha256: expSha, credential: { keyId: expNext.keyId, envelope: expNext.envelope.toString('base64') } },
        { actor: system, orgId: o.orgId },
      ),
    ).toEqual({ connectionId: active.connectionId, resealed: false });

    const counts = await workerPool.query<{ key_id: string; active: string; inactive: string }>('SELECT key_id, active, inactive FROM ludy_kernel.calendar_credential_key_counts()');
    const byKey = new Map(counts.rows.map((r) => [r.key_id, { active: Number(r.active), inactive: Number(r.inactive) }]));
    expect(byKey.get(oldKey.id)?.active ?? 0).toBe(0);
    expect(byKey.get(oldKey.id)?.inactive ?? 0).toBeGreaterThanOrEqual(4);
    expect(byKey.get(newKey.id)?.active ?? 0).toBeGreaterThanOrEqual(1);
  });
});
