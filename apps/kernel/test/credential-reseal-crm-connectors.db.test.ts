// SPDX-License-Identifier: AGPL-3.0-only
// Credential reseal after a key rotation for CRM BYO external enrichment connectors (#9548, #776):
// - Active and offboarding orgs' sealed API keys reseal cleanly from previous CREDENTIAL_KEY to current;
// - Disabled CRM module (LUDY_MODULES) leaves secrets counted in leftWaiting and surfaces unopenable warnings;
// - PDPL erasure & worker/definer security invariants live in apps/kernel/test/invariant/crm-enrichment-connector-secret.db.test.ts.
import { randomBytes, randomUUID } from 'node:crypto';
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
  });
});
