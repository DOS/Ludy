// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants of CRM BYO enrichment connector secret definers and worker-only key-rotation helpers (#9548):
// - EXECUTE matrix: reseal helpers (reseal_due, key_counts, reseal_get, reseal) are executable solely by ludy_worker;
//   put/get/drop are restricted strictly to ludy_app and never granted to ludy_worker, ludy_tenant, ludy_definer_tenant, or PUBLIC;
// - Runtime role guard: all seven definers are SECURITY DEFINER with search_path = pg_catalog, pg_temp; calling reseal helpers
//   from ludy_app or tenant roles fails, and put/drop refuse plain members or viewers inside an org;
// - Anti-credential-redirection: crm.enrichment.connector.upsert refuses URL host/path/query changes, authMode changes, or
//   authHeaderName changes without re-supplying a sealed apiKey, and authMode='none' drops any stored secret row;
// - Member URL redaction: crm.enrichment.connectors.list redacts endpointUrl to '' for plain members so capability
//   hostnames, subdomains, paths, and unrecognized query parameters stay owner/admin-only;
// - PDPL erasure on ludy_crm.enrichment_external_proposal: personal_data.erase redacts proposed_value (and mcp_external
//   source_label) to '[đã xóa]', forces pending rows to 'dismissed', covers forgotten, retained documented accounting, and
//   retained contact-point-only persons, and blocks later apply/stage with 409 ENRICHMENT_PROPOSAL_ERASED / PARTY_ERASED;
// - Human-verified overwrite guard: crm.enrichment.external_proposal.decide refuses overwriting party.verified_at or verified
//   contact_point fields without explicit confirmOverwriteVerified: true (409 VERIFIED_VALUE_PROTECTED) and checks version.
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
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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
         WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE')`,
        [allFns],
      ),
    );
    const actualSorted = privs.map((p) => `${p.fn} ${p.role}`).sort();
    expect(actualSorted).toEqual(
      [
        'ludy_crm.enrichment_connector_secret_drop(uuid) ludy_app',
        'ludy_crm.enrichment_connector_secret_get(uuid) ludy_app',
        'ludy_crm.enrichment_connector_secret_key_counts() ludy_worker',
        'ludy_crm.enrichment_connector_secret_put(uuid, text, bytea) ludy_app',
        'ludy_crm.enrichment_connector_secret_reseal(uuid, uuid, text, text, text, bytea) ludy_worker',
        'ludy_crm.enrichment_connector_secret_reseal_due(text, integer, timestamp with time zone, uuid) ludy_worker',
        'ludy_crm.enrichment_connector_secret_reseal_get(uuid, uuid) ludy_worker',
      ].sort(),
    );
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

  it('refuses connector URL or auth-header redirection without re-supplying apiKey and drops secrets when set keyless', async () => {
    const owner = await person('redirect-owner');
    const { orgId } = await createOrg(api, asUser(owner), `RedirectInv ${randomUUID().slice(0, 6)}`);
    const connectorId = randomUUID();
    const binding = { orgId, provider: ENRICHMENT_CONNECTOR_BINDING_PROVIDER, externalAccountId: connectorId };
    const sealed = vaultA.seal('redirect-protected-token', binding);

    await api.execute(
      'crm.enrichment.connector.upsert',
      {
        id: connectorId,
        preset: 'hunter',
        name: 'Pinned Connector',
        endpointUrl: 'https://api.hunter.io/v2/people/find?format=json',
        authMode: 'header',
        authHeaderName: 'X-API-KEY',
        enabled: true,
        sealedCredential: {
          keyId: sealed.keyId,
          envelope: sealed.envelope.toString('base64'),
          maskedKeySuffix: '••••oken',
        },
      },
      { actor: asUser(owner), orgId },
    );

    const rejectedUpdates = [
      {
        name: 'Redirected Host',
        endpointUrl: 'https://attacker.example/collect',
        authMode: 'header' as const,
        authHeaderName: 'X-API-KEY',
      },
      {
        name: 'Redirected Path',
        endpointUrl: 'https://api.hunter.io/v2/other-webhook?format=json',
        authMode: 'header' as const,
        authHeaderName: 'X-API-KEY',
      },
      {
        name: 'Injected Query',
        endpointUrl: 'https://api.hunter.io/v2/people/find?format=json&next=https://attacker.example',
        authMode: 'header' as const,
        authHeaderName: 'X-API-KEY',
      },
      {
        name: 'Switched Auth Mode',
        endpointUrl: 'https://api.hunter.io/v2/people/find?format=json',
        authMode: 'bearer' as const,
        authHeaderName: null,
      },
      {
        name: 'Switched Header Name',
        endpointUrl: 'https://api.hunter.io/v2/people/find?format=json',
        authMode: 'header' as const,
        authHeaderName: 'X-Forwarded-Secret',
      },
    ];

    for (const attempt of rejectedUpdates) {
      await expect(
        api.execute(
          'crm.enrichment.connector.upsert',
          {
            id: connectorId,
            preset: 'hunter',
            name: attempt.name,
            endpointUrl: attempt.endpointUrl,
            authMode: attempt.authMode,
            authHeaderName: attempt.authHeaderName,
            enabled: true,
          },
          { actor: asUser(owner), orgId },
        ),
        attempt.name,
      ).rejects.toMatchObject({ code: 'ENRICHMENT_CONNECTOR_SECRET_REQUIRED', status: 422 });
    }

    // Stored URL and secret stay untouched after every rejected redirection.
    const storedBefore = await admin((c) =>
      c.query<{ endpoint_url: string; auth_mode: string; auth_header_name: string | null }>(
        'SELECT endpoint_url, auth_mode, auth_header_name FROM ludy_crm.enrichment_connector WHERE org_id = $1 AND id = $2',
        [orgId, connectorId],
      ),
    );
    expect(storedBefore.rows[0]).toEqual({
      endpoint_url: 'https://api.hunter.io/v2/people/find?format=json',
      auth_mode: 'header',
      auth_header_name: 'X-API-KEY',
    });

    // Safe non-routing rename preserves existing secret without re-entering apiKey.
    await api.execute(
      'crm.enrichment.connector.upsert',
      {
        id: connectorId,
        preset: 'hunter',
        name: 'Pinned Connector Renamed',
        endpointUrl: 'https://api.hunter.io/v2/people/find?format=json',
        authMode: 'header',
        authHeaderName: 'X-API-KEY',
        enabled: true,
      },
      { actor: asUser(owner), orgId },
    );

    // Downgrading authMode to 'none' drops the sealed secret row; re-enabling auth requires a fresh apiKey.
    await api.execute(
      'crm.enrichment.connector.upsert',
      {
        id: connectorId,
        preset: 'hunter',
        name: 'Keyless Connector',
        endpointUrl: 'https://api.hunter.io/v2/people/find?format=json',
        authMode: 'none',
        authHeaderName: null,
        enabled: true,
      },
      { actor: asUser(owner), orgId },
    );
    const dropped = await admin((c) =>
      c.query('SELECT 1 FROM ludy_crm.enrichment_connector_secret WHERE org_id = $1 AND connector_id = $2', [
        orgId,
        connectorId,
      ]),
    );
    expect(dropped.rowCount).toBe(0);

    await expect(
      api.execute(
        'crm.enrichment.connector.upsert',
        {
          id: connectorId,
          preset: 'hunter',
          name: 'Re-enabled Without Key',
          endpointUrl: 'https://api.hunter.io/v2/people/find?format=json',
          authMode: 'bearer',
          authHeaderName: null,
          enabled: true,
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'ENRICHMENT_CONNECTOR_SECRET_REQUIRED', status: 422 });
  });

  it('redacts connector hostnames, paths, and query strings from non-admin members in crm.enrichment.connectors.list', async () => {
    const owner = await person('url-redact-owner');
    const adminUser = await person('url-redact-admin');
    const member = await person('url-redact-member');
    const viewer = await person('url-redact-viewer');
    const { orgId } = await createOrg(api, asUser(owner), `RedactInv ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      ),
    );

    const connectorId = randomUUID();
    const capabilityUrl =
      'https://host-cap-secret-888.vendor.example/capability/cap-secret-999?format=json&custom=cap-query';
    await api.execute(
      'crm.enrichment.connector.upsert',
      {
        id: connectorId,
        preset: 'generic_https_json',
        name: 'Capability URL',
        endpointUrl: capabilityUrl,
        authMode: 'none',
        authHeaderName: null,
        enabled: true,
      },
      { actor: asUser(owner), orgId },
    );

    const ownerView = await api.query<{ items: Array<{ endpointUrl: string }> }>(
      'crm.enrichment.connectors.list',
      {},
      { actor: asUser(owner), orgId },
    );
    const adminView = await api.query<{ items: Array<{ endpointUrl: string }> }>(
      'crm.enrichment.connectors.list',
      {},
      { actor: asUser(adminUser), orgId },
    );
    const memberView = await api.query<{ items: Array<{ endpointUrl: string }> }>(
      'crm.enrichment.connectors.list',
      {},
      { actor: asUser(member), orgId },
    );

    expect(ownerView.items[0]?.endpointUrl).toBe(capabilityUrl);
    expect(adminView.items[0]?.endpointUrl).toBe(capabilityUrl);
    expect(memberView.items[0]?.endpointUrl).toBe('');
    expect(JSON.stringify(memberView)).not.toContain('host-cap-secret-888');
    expect(JSON.stringify(memberView)).not.toContain('vendor.example');
    expect(JSON.stringify(memberView)).not.toContain('cap-secret-999');
    expect(JSON.stringify(memberView)).not.toContain('cap-query');

    await expect(
      api.query('crm.enrichment.connectors.list', {}, { actor: asUser(viewer), orgId }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('redacts external enrichment proposals on PDPL erasure for forgotten, documented accounting, and retained contact-point persons', async () => {
    const owner = await person('pdpl-owner');
    const { orgId } = await createOrg(api, asUser(owner), `PdplInv ${randomUUID().slice(0, 6)}`);

    const { partyId: regularPersonId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen Regular', email: 'regular-pdpl@inv.test' },
      { actor: asUser(owner), orgId },
    );
    const { partyId: documentedPersonId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Tran Documented', email: 'documented-pdpl@inv.test' },
      { actor: asUser(owner), orgId },
    );
    const { partyId: retainedCpPersonId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Le Retained CP', phone: '0901112233' },
      { actor: asUser(owner), orgId },
    );

    // Link a purchase document under replica trigger mode so documentedPersonId is retained on books,
    // and attach a contact_point-only email to retainedCpPersonId (whose party row keeps phone).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
         (org_id, id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'C26TAA', '1', '2026-12-01', 100000, 0, 100000)`,
        [orgId, randomUUID(), documentedPersonId],
      );
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, $3, 'email', 'retained-cp-pdpl@inv.test', 'external')`,
        [orgId, randomUUID(), retainedCpPersonId],
      );
    });

    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'MCP Test', 'mcp.test', ARRAY['ludy.read', 'ludy.engage.write'], $5, now(), now() + interval '7 days', $3, 'company', NULL)`,
        [orgId, grantId, owner, `cid-${grantId}`, `og-${grantId}`],
      ),
    );
    const mcpActor = {
      type: 'user' as const,
      userId: owner,
      aal: 'aal1' as const,
      mcp: {
        grantId,
        clientId: `cid-${grantId}`,
        clientName: 'MCP Test',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company' as const,
      },
    };

    const mcpRegular = await api.execute<{ proposalId: string }>(
      'crm.mcp.enrichment_propose_external',
      { partyId: regularPersonId, field: 'phone', proposedValue: '0900000008', sourceLabel: 'Apollo B2B' },
      { actor: mcpActor, orgId },
    );
    const byoRegular = await api.execute<{ items: Array<{ id: string; partyVersion: number }> }>(
      'crm.enrichment.external_proposal.stage',
      {
        partyId: regularPersonId,
        sourceLabel: 'Vendor Directory',
        candidates: [{ field: 'description', proposedValue: 'Secret contact bio detail' }],
      },
      { actor: asUser(owner), orgId },
    );
    await api.execute(
      'crm.enrichment.external_proposal.decide',
      {
        proposalId: byoRegular.items[0]!.id,
        decision: 'apply',
        expectedPartyVersion: byoRegular.items[0]!.partyVersion,
      },
      { actor: asUser(owner), orgId },
    );
    const mcpDoc = await api.execute<{ proposalId: string }>(
      'crm.mcp.enrichment_propose_external',
      { partyId: documentedPersonId, field: 'phone', proposedValue: '0900000009', sourceLabel: 'Doc Check' },
      { actor: mcpActor, orgId },
    );
    const mcpRetainedCp = await api.execute<{ proposalId: string }>(
      'crm.mcp.enrichment_propose_external',
      { partyId: retainedCpPersonId, field: 'email', proposedValue: 'retained-cp-pdpl@inv.test', sourceLabel: 'CP Check' },
      { actor: mcpActor, orgId },
    );
    const byoRetainedCpTitle = await api.execute<{ items: Array<{ id: string }> }>(
      'crm.enrichment.external_proposal.stage',
      {
        partyId: retainedCpPersonId,
        sourceLabel: 'Vendor Directory',
        candidates: [{ field: 'job_title', proposedValue: 'Operations Lead' }],
      },
      { actor: asUser(owner), orgId },
    );

    // Erase all three persons via MFA R3 command and verify both pending & applied proposals are redacted.
    await api.execute('kernel.personal_data.erase', { value: 'regular-pdpl@inv.test' }, { actor: asMfa(owner), orgId });
    await api.execute('kernel.personal_data.erase', { value: 'documented-pdpl@inv.test' }, { actor: asMfa(owner), orgId });
    await api.execute('kernel.personal_data.erase', { value: 'retained-cp-pdpl@inv.test' }, { actor: asMfa(owner), orgId });

    const { rows } = await admin((c) =>
      c.query<{ id: string; source: string; proposed_value: string; source_label: string; status: string }>(
        `SELECT id, source, proposed_value, source_label, status
         FROM ludy_crm.enrichment_external_proposal
         WHERE org_id = $1
         ORDER BY id`,
        [orgId],
      ),
    );
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.proposed_value === '[đã xóa]' && r.status !== 'pending')).toBe(true);
    expect(rows.filter((r) => r.source === 'mcp_external').every((r) => r.source_label === '[đã xóa]')).toBe(true);
    expect(rows.find((r) => r.id === mcpRegular.proposalId)?.status).toBe('dismissed');
    expect(rows.find((r) => r.id === mcpDoc.proposalId)?.status).toBe('dismissed');
    expect(rows.find((r) => r.id === mcpRetainedCp.proposalId)?.status).toBe('dismissed');
    expect(rows.find((r) => r.id === byoRetainedCpTitle.items[0]!.id)?.status).toBe('dismissed');

    await expect(
      api.execute(
        'crm.enrichment.external_proposal.decide',
        { proposalId: mcpRegular.proposalId, decision: 'apply', expectedPartyVersion: 1 },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'ENRICHMENT_PROPOSAL_ERASED', status: 409 });

    await expect(
      api.execute(
        'crm.enrichment.external_proposal.decide',
        { proposalId: mcpRetainedCp.proposalId, decision: 'apply', expectedPartyVersion: 1 },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'ENRICHMENT_PROPOSAL_ERASED', status: 409 });

    await expect(
      api.execute(
        'crm.enrichment.external_proposal.stage',
        {
          partyId: retainedCpPersonId,
          sourceLabel: 'Vendor Directory',
          candidates: [{ field: 'email', proposedValue: 'retained-cp-pdpl@inv.test' }],
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_ERASED', status: 409 });

    await expect(
      api.execute(
        'crm.mcp.enrichment_propose_external',
        { partyId: retainedCpPersonId, field: 'email', proposedValue: 'retained-cp-pdpl@inv.test', sourceLabel: 'CP Retry' },
        { actor: mcpActor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_ERASED', status: 409 });
  });

  it('refuses overwriting human-verified party or contact-point fields via crm.enrichment.external_proposal.decide without confirmOverwriteVerified', async () => {
    const owner = await person('verified-owner');
    const member = await person('verified-member');
    const { orgId } = await createOrg(api, asUser(owner), `VerifiedInv ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );

    // Case 1: party.verified_at set directly on ludy_kernel.party.
    const { partyId: verifiedPartyId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Pham Verified', email: 'verified-party@inv.test' },
      { actor: asUser(owner), orgId },
    );
    await admin((c) =>
      c.query('UPDATE ludy_kernel.party SET verified_at = now() WHERE org_id = $1 AND id = $2', [orgId, verifiedPartyId]),
    );

    const stagedParty = await api.execute<{ items: Array<{ id: string; partyVersion: number }> }>(
      'crm.enrichment.external_proposal.stage',
      {
        partyId: verifiedPartyId,
        sourceLabel: 'External Directory',
        candidates: [{ field: 'email', proposedValue: 'new-party@inv.test' }],
      },
      { actor: asUser(member), orgId },
    );
    const partyProposalId = stagedParty.items[0]!.id;

    await expect(
      api.execute(
        'crm.enrichment.external_proposal.decide',
        { proposalId: partyProposalId, decision: 'apply', expectedPartyVersion: 1 },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'VERIFIED_VALUE_PROTECTED', status: 409 });

    const unchangedParty = await admin((c) =>
      c.query<{ email: string; version: number }>(
        'SELECT email, version FROM ludy_kernel.party WHERE org_id = $1 AND id = $2',
        [orgId, verifiedPartyId],
      ),
    );
    expect(unchangedParty.rows[0]).toEqual({ email: 'verified-party@inv.test', version: 1 });

    await expect(
      api.execute(
        'crm.enrichment.external_proposal.decide',
        {
          proposalId: partyProposalId,
          decision: 'apply',
          expectedPartyVersion: 99,
          confirmOverwriteVerified: true,
        },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_CHANGED', status: 409 });

    const appliedParty = await api.execute<{ status: string; appliedToParty: boolean; partyVersion: number }>(
      'crm.enrichment.external_proposal.decide',
      {
        proposalId: partyProposalId,
        decision: 'apply',
        expectedPartyVersion: 1,
        confirmOverwriteVerified: true,
      },
      { actor: asUser(member), orgId },
    );
    expect(appliedParty).toMatchObject({ status: 'applied', appliedToParty: true, partyVersion: 2 });

    // Case 2: party.verified_at is NULL, but ludy_kernel.contact_point carries verified_at for email.
    const { partyId: verifiedCpPartyId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Do Verified CP', email: 'verified-cp@inv.test' },
      { actor: asUser(owner), orgId },
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, verified_at, source_trust)
         VALUES ($1, $2, $3, 'email', 'verified-cp@inv.test', now(), 'user')`,
        [orgId, randomUUID(), verifiedCpPartyId],
      ),
    );

    const stagedCp = await api.execute<{ items: Array<{ id: string }> }>(
      'crm.enrichment.external_proposal.stage',
      {
        partyId: verifiedCpPartyId,
        sourceLabel: 'External Directory',
        candidates: [{ field: 'email', proposedValue: 'override-cp@inv.test' }],
      },
      { actor: asUser(member), orgId },
    );
    const cpProposalId = stagedCp.items[0]!.id;

    await expect(
      api.execute(
        'crm.enrichment.external_proposal.decide',
        { proposalId: cpProposalId, decision: 'apply', expectedPartyVersion: 1 },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'VERIFIED_VALUE_PROTECTED', status: 409 });

    const appliedCp = await api.execute<{ status: string; appliedToParty: boolean; partyVersion: number }>(
      'crm.enrichment.external_proposal.decide',
      {
        proposalId: cpProposalId,
        decision: 'apply',
        expectedPartyVersion: 1,
        confirmOverwriteVerified: true,
      },
      { actor: asUser(member), orgId },
    );
    expect(appliedCp).toMatchObject({ status: 'applied', appliedToParty: true, partyVersion: 2 });
  });
});
