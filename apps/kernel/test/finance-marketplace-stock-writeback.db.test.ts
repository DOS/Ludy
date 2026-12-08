// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB tests for Marketplace Stock Write-Back Core (#7360, Build 14e-1, Refs #2525, #2499) on real PostgreSQL 17:
// - per-connection opt-in switch (owner/admin only, default false);
// - explicit SKU listing mapping save & list (owner/admin/member write, viewer read only);
// - deterministic preview blockers (BLOCKED_WRITEBACK_DISABLED, BLOCKED_NEGATIVE_STOCK, BLOCKED_UNCONFIRMED_ORDERS) & WARN_ZERO_OUT;
// - digest-bound R2 external push_queue (stale digest -> 409 MARKETPLACE_STOCK_PUSH_STALE);
// - commit-before-send worker job (runMarketplaceStockPush) with offline sandbox writer covering succeeded, failed, and ambiguous fates;
// - org_purge deletes marketplace_stock_push_item, marketplace_stock_push_batch, and marketplace_stock_listing cleanly.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, DomainError, parseVaultKey, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  sandboxMarketplaceStockWriter,
  type MarketplaceStockListingView,
  type MarketplaceStockPushBatchDetail,
  type MarketplaceStockPushBatchSummary,
  type MarketplaceStockPushQueued,
  type StockWritebackPreview,
} from '@ludy/mod-finance';
import { runMarketplaceStockPush } from '../src/marketplace-stock-push-job.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('marketplace stock write-back core (#7360)', () => {
  const dbName = `ludy_test_mpstock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let broker: CredentialVault;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, values)).rows);

  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@mpstock.test`, name: null });

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; entityId: string };

  async function setupOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Shop Ton Kho ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      ),
    );
    const [le] = await rows<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]);
    return { orgId, owner, admin: adminUser, member, viewer, entityId: le?.id ?? '' };
  }

  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asMfa(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  async function seedSandboxConnection(o: Org, platform: 'shopee' | 'tiktok_shop' | 'lazada' = 'shopee'): Promise<string> {
    const provider = 'marketplace_sandbox';
    const externalAccountId = `sandbox-${platform}-${randomUUID().slice(0, 8)}`;
    const sealed = broker.seal('sandbox-secret', { orgId: o.orgId, provider, externalAccountId });
    const channelId = randomUUID();
    const connId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, $3, $4, 'Sandbox Shop', 'active', $5)`,
        [o.orgId, channelId, provider, externalAccountId, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.credential (org_id, connection_id, key_id, envelope)
         VALUES ($1, $2, $3, $4)`,
        [o.orgId, channelId, sealed.keyId, sealed.envelope],
      );
      await c.query(
        `INSERT INTO ludy_finance.marketplace_connection (org_id, id, legal_entity_id, channel_connection_id, provider, platform, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [o.orgId, connId, o.entityId, channelId, provider, platform, o.owner],
      );
    });
    return connId;
  }

  async function seedItemAndStock(o: Org, code: string, qty: string): Promise<string> {
    const item = await execute<{ id: string }>(o, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: o.entityId,
      code,
      name: `San pham ${code}`,
      unit: 'cai',
      stockAccount: '156',
      trade: 'goods',
    });
    if (qty !== '0') {
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, created_by)
           VALUES ($1, $2, $3, '2026-12-01', $4::numeric, 'manual', $5)`,
          [o.orgId, o.entityId, item.id, qty, o.owner],
        ),
      );
    }
    return item.id;
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const bootstrap = new pg.Client({ connectionString: base.toString() });
    await bootstrap.connect();
    await bootstrap.query(`CREATE DATABASE ${dbName}`);
    await bootstrap.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const pw = `pw_${randomUUID().replace(/-/g, '')}`;
    await setRolePasswords(adminUrl, { ludy_app: pw, ludy_worker: pw });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = pw;
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const workerConnUrl = new URL(adminUrl);
    workerConnUrl.username = 'ludy_worker';
    workerConnUrl.password = pw;
    workerPool = createPool({ connectionString: workerConnUrl.toString(), max: 2 });
    const noopStore: BlobStore = {
      put: async () => '',
      get: async () => new Uint8Array(),
      delete: async () => {},
    };
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, orgPurgeCommand({ store: noopStore })],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    broker = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  }, 60_000);

  afterAll(async () => {
    if (workerPool) await workerPool.end();
    if (pool) await pool.end();
    if (ADMIN) {
      const base = new URL(ADMIN);
      const client = new pg.Client({ connectionString: base.toString() });
      await client.connect();
      await client.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await client.end();
    }
  }, 30_000);

  it('enforces RBAC, opt-in default false, blockers, WARN_ZERO_OUT, stale digest 409, and worker outcomes', async () => {
    const o = await setupOrg();
    const connId = await seedSandboxConnection(o, 'shopee');
    const itemOk = await seedItemAndStock(o, 'SP-OK', '12.5000');
    const itemFail = await seedItemAndStock(o, 'SP-FAIL', '8');
    const itemAmb = await seedItemAndStock(o, 'SP-AMB', '5');
    const itemNeg = await seedItemAndStock(o, 'SP-NEG', '-2');

    // Member cannot toggle connection stock write-back opt-in; owner can.
    await expect(
      execute(o, 'finance.marketplace_connection.set_stock_writeback', { connectionId: connId, enabled: true }, o.member),
    ).rejects.toThrow(DomainError);

    // Member can save SKU listings; viewer cannot.
    const lOk = await execute<{ id: string; created: boolean }>(
      o,
      'finance.marketplace_stock_listing.save',
      {
        connectionId: connId,
        itemId: itemOk,
        platformItemId: 'ITEM-1',
        platformSkuId: 'SKU-OK-1',
        sellerSku: 'SP-OK',
        safetyBuffer: 2,
        enabled: true,
      },
      o.member,
    );
    expect(lOk.created).toBe(true);

    await expect(
      execute(
        o,
        'finance.marketplace_stock_listing.save',
        {
          connectionId: connId,
          itemId: itemOk,
          platformItemId: 'ITEM-2',
          platformSkuId: 'SKU-VIEWER',
          safetyBuffer: 0,
          enabled: true,
        },
        o.viewer,
      ),
    ).rejects.toThrow(DomainError);

    // Viewer can list mappings.
    const listed = await query<MarketplaceStockListingView[]>(o, 'finance.marketplace_stock_listing.list', { connectionId: connId }, o.viewer);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.onHand).toBe('12.5000');

    // Default stock_writeback_enabled = false -> BLOCKED_WRITEBACK_DISABLED.
    const blockedPreview = await query<StockWritebackPreview>(o, 'finance.marketplace_stock.preview', {
      connectionId: connId,
      providerEnabled: true,
    });
    expect(blockedPreview.canQueue).toBe(false);
    expect(blockedPreview.items[0]?.blockers).toContain('BLOCKED_WRITEBACK_DISABLED');

    // Enable write-back as owner.
    const toggled = await execute<{ stockWritebackEnabled: boolean }>(o, 'finance.marketplace_connection.set_stock_writeback', {
      connectionId: connId,
      enabled: true,
    });
    expect(toggled.stockWritebackEnabled).toBe(true);

    // Negative stock listing triggers BLOCKED_NEGATIVE_STOCK.
    const lNeg = await execute<{ id: string }>(o, 'finance.marketplace_stock_listing.save', {
      connectionId: connId,
      itemId: itemNeg,
      platformItemId: 'ITEM-NEG',
      platformSkuId: 'SKU-NEG',
      safetyBuffer: 0,
      enabled: true,
    });
    const negPreview = await query<StockWritebackPreview>(o, 'finance.marketplace_stock.preview', {
      connectionId: connId,
      listingIds: [lNeg.id],
      providerEnabled: true,
    });
    expect(negPreview.canQueue).toBe(false);
    expect(negPreview.items[0]?.blockers).toContain('BLOCKED_NEGATIVE_STOCK');

    // Unconfirmed placed order line triggers BLOCKED_UNCONFIRMED_ORDERS.
    const orderId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no, ordered_at)
         VALUES ($1, $2, $3, 'shopee', 'ORD-UNCONFIRMED-1', '2026-12-02')`,
        [o.orgId, orderId, o.entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.channel_order_line (org_id, legal_entity_id, order_id, line_key, sku, item_name, quantity, unit_price, amount, stage, source_sha256, source_row)
         VALUES ($1, $2, $3, 'L1', 'SP-OK', 'San pham SP-OK', 1, 100000, 100000, 'placed', repeat('a', 64), 1)`,
        [o.orgId, o.entityId, orderId],
      );
    });
    const unconfPreview = await query<StockWritebackPreview>(o, 'finance.marketplace_stock.preview', {
      connectionId: connId,
      listingIds: [lOk.id],
      providerEnabled: true,
    });
    expect(unconfPreview.canQueue).toBe(false);
    expect(unconfPreview.items[0]?.blockers).toContain('BLOCKED_UNCONFIRMED_ORDERS');

    // Mark order cancelled so blocker clears.
    await admin((c) => c.query("UPDATE ludy_finance.channel_order_line SET stage = 'cancelled' WHERE org_id = $1 AND order_id = $2", [o.orgId, orderId]));

    // Disable negative listing and add FAIL_ and AMBIGUOUS_ listings.
    await execute(o, 'finance.marketplace_stock_listing.save', {
      id: lNeg.id,
      connectionId: connId,
      itemId: itemNeg,
      platformItemId: 'ITEM-NEG',
      platformSkuId: 'SKU-NEG',
      safetyBuffer: 0,
      enabled: false,
    });
    await execute(o, 'finance.marketplace_stock_listing.save', {
      connectionId: connId,
      itemId: itemFail,
      platformItemId: 'ITEM-FAIL',
      platformSkuId: 'FAIL_SKU_1',
      safetyBuffer: 1,
      enabled: true,
    });
    await execute(o, 'finance.marketplace_stock_listing.save', {
      connectionId: connId,
      itemId: itemAmb,
      platformItemId: 'ITEM-AMB',
      platformSkuId: 'AMBIGUOUS_SKU_1',
      safetyBuffer: 0,
      enabled: true,
    });

    // Clean preview with 3 enabled listings.
    const cleanPreview = await query<StockWritebackPreview>(o, 'finance.marketplace_stock.preview', {
      connectionId: connId,
      providerEnabled: true,
    });
    expect(cleanPreview.canQueue).toBe(true);
    expect(cleanPreview.totalItems).toBe(3);

    // Stale digest throws 409 MARKETPLACE_STOCK_PUSH_STALE.
    await expect(
      execute(o, 'finance.marketplace_stock.push_queue', {
        connectionId: connId,
        batchDigest: '0'.repeat(64),
        providerEnabled: true,
      }),
    ).rejects.toMatchObject({ code: 'MARKETPLACE_STOCK_PUSH_STALE', status: 409 });

    // Member cannot queue R2 external push.
    await expect(
      execute(
        o,
        'finance.marketplace_stock.push_queue',
        { connectionId: connId, batchDigest: cleanPreview.batchDigest, providerEnabled: true },
        o.member,
      ),
    ).rejects.toThrow(DomainError);

    // Owner queues with matching digest.
    const queued = await execute<MarketplaceStockPushQueued>(o, 'finance.marketplace_stock.push_queue', {
      connectionId: connId,
      batchDigest: cleanPreview.batchDigest,
      providerEnabled: true,
    });
    expect(queued.status).toBe('queued');
    expect(queued.totalItems).toBe(3);

    // Run commit-before-send worker with offline sandbox writer.
    const run = await runMarketplaceStockPush(
      { runtime: workerRt, broker, writers: { sandbox: sandboxMarketplaceStockWriter } },
      { orgId: o.orgId, connectionId: connId, batchId: queued.batchId },
    );
    expect(run.processed).toBe(3);
    expect(run.succeeded).toBe(1);
    expect(run.failed).toBe(1);
    expect(run.ambiguous).toBe(1);

    // Verify batch roll-up and per-item fates.
    const batches = await query<MarketplaceStockPushBatchSummary[]>(o, 'finance.marketplace_stock.push_list', { connectionId: connId });
    expect(batches).toHaveLength(1);
    expect(batches[0]?.status).toBe('partial');
    expect(batches[0]?.succeededItems).toBe(1);
    expect(batches[0]?.failedItems).toBe(1);
    expect(batches[0]?.ambiguousItems).toBe(1);

    const detail = await query<MarketplaceStockPushBatchDetail>(o, 'finance.marketplace_stock.push_get', { batchId: queued.batchId });
    expect(detail.items.find((i) => i.platformSkuId === 'SKU-OK-1')?.status).toBe('succeeded');
    expect(detail.items.find((i) => i.platformSkuId === 'FAIL_SKU_1')?.status).toBe('failed');
    expect(detail.items.find((i) => i.platformSkuId === 'AMBIGUOUS_SKU_1')?.status).toBe('ambiguous');

    // Re-running worker does NOT auto-retry ambiguous or failed items.
    const secondRun = await runMarketplaceStockPush(
      { runtime: workerRt, broker, writers: { sandbox: sandboxMarketplaceStockWriter } },
      { orgId: o.orgId, connectionId: connId, batchId: queued.batchId },
    );
    expect(secondRun.processed).toBe(0);
    expect(secondRun.stoppedReason).toBe('nothing');

    // Updating safety_buffer to >= on_hand raises WARN_ZERO_OUT because last_pushed_quantity = 10 > 0.
    await execute(o, 'finance.marketplace_stock_listing.save', {
      id: lOk.id,
      connectionId: connId,
      itemId: itemOk,
      platformItemId: 'ITEM-1',
      platformSkuId: 'SKU-OK-1',
      sellerSku: 'SP-OK',
      safetyBuffer: 20,
      enabled: true,
    });
    const zeroPreview = await query<StockWritebackPreview>(o, 'finance.marketplace_stock.preview', {
      connectionId: connId,
      listingIds: [lOk.id],
      providerEnabled: true,
    });
    expect(zeroPreview.zeroOutWarningCount).toBe(1);
    expect(zeroPreview.items[0]?.pushableQuantity).toBe(0);
    expect(zeroPreview.items[0]?.warnings).toEqual(['WARN_ZERO_OUT']);

    // Verify org_purge removes marketplace_stock_push_item, marketplace_stock_push_batch, and marketplace_stock_listing cleanly.
    const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1 AND status = 'active'`, [o.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb)`,
        [o.orgId, fortyDaysAgo, o.owner, randomUUID(), 'a'.repeat(64)],
      );
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'system', NULL, 'kernel.org.export.record', $3, 'ok', $4, $5::jsonb)`,
        [o.orgId, fortyDaysAgo, randomUUID(), 'b'.repeat(64), JSON.stringify({ format: 'crove.org-export.v2', file_count: 1 })],
      );
    });
    const purged = await workerRt.execute<{ counts: { deleted: Record<string, number> } }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'test-marketplace-stock-writeback' },
      { actor: { type: 'system', component: 'operator' }, orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(purged.counts.deleted['ludy_finance.marketplace_stock_push_item']).toBe(3);
    expect(purged.counts.deleted['ludy_finance.marketplace_stock_push_batch']).toBe(1);
    expect(purged.counts.deleted['ludy_finance.marketplace_stock_listing']).toBe(4);

    const [listingCnt] = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.marketplace_stock_listing WHERE org_id = $1', [o.orgId]);
    const [batchCnt] = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.marketplace_stock_push_batch WHERE org_id = $1', [o.orgId]);
    const [itemCnt] = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.marketplace_stock_push_item WHERE org_id = $1', [o.orgId]);
    expect(Number(listingCnt?.n ?? -1)).toBe(0);
    expect(Number(batchCnt?.n ?? -1)).toBe(0);
    expect(Number(itemCnt?.n ?? -1)).toBe(0);
  });
});
