// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants of CRM BYO enrichment connector secret definers and worker-only key-rotation helpers (#9548):
// - EXECUTE matrix: reseal helpers (reseal_due, key_counts, reseal_get, reseal) are executable solely by ludy_worker;
//   put/get/drop are restricted strictly to ludy_app and never granted to ludy_worker, ludy_tenant, ludy_definer_tenant, or PUBLIC;
// - Runtime role guard: all seven definers are SECURITY DEFINER with search_path = pg_catalog, pg_temp; calling reseal helpers
//   from ludy_app or tenant roles fails, and put/drop refuse plain members or viewers inside an org;
// - Worker reseal CAS guard: enrichment_connector_secret_reseal refuses mismatched from_key_id, stale from_sha256, or same-key rewrites.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { ENRICHMENT_CONNECTOR_BINDING_PROVIDER } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const WORKER_ONLY_RESEAL_FNS = [
  'ludy_crm.enrichment_connector_secret_reseal_due(text, integer, timestamp with time zone, uuid)',
  'ludy_crm.enrichment_connector_secret_key_counts()',
  'ludy_crm.enrichment_connector_secret_reseal_get(uuid, uuid)',
  'ludy_crm.enrichment_connector_secret_reseal(uuid, uuid, text, text, text, bytea)',
] as const;

const APP_SECRET_FNS = [
  'ludy_crm.enrichment_connector_secret_put(uuid, text, bytea)',
  'ludy_crm.enrichment_connector_secret_get(uuid)',
  'ludy_crm.enrichment_connector_secret_drop(uuid)',
] as const;

