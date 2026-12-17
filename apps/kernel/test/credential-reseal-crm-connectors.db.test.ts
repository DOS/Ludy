// SPDX-License-Identifier: AGPL-3.0-only
// Credential reseal after a key rotation for CRM BYO external enrichment connectors (#9548, #776):
// - Active and offboarding orgs' sealed API keys reseal cleanly from previous CREDENTIAL_KEY to current;
// - Disabled CRM module (LUDY_MODULES) leaves secrets counted in leftWaiting and surfaces unopenable warnings;
// - Worker-only reseal definers reject ludy_app / tenant roles and guard against stale envelope races.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { ENRICHMENT_CONNECTOR_BINDING_PROVIDER } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type ConnectorExecutionContextOutput } from '@ludy/mod-crm';
import { resealCredentials, unopenableKeysLog } from '../src/credential-reseal.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TEST_CONNECTOR_SECRET = 'crm-byo-reseal-secret-token-7788';

suite('crm enrichment connector secrets resealed after a key rotation on PostgreSQL (#9548)', () => {
  const dbName = `ludy_test_crm_connector_reseal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const keyA = parseVaultKey(randomBytes(32).toString('base64'));
  const keyB = parseVaultKey(randomBytes(32).toString('base64'));
  const beforeRotation = new CredentialVault([keyA]);
  const rotated = new CredentialVault([keyB, keyA]);
  const onlyB = new CredentialVault([keyB]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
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
      email: `${name}-${randomUUID().slice(0, 8)}@reseal-crm.test`,
      name: null,
    });

  async function createOrgWithOwner() {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  }

  async function saveConnectorWithOldKey(orgId: string, owner: string): Promise<string> {
    const id = randomUUID();
    const sealed = beforeRotation.seal(TEST_CONNECTOR_SECRET, {
      orgId,
      provider: ENRICHMENT_CONNECTOR_BINDING_PROVIDER,
      externalAccountId: id,
    });
    await api.execute(
      'crm.enrichment.connector.upsert',
      {
        id,
        preset: 'generic_https_json',
        name: 'Partner API',
        endpointUrl: 'https://api.example.com/enrich',
        authMode: 'bearer',
        enabled: true,
        sealedCredential: {
          keyId: sealed.keyId,
          envelope: sealed.envelope.toString('base64'),
          maskedKeySuffix: '••••7788',
        },
      },
      { actor: asUser(owner), orgId },
    );
    return id;
  }

  const keyOf = async (connectorId: string) =>
    admin(async (c) =>
      (
        await c.query<{ key_id: string }>(
          'SELECT key_id FROM ludy_crm.enrichment_connector_secret WHERE connector_id = $1',
          [connectorId],
        )
      ).rows[0]?.key_id,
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const as = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: as('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: as('ludy_worker', 'test-worker-pw'), max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const defs = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('reseals CRM connector keys under the new key, counts waiting keys when CRM is off, and gates definers to ludy_worker', async () => {
    const { orgId, owner } = await createOrgWithOwner();
    const connectorId = await saveConnectorWithOldKey(orgId, owner);
    expect(await keyOf(connectorId)).toBe(keyA.id);

    // When CRM is excluded from runtime modules, secrets remain counted in leftWaiting and reported on unopenable check.
    const kernelOnly = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });
    expect(kernelOnly.installed('crm')).toBe(false);
    expect(await resealCredentials({ runtime: kernelOnly, broker: rotated, workerDb })).toEqual({
      resealed: 0,
      failed: 0,
      leftActive: 0,
      leftInactive: 0,
      leftWaiting: 1,
      unopenable: [],
      skipped: false,
    });
    const waitingUnopenable = (await resealCredentials({ runtime: kernelOnly, broker: onlyB, workerDb })).unopenable;
    expect(waitingUnopenable).toEqual([{ keyId: keyA.id, active: 0, waiting: 1 }]);
    expect(unopenableKeysLog(waitingUnopenable)[0]?.level).toBe('warn');

    // When CRM is installed, resealCredentials rotates keyA -> keyB and removes old key from remaining active count.
    const first = await resealCredentials({ runtime: worker, broker: rotated, workerDb });
    expect(first).toMatchObject({ resealed: 1, failed: 0, leftActive: 0, leftInactive: 0, leftWaiting: 0, skipped: false });
    expect(await keyOf(connectorId)).toBe(keyB.id);

    // The connector opens solely under onlyB and no longer under keyA.
    const execCtx = await api.query<ConnectorExecutionContextOutput>(
      'crm.enrichment.connector.execution_context',
      { connectorId, mode: 'test' },
      { actor: asUser(owner), orgId },
    );
    expect(execCtx.sealedCredential?.keyId).toBe(keyB.id);
    const envelope = {
      keyId: execCtx.sealedCredential!.keyId,
      envelope: Buffer.from(execCtx.sealedCredential!.envelope, 'base64'),
    };
    const binding = { orgId, provider: ENRICHMENT_CONNECTOR_BINDING_PROVIDER, externalAccountId: connectorId };
    expect(onlyB.open(envelope, binding)).toBe(TEST_CONNECTOR_SECRET);
    expect(() => beforeRotation.open(envelope, binding)).toThrow();

    // Reseal CAS rejects stale from_key_id / from_sha256 even when called as real ludy_worker, and EXECUTE privileges belong strictly to ludy_worker.
    const readSha = createHash('sha256').update(envelope.envelope).digest('hex');
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const badCas = await (async () => {
      const client = new pg.Client({ connectionString: workerUrl.toString() });
      await client.connect();
      try {
        return await client.query<{ resealed: boolean }>(
          'SELECT ludy_crm.enrichment_connector_secret_reseal($1, $2, $3, $4, $5, $6) AS resealed',
          [orgId, connectorId, keyA.id, readSha, keyA.id, envelope.envelope],
        );
      } finally {
        await client.end();
      }
    })();
    expect(badCas.rows[0]?.resealed).toBe(false);

    const roles = await admin(async (c) =>
      (
        await c.query<{ fn: string; role: string }>(
          `SELECT f AS fn, r AS role
           FROM unnest(ARRAY[
             'ludy_crm.enrichment_connector_secret_reseal_due(text, integer, timestamp with time zone, uuid)',
             'ludy_crm.enrichment_connector_secret_key_counts()',
             'ludy_crm.enrichment_connector_secret_reseal_get(uuid, uuid)',
             'ludy_crm.enrichment_connector_secret_reseal(uuid, uuid, text, text, text, bytea)'
           ]) f,
           unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant']) r
           WHERE has_function_privilege(r, f, 'EXECUTE')
           ORDER BY 1, 2`,
        )
      ).rows,
    );
    expect(roles.every((r) => r.role === 'ludy_worker')).toBe(true);
    expect(roles).toHaveLength(4);
  });

  it('redacts external enrichment proposals for documented persons on PDPL erasure (#9548)', async () => {
    const { orgId, owner } = await createOrgWithOwner();
    const { partyId: docPartyId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Tran Documented', email: 'documented@example.com' },
      { actor: asUser(owner), orgId },
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
         (org_id, id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'C26TAA', '1', '2026-12-01', 100000, 0, 100000)`,
        [orgId, randomUUID(), docPartyId],
      );
      await c.query('COMMIT');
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
    await api.execute(
      'crm.mcp.enrichment_propose_external',
      { partyId: docPartyId, field: 'phone', proposedValue: '0900000009', sourceLabel: 'Doc Check' },
      {
        actor: {
          type: 'user',
          userId: owner,
          aal: 'aal1',
          mcp: {
            grantId,
            clientId: `cid-${grantId}`,
            clientName: 'MCP Test',
            scopes: ['ludy.read', 'ludy.engage.write'],
            kind: 'company',
          },
        },
        orgId,
      },
    );

    await api.execute('kernel.personal_data.erase', { value: 'documented@example.com' }, { actor: asUser(owner), orgId });

    const remaining = await admin(async (c) =>
      c.query<{ proposed_value: string; source_label: string; status: string }>(
        'SELECT proposed_value, source_label, status FROM ludy_crm.enrichment_external_proposal WHERE org_id = $1 AND party_id = $2',
        [orgId, docPartyId],
      ),
    );
    expect(remaining.rows).toEqual([{ proposed_value: '[đã xóa]', source_label: '[đã xóa]', status: 'dismissed' }]);
  });
});
