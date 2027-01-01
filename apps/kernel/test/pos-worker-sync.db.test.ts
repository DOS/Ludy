// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB test for Wave 40-2 saved POS connection test, 1-month sync preview,
// cross-org refusal, zero auto-posting/inventory writes, and finance.connection_attention
// expiry notices (Refs #13957). Uses injected fetchImpl; makes zero live network calls.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zPosReconciliationPreview } from '@ludy/kernel-contract';
import {
  BlobConflictError,
  BlobNotFoundError,
  CredentialVault,
  Runtime,
  fileKey,
  generateVaultKey,
  parseVaultKey,
  readVerified,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { preparePosChannelConnection } from '../src/pos-sync.ts';
import { POS_PREVIEW_MAX_BYTES, runPosConnectionSync, runPosConnectionTest } from '../src/pos-job.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function createMemoryBlobStore(): BlobStore & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(key, bytes) {
      const gen = `content:${sha256Hex(bytes)}`;
      const existing = blobs.get(key);
      if (existing) {
        if (Buffer.compare(existing, bytes) === 0) return gen;
        throw new BlobConflictError(key);
      }
      blobs.set(key, Buffer.from(bytes));
      return gen;
    },
    async get(key) {
      const found = blobs.get(key);
      if (!found) throw new BlobNotFoundError(key);
      return Buffer.from(found);
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

suite('POS worker pull, persistence, cross-org refusal, and expiry notices (#13957)', () => {
  const dbName = `ludy_test_pos_worker_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const initialVaultKey = parseVaultKey(generateVaultKey());
  const broker = new CredentialVault([initialVaultKey]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'test.pos_worker' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function makeOrgWithOwner(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@pos.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `POS Org ${label}`);
    return { orgId, owner };
  }

  async function connectKiotViet(orgId: string, owner: string, retailer = 'shop-demo') {
    const meta = preparePosChannelConnection({
      broker,
      orgId,
      credentials: {
        platform: 'kiotviet',
        retailer,
        clientId: 'cid-demo',
        clientSecret: 'csec-demo',
      },
    });
    const connected = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: meta.provider,
        externalAccountId: meta.externalAccountId,
        displayName: meta.displayName,
        scopes: [...meta.scopes],
        expiresAt: null,
        credential: meta.credential,
      },
      { actor: asUser(owner), orgId },
    );
    return connected.connectionId;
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    const registry = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('queues saved test and 1-month sync preview, persists results and blob preview, and performs zero auto-posting', async () => {
    const orgA = await makeOrgWithOwner('a');
    const orgB = await makeOrgWithOwner('b');
    const connectionId = await connectKiotViet(orgA.orgId, orgA.owner);
    const store = createMemoryBlobStore();

    // Cross-org refusal on list, test request, and sync request.
    const otherList = await rt.query<Array<{ id: string }>>(
      'kernel.pos.list',
      { connectionId },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(otherList).toHaveLength(0);
    await expect(
      rt.execute('kernel.pos.request_test', { connectionId }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_FOUND' });
    await expect(
      rt.execute(
        'kernel.pos.request_sync_preview',
        { connectionId, periodYm: '2026-12' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_FOUND' });

    // Owner queues test -> outbox event emitted -> worker executes test with injected fetchImpl.
    const testQueued = await rt.execute<{ queued: true }>(
      'kernel.pos.request_test',
      { connectionId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(testQueued).toEqual({ queued: true });
    const testEvents = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.pos.test_requested' AND payload->>'connection_id' = $2`,
            [orgA.orgId, connectionId],
          )
        ).rows,
    );
    expect(testEvents).toHaveLength(1);

    const fixedNow = () => new Date('2026-12-30T08:00:00.000Z');
    const fetchMock = async (url: string) => {
      if (url === 'https://id.kiotviet.vn/connect/token') return jsonResponse({ access_token: 'kv-secret-tok' });
      return jsonResponse({
        total: 1,
        data: [
          {
            code: 'HD-100',
            purchaseDate: '2026-12-15T10:00:00+07:00',
            status: 1,
            subTotal: '1000000',
            discount: '100000',
            platformFee: '50000',
            shippingFee: '30000',
            totalPayment: '0',
            payments: [{ method: 'COD' }],
          },
        ],
      });
    };

    const testOutcome = await runPosConnectionTest(
      { runtime: worker, broker, store, connectorOptions: { fetchImpl: fetchMock, now: fixedNow } },
      { orgId: orgA.orgId, connectionId },
    );
    expect(testOutcome).toEqual({ state: 'works' });

    // Owner queues 1-month sync preview -> worker pulls read-only preview -> stores SHA-256 blob and metadata.
    const syncQueued = await rt.execute<{ queued: true; periodYm: string }>(
      'kernel.pos.request_sync_preview',
      { connectionId, periodYm: '2026-12' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(syncQueued).toEqual({ queued: true, periodYm: '2026-12' });

    const syncOutcome = await runPosConnectionSync(
      { runtime: worker, broker, store, connectorOptions: { fetchImpl: fetchMock, now: fixedNow } },
      { orgId: orgA.orgId, connectionId, periodYm: '2026-12' },
    );
    expect(syncOutcome.state).toBe('ok');
    if (syncOutcome.state !== 'ok') throw new Error('Expected ok sync outcome');
    expect(syncOutcome.orderCount).toBe(1);

    const listed = await rt.query<
      Array<{
        id: string;
        lastTestState: string | null;
        lastTestedAt: string | null;
        lastSyncedAt: string | null;
        lastOrderCount: number | null;
      }>
    >('kernel.pos.list', { connectionId }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.lastTestState).toBe('works');
    expect(listed[0]?.lastTestedAt).toBe('2026-12-30T08:00:00.000Z');
    expect(listed[0]?.lastSyncedAt).toBe('2026-12-30T08:00:00.000Z');
    expect(listed[0]?.lastOrderCount).toBe(1);

    const previewRef = await rt.query<{ previewSha256: string | null } | null>(
      'kernel.pos.preview_ref',
      { connectionId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(previewRef?.previewSha256).toBe(syncOutcome.previewSha256);

    // Legal-entity-limited member must be refused access to org-wide POS preview reference.
    const limitedMember = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `limited-${randomUUID().slice(0, 8)}@pos.test`,
      name: null,
    });
    const entityRow = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Branch LE', 'branch', $2) RETURNING id`,
            [orgA.orgId, orgA.owner],
          )
        ).rows[0]!,
    );
    await admin(async (c) => {
      await c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [
        orgA.orgId,
        limitedMember,
        'member',
      ]);
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA.orgId, limitedMember, entityRow.id, orgA.owner],
      );
    });
    await expect(
      rt.query('kernel.pos.preview_ref', { connectionId }, { actor: asUser(limitedMember), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const limitedList = await rt.query<
      Array<{
        id: string;
        lastOrderCount: number | null;
        lastPreviewSha256: string | null;
      }>
    >('kernel.pos.list', { connectionId }, { actor: asUser(limitedMember), orgId: orgA.orgId });
    expect(limitedList).toHaveLength(1);
    expect(limitedList[0]?.lastOrderCount).toBeNull();
    expect(limitedList[0]?.lastPreviewSha256).toBeNull();

    const previewFileId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.file WHERE org_id = $1 AND sha256 = $2`,
            [orgA.orgId, syncOutcome.previewSha256],
          )
        ).rows[0]!.id,
    );
    await expect(
      rt.query('kernel.file.get', { id: previewFileId }, { actor: asUser(limitedMember), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Reseal (vault key rotation) must not break subsequent POS test or sync calls.
    const nextVaultKey = parseVaultKey(generateVaultKey());
    const oldSealed = await worker.query<{ keyId: string; envelope: string }>(
      'kernel.channel.credential',
      { connectionId },
      { actor: system, orgId: orgA.orgId },
    );
    const oldEnvelopeBytes = Buffer.from(oldSealed.envelope, 'base64');
    const rotatedBroker = new CredentialVault([nextVaultKey, initialVaultKey]);
    const openedPlain = rotatedBroker.open(
      { keyId: oldSealed.keyId, envelope: oldEnvelopeBytes },
      { orgId: orgA.orgId, provider: 'pos_kiotviet', externalAccountId: 'kiotviet:shop-demo' },
    );
    const reEncrypted = rotatedBroker.seal(openedPlain, {
      orgId: orgA.orgId,
      provider: 'pos_kiotviet',
      externalAccountId: 'kiotviet:shop-demo',
    });
    await worker.execute(
      'kernel.channel.reseal',
      {
        connectionId,
        fromKeyId: oldSealed.keyId,
        fromEnvelopeSha256: sha256Hex(oldEnvelopeBytes),
        credential: {
          keyId: reEncrypted.keyId,
          envelope: reEncrypted.envelope.toString('base64'),
        },
      },
      { actor: system, orgId: orgA.orgId },
    );

    const postResealTest = await runPosConnectionTest(
      { runtime: worker, broker: rotatedBroker, store, connectorOptions: { fetchImpl: fetchMock, now: fixedNow } },
      { orgId: orgA.orgId, connectionId },
    );
    expect(postResealTest).toEqual({ state: 'works' });

    // Second sync with different order data replaces the old preview row in ludy_kernel.file.
    const fetchMock2 = async (url: string) => {
      if (url === 'https://id.kiotviet.vn/connect/token') return jsonResponse({ access_token: 'kv-secret-tok' });
      return jsonResponse({
        total: 1,
        data: [
          {
            code: 'HD-101',
            purchaseDate: '2026-12-16T10:00:00+07:00',
            status: 1,
            subTotal: '2000000',
            discount: '0',
            platformFee: '100000',
            shippingFee: '0',
            totalPayment: '2000000',
            payments: [{ method: 'Cash' }],
          },
        ],
      });
    };
    const syncOutcome2 = await runPosConnectionSync(
      {
        runtime: worker,
        broker: rotatedBroker,
        store,
        connectorOptions: { fetchImpl: fetchMock2, now: () => new Date('2026-12-30T08:02:00.000Z') },
      },
      { orgId: orgA.orgId, connectionId, periodYm: '2026-12' },
    );
    expect(syncOutcome2.state).toBe('ok');
    if (syncOutcome2.state !== 'ok') throw new Error('Expected ok second sync outcome');
    expect(syncOutcome2.previewSha256).not.toBe(syncOutcome.previewSha256);
    const oldFileLeft = await admin(
      async (c) =>
        Number(
          (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.file WHERE org_id = $1 AND sha256 = $2', [orgA.orgId, syncOutcome.previewSha256]))
            .rows[0]?.n ?? '0',
        ),
    );
    expect(oldFileLeft).toBe(0);
    const newFilePresent = await admin(
      async (c) =>
        Number(
          (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.file WHERE org_id = $1 AND sha256 = $2', [orgA.orgId, syncOutcome2.previewSha256]))
            .rows[0]?.n ?? '0',
        ),
    );
    expect(newFilePresent).toBe(1);

    // Content-addressed preview matches schema, is protected from orphan blob sweeps via ludy_kernel.file,
    // and asserts zero auto-posting / inventory writes.
    const rawPreview = await readVerified(
      store,
      { key: fileKey(orgA.orgId, syncOutcome2.previewSha256), sha256: syncOutcome2.previewSha256, generation: null },
      POS_PREVIEW_MAX_BYTES,
    );
    const preview = zPosReconciliationPreview.parse(JSON.parse(Buffer.from(rawPreview).toString('utf8')));
    expect(preview.orgId).toBe(orgA.orgId);
    expect(preview.autoPosted).toBe(false);
    expect(preview.inventoryMutated).toBe(false);
    expect(preview.posWritesPerformed).toBe(0);
    expect(preview.orderCount).toBe(1);

    const fileRowCount = await admin(
      async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM ludy_kernel.file WHERE org_id = $1 AND sha256 = $2 AND source = 'import' AND content_type = 'application/json'`,
              [orgA.orgId, syncOutcome2.previewSha256],
            )
          ).rows[0]?.n ?? '0',
        ),
    );
    expect(fileRowCount).toBe(1);

    const journalCount = await admin(
      async (c) =>
        Number(
          (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA.orgId]))
            .rows[0]?.n ?? '0',
        ),
    );
    expect(journalCount).toBe(0);

    // Non-retryable 404 maps to request_rejected and persists cleanly.
    const rejectedOutcome = await runPosConnectionTest(
      {
        runtime: worker,
        broker: rotatedBroker,
        store,
        connectorOptions: {
          fetchImpl: async (url) =>
            url === 'https://id.kiotviet.vn/connect/token'
              ? jsonResponse({ access_token: 'kv-secret-tok' })
              : jsonResponse({ error: 'not found' }, 404),
          now: () => new Date('2026-12-30T08:05:00.000Z'),
        },
      },
      { orgId: orgA.orgId, connectionId },
    );
    expect(rejectedOutcome).toEqual({ state: 'request_rejected' });
    const after404 = await rt.query<Array<{ lastTestState: string | null }>>(
      'kernel.pos.list',
      { connectionId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(after404[0]?.lastTestState).toBe('request_rejected');

    // Mid-flight credential rotation must cause the stale test job to skip writing over the new connection.
    const staleOutcome = await runPosConnectionTest(
      {
        runtime: worker,
        broker: rotatedBroker,
        store,
        connectorOptions: {
          fetchImpl: async () => {
            await connectKiotViet(orgA.orgId, orgA.owner);
            return jsonResponse({ error: 'unauthorized' }, 401);
          },
          now: () => new Date('2026-12-30T08:10:00.000Z'),
        },
      },
      { orgId: orgA.orgId, connectionId },
    );
    expect(staleOutcome).toEqual({ state: 'skipped', reason: 'credential_changed' });
    const afterReconnect = await rt.query<Array<{ lastTestState: string | null }>>(
      'kernel.pos.list',
      { connectionId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(afterReconnect[0]?.lastTestState).toBeNull();
  });

  it('rejects stale concurrent POS sync and stale failure writes without overwriting newer metadata or preview files (#14075)', async () => {
    const orgA = await makeOrgWithOwner('stale');
    const connectionId = await connectKiotViet(orgA.orgId, orgA.owner, 'stale-shop');
    const store = createMemoryBlobStore();

    const makeFetch = (code: string, total: string) => async (url: string) => {
      if (url === 'https://id.kiotviet.vn/connect/token') return jsonResponse({ access_token: 'kv-secret-tok' });
      return jsonResponse({
        total: 1,
        data: [
          {
            code,
            purchaseDate: '2026-12-16T10:00:00+07:00',
            status: 1,
            subTotal: total,
            discount: '0',
            platformFee: '0',
            shippingFee: '0',
            totalPayment: total,
            payments: [{ method: 'Cash' }],
          },
        ],
      });
    };

    // Newer sync (t2 = 08:05Z) completes first.
    const newerOutcome = await runPosConnectionSync(
      {
        runtime: worker,
        broker,
        store,
        connectorOptions: {
          fetchImpl: makeFetch('HD-NEW-1', '5000000'),
          now: () => new Date('2026-12-30T08:05:00.000Z'),
        },
      },
      { orgId: orgA.orgId, connectionId, periodYm: '2026-12' },
    );
    expect(newerOutcome.state).toBe('ok');
    if (newerOutcome.state !== 'ok') throw new Error('Expected ok newer sync outcome');

    // Older sync (t1 = 08:01Z) finishes AFTER the newer sync: must be skipped as stale_sync
    // and must NOT overwrite lastSyncedAt, lastOrderCount, lastPeriodYm, or previewSha256.
    const olderOutcome = await runPosConnectionSync(
      {
        runtime: worker,
        broker,
        store,
        connectorOptions: {
          fetchImpl: async (url) => {
            if (url === 'https://id.kiotviet.vn/connect/token') return jsonResponse({ access_token: 'kv-secret-tok' });
            return jsonResponse({
              total: 2,
              data: [
                {
                  code: 'HD-OLD-1',
                  purchaseDate: '2026-11-10T10:00:00+07:00',
                  status: 1,
                  subTotal: '1000000',
                  discount: '0',
                  platformFee: '0',
                  shippingFee: '0',
                  totalPayment: '1000000',
                  payments: [{ method: 'Cash' }],
                },
                {
                  code: 'HD-OLD-2',
                  purchaseDate: '2026-11-11T10:00:00+07:00',
                  status: 1,
                  subTotal: '1000000',
                  discount: '0',
                  platformFee: '0',
                  shippingFee: '0',
                  totalPayment: '1000000',
                  payments: [{ method: 'Cash' }],
                },
              ],
            });
          },
          now: () => new Date('2026-12-30T08:01:00.000Z'),
        },
      },
      { orgId: orgA.orgId, connectionId, periodYm: '2026-11' },
    );
    expect(olderOutcome).toEqual({ state: 'skipped', reason: 'stale_sync' });

    const listedAfterStale = await rt.query<
      Array<{
        lastTestState: string | null;
        lastTestedAt: string | null;
        lastSyncedAt: string | null;
        lastOrderCount: number | null;
        lastPeriodYm: string | null;
        lastPreviewSha256: string | null;
      }>
    >('kernel.pos.list', { connectionId }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(listedAfterStale[0]).toMatchObject({
      lastTestState: 'works',
      lastTestedAt: '2026-12-30T08:05:00.000Z',
      lastSyncedAt: '2026-12-30T08:05:00.000Z',
      lastOrderCount: 1,
      lastPeriodYm: '2026-12',
      lastPreviewSha256: newerOutcome.previewSha256,
    });

    // Newer preview file remains registered in ludy_kernel.file; stale sync did not register a second row.
    const fileRows = await admin(
      async (c) =>
        (
          await c.query<{ sha256: string }>(
            `SELECT sha256 FROM ludy_kernel.file WHERE org_id = $1 AND source = 'import' AND content_type = 'application/json'`,
            [orgA.orgId],
          )
        ).rows,
    );
    expect(fileRows.map((r) => r.sha256)).toEqual([newerOutcome.previewSha256]);

    // A slow failing sync that started earlier (08:02Z) but fails later (08:10Z) must NOT clobber
    // the newer sync's lastTestState='works' / lastTestedAt='08:05Z'.
    let clockTick = 0;
    const staleFailOutcome = await runPosConnectionSync(
      {
        runtime: worker,
        broker,
        store,
        connectorOptions: {
          fetchImpl: async () => jsonResponse({ error: 'timeout' }, 503),
          now: () => {
            clockTick += 1;
            return new Date(clockTick === 1 ? '2026-12-30T08:02:00.000Z' : '2026-12-30T08:10:00.000Z');
          },
        },
      },
      { orgId: orgA.orgId, connectionId, periodYm: '2026-12' },
    );
    expect(staleFailOutcome).toEqual({ state: 'skipped', reason: 'stale_test' });
    const listedAfterStaleFail = await rt.query<
      Array<{
        lastTestState: string | null;
        lastTestedAt: string | null;
        lastSyncedAt: string | null;
      }>
    >('kernel.pos.list', { connectionId }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(listedAfterStaleFail[0]).toMatchObject({
      lastTestState: 'works',
      lastTestedAt: '2026-12-30T08:05:00.000Z',
      lastSyncedAt: '2026-12-30T08:05:00.000Z',
    });
  });

  it('expires POS connection when owner leaves and dispatches finance.connection_attention to remaining admin', async () => {
    const orgA = await makeOrgWithOwner('exp');
    const secondAdmin = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `admin-${randomUUID().slice(0, 8)}@pos.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `viewer-${randomUUID().slice(0, 8)}@pos.test`,
      name: null,
    });
    await admin(async (c) => {
      await c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [
        orgA.orgId,
        secondAdmin,
        'admin',
      ]);
      await c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [
        orgA.orgId,
        viewer,
        'viewer',
      ]);
    });

    const connectionId = await connectKiotViet(orgA.orgId, orgA.owner, 'exp-shop');
    const store = createMemoryBlobStore();

    // Disable connecting owner so credential_get raises CHANNEL_OWNER_LEFT.
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [orgA.owner]));

    const outcome = await runPosConnectionTest(
      { runtime: worker, broker, store, connectorOptions: { fetchImpl: async () => jsonResponse({ data: [] }) } },
      { orgId: orgA.orgId, connectionId },
    );
    expect(outcome).toEqual({ state: 'expired' });

    const events = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.channel.expired' AND payload->>'connection_id' = $2`,
            [orgA.orgId, connectionId],
          )
        ).rows,
    );
    expect(events).toHaveLength(1);
    const eventId = events[0]!.id;

    const dispatched = await worker.execute<{ sent: number }>(
      'finance.notification.dispatch',
      { eventId },
      { actor: system, orgId: orgA.orgId },
    );
    expect(dispatched.sent).toBeGreaterThanOrEqual(1);

    const notices = await admin(
      async (c) =>
        (
          await c.query<{ user_id: string; detail: Record<string, string> }>(
            `SELECT user_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'finance.connection_attention' AND subject_id = $2`,
            [orgA.orgId, connectionId],
          )
        ).rows,
    );
    expect(notices.some((n) => n.user_id === secondAdmin)).toBe(true);
    expect(notices.some((n) => n.user_id === viewer)).toBe(false);
    expect(notices.find((n) => n.user_id === secondAdmin)?.detail).toMatchObject({
      provider: 'pos_kiotviet',
      reason: 'owner_left',
    });
  });
});