suite('CRM BYO enrichment connector secret definer security invariants (#9548)', () => {
  const dbName = `ludy_test_crm_secret_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;

  const keyA = parseVaultKey(randomBytes(32).toString('base64'));
  const keyB = parseVaultKey(randomBytes(32).toString('base64'));
  const vaultA = new CredentialVault([keyA]);
  const vaultB = new CredentialVault([keyB]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function withRole<T>(role: 'ludy_app' | 'ludy_worker', fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(role) : role;
    u.password = role === 'ludy_app' ? 'test-app-pw' : 'test-worker-pw';
    const client = createDbClient({ connectionString: u.toString() }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string): Promise<string> {
    return upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@crm-secret-inv.test`,
      name: null,
    });
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    appDb = createDb(appPool);
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: crmCommands, queries: crmQueries });
  });

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER search_path and strict EXECUTE grants for all seven secret definers', async () => {
    const allFns = [...APP_SECRET_FNS, ...WORKER_ONLY_RESEAL_FNS];
    const meta = await admin((c) =>
      c.query<{ fn: string; prosecdef: boolean; proconfig: string[] | null; pub_exec: boolean }>(
        `SELECT f AS fn,
                p.prosecdef,
                p.proconfig,
                has_function_privilege('public', f::regprocedure, 'EXECUTE') AS pub_exec
         FROM unnest($1::text[]) f
         JOIN pg_catalog.pg_proc p ON p.oid = f::regprocedure
         ORDER BY 1`,
        [allFns],
      ),
    );
    expect(meta.rows).toHaveLength(allFns.length);
    for (const row of meta.rows) {
      expect(row.prosecdef, row.fn).toBe(true);
      expect(row.proconfig, row.fn).toEqual(['search_path=pg_catalog, pg_temp']);
      expect(row.pub_exec, `${row.fn} PUBLIC`).toBe(false);
    }

    const { rows: privs } = await admin((c) =>
      c.query<{ fn: string; role: string }>(
        `SELECT f AS fn, r AS role
         FROM unnest($1::text[]) f,
              unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader']) r
         WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE')
         ORDER BY 1, 2`,
        [allFns],
      ),
    );
    expect(privs).toEqual([
      { fn: 'ludy_crm.enrichment_connector_secret_drop(uuid)', role: 'ludy_app' },
      { fn: 'ludy_crm.enrichment_connector_secret_get(uuid)', role: 'ludy_app' },
      { fn: 'ludy_crm.enrichment_connector_secret_put(uuid, text, bytea)', role: 'ludy_app' },
      { fn: 'ludy_crm.enrichment_connector_secret_key_counts()', role: 'ludy_worker' },
      { fn: 'ludy_crm.enrichment_connector_secret_reseal(uuid, uuid, text, text, text, bytea)', role: 'ludy_worker' },
      { fn: 'ludy_crm.enrichment_connector_secret_reseal_due(text, integer, timestamp with time zone, uuid)', role: 'ludy_worker' },
      { fn: 'ludy_crm.enrichment_connector_secret_reseal_get(uuid, uuid)', role: 'ludy_worker' },
    ]);
  });

  it('refuses ludy_app and non-admin member calls on worker reseal helpers and admin secret mutations', async () => {
    const owner = await person('owner');
    const member = await person('member');
    const { orgId } = await createOrg(api, asUser(owner), `SecInv ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, member, 'member']),
    );

    const connectorId = randomUUID();
    const sealedA = vaultA.seal('secret-inv-token', {
      orgId,
      provider: ENRICHMENT_CONNECTOR_BINDING_PROVIDER,
      externalAccountId: connectorId,
    });
    await api.execute(
      'crm.enrichment.connector.upsert',
      {
        id: connectorId,
        preset: 'generic_https_json',
        name: 'Invariant Partner',
        endpointUrl: 'https://api.example.com/enrich',
        authMode: 'bearer',
        enabled: true,
        sealedCredential: {
          keyId: sealedA.keyId,
          envelope: sealedA.envelope.toString('base64'),
          maskedKeySuffix: '••••oken',
        },
      },
      { actor: asUser(owner), orgId },
    );

    await withRole('ludy_app', async (c) => {
      await expect(c.query('SELECT * FROM ludy_crm.enrichment_connector_secret_key_counts()')).rejects.toThrow(/permission denied/);
      await expect(
        c.query('SELECT * FROM ludy_crm.enrichment_connector_secret_reseal_due($1, 10, NULL, NULL)', [keyB.id]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        c.query('SELECT * FROM ludy_crm.enrichment_connector_secret_reseal_get($1, $2)', [orgId, connectorId]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        c.query('SELECT ludy_crm.enrichment_connector_secret_reseal($1, $2, $3, $4, $5, $6)', [
          orgId,
          connectorId,
          keyA.id,
          'a'.repeat(64),
          keyB.id,
          Buffer.from([1]),
        ]),
      ).rejects.toThrow(/permission denied/);

      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(member, orgId)]);
        await expect(
          c.query('SELECT ludy_crm.enrichment_connector_secret_put($1::uuid, $2, $3::bytea)', [connectorId, keyA.id, Buffer.from([1])]),
        ).rejects.toThrow('CREDENTIAL_FORBIDDEN');
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }

      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(member, orgId)]);
        await expect(c.query('SELECT ludy_crm.enrichment_connector_secret_drop($1::uuid)', [connectorId])).rejects.toThrow(
          'CREDENTIAL_FORBIDDEN',
        );
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    });
  });

  it('rejects stale CAS sha256/key_id rewrites on enrichment_connector_secret_reseal while allowing exact-match worker CAS', async () => {
    const owner = await person('cas-owner');
    const { orgId } = await createOrg(api, asUser(owner), `CasInv ${randomUUID().slice(0, 6)}`);
    const connectorId = randomUUID();
    const binding = { orgId, provider: ENRICHMENT_CONNECTOR_BINDING_PROVIDER, externalAccountId: connectorId };
    const sealedA = vaultA.seal('cas-secret-token', binding);
    const sealedB = vaultB.seal('cas-secret-token', binding);

    await api.execute(
      'crm.enrichment.connector.upsert',
      {
        id: connectorId,
        preset: 'generic_https_json',
        name: 'CAS Partner',
        endpointUrl: 'https://api.example.com/cas',
        authMode: 'bearer',
        enabled: true,
        sealedCredential: {
          keyId: sealedA.keyId,
          envelope: sealedA.envelope.toString('base64'),
          maskedKeySuffix: '••••oken',
        },
      },
      { actor: asUser(owner), orgId },
    );

    const shaA = createHash('sha256').update(sealedA.envelope).digest('hex');

    await withRole('ludy_worker', async (c) => {
      // Mismatched sha256 rejected cleanly.
      const badSha = await c.query<{ resealed: boolean }>(
        'SELECT ludy_crm.enrichment_connector_secret_reseal($1, $2, $3, $4, $5, $6) AS resealed',
        [orgId, connectorId, keyA.id, '0'.repeat(64), keyB.id, sealedB.envelope],
      );
      expect(badSha.rows[0]?.resealed).toBe(false);

      // Same-key overwrite rejected cleanly.
      const sameKey = await c.query<{ resealed: boolean }>(
        'SELECT ludy_crm.enrichment_connector_secret_reseal($1, $2, $3, $4, $5, $6) AS resealed',
        [orgId, connectorId, keyA.id, shaA, keyA.id, sealedB.envelope],
      );
      expect(sameKey.rows[0]?.resealed).toBe(false);

      // Exact matching CAS succeeds once, then immediate replay with stale keyA/shaA returns false.
      const okCas = await c.query<{ resealed: boolean }>(
        'SELECT ludy_crm.enrichment_connector_secret_reseal($1, $2, $3, $4, $5, $6) AS resealed',
        [orgId, connectorId, keyA.id, shaA, keyB.id, sealedB.envelope],
      );
      expect(okCas.rows[0]?.resealed).toBe(true);

      const staleReplay = await c.query<{ resealed: boolean }>(
        'SELECT ludy_crm.enrichment_connector_secret_reseal($1, $2, $3, $4, $5, $6) AS resealed',
        [orgId, connectorId, keyA.id, shaA, keyB.id, sealedB.envelope],
      );
      expect(staleReplay.rows[0]?.resealed).toBe(false);
    });
  });
});
