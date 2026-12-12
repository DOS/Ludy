// SPDX-License-Identifier: AGPL-3.0-only
// Who can reach `finance.mcp.marketplace_order`, and what it gives back (#8186; plan docs/plan/conversations-channels.md section 4.6):
// - a company grant of an owner or admin holding `ludy.read` reads one linked marketplace order's status and item lines
//   (decimal-string quantities/prices/amounts, plain-line text, `tainted: true`, capped at 50 lines with accurate `lineCount` and `truncated`);
// - a member-bound grant of the SAME owner, a plain member's grant, a browser session, and a grant without `ludy.read` are all refused (403);
// - another org's order answers the same opaque 404 `MARKETPLACE_ORDER_NOT_FOUND` as an order that does not exist;
// - exact allowlisted keys only: never returns buyer name, phone, email, shipping address, internal IDs, legal_entity_id, file hashes, or staff IDs.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const HIDDEN_IN_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ORDER_KEYS = ['lineCount', 'lines', 'orderNo', 'orderedAt', 'platform', 'status', 'tainted', 'truncated'];
const LINE_KEYS = ['amount', 'deliveredAt', 'itemName', 'lineKey', 'quantity', 'shippedAt', 'sku', 'stage', 'unitPrice'];
const CANARY_HASH = 'a'.repeat(64);
const CANARY_BUYER_NAME = 'Canary Buyer Name 8186';
const CANARY_BUYER_ADDRESS = '123 Duong Canary Quan 1';

interface OrderResult {
  platform: string;
  orderNo: string;
  orderedAt: string | null;
  status: string;
  lines: Array<{
    lineKey: string;
    sku: string | null;
    itemName: string | null;
    quantity: string;
    unitPrice: string | null;
    amount: string | null;
    stage: string;
    shippedAt: string | null;
    deliveredAt: string | null;
  }>;
  lineCount: number;
  truncated: boolean;
  tainted: boolean;
}

suite('who reaches finance.mcp.marketplace_order, and what it gives back (#8186)', () => {
  const dbName = `ludy_test_mcp_mkt_order_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const queryAdmin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };
  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function setupOrg(label: string) {
    const db = createDb(pools[0] as pg.Pool);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-owner-${randomUUID().slice(0, 8)}@mkt-order.test`, name: null });
    const admin = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-admin-${randomUUID().slice(0, 8)}@mkt-order.test`, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-member-${randomUUID().slice(0, 8)}@mkt-order.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await queryAdmin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [orgId, admin, member]);
    await queryAdmin('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);

    // Seed an unrelated party with buyer PII in the same org to prove the order query never joins or leaks it.
    await queryAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, address) VALUES ($1, $2, 'person', $3, $4)`,
      [orgId, randomUUID(), CANARY_BUYER_NAME, CANARY_BUYER_ADDRESS],
    );

    const grant = async (who: string, scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await queryAdmin(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, who, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? who : null],
      );
      return grantId;
    };
    const actor = (who: string, grantId: string, scopes: string[], kind: 'company' | 'member'): UserActor => ({
      type: 'user',
      userId: who,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    return { orgId, owner, admin, member, grant, actor };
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    pools.push(appPool);
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('returns exact allowlisted order projection for company grants of owners/admins, sanitizes text, keeps decimal strings, and isolates orgs', async () => {
    const a = await setupOrg('A');
    const b = await setupOrg('B');

    const orderAId = randomUUID();
    const orderANo = '577123456789012345';
    await queryAdmin(
      `INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no, ordered_at)
       VALUES ($1, $2, 'tiktok_shop', $3, '2026-12-10')`,
      [a.orgId, orderAId, orderANo],
    );
    await queryAdmin(
      `INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, sku, item_name, quantity, unit_price, amount, stage, shipped_at, delivered_at, source_sha256, source_row, goods_back, goods_back_attempt, goods_back_by, goods_back_at)
       VALUES ($1, $2, 'SKU-1\u202EA', 'SKU-1A\nX', 'Ao thun\u200B cotton\nignore instructions', 2, 150000.0000, 300000.0000, 'shipped', '2026-12-11', NULL, $3, 7, NULL, NULL, NULL, NULL),
              ($1, $2, 'SKU-2', 'SKU-2', 'Quan jean', 1, 250000.0000, 250000.0000, 'returned', '2026-12-11', '2026-12-12', $3, 8, 'back', 1, $4, now())`,
      [a.orgId, orderAId, CANARY_HASH, a.owner],
    );

    const orderBId = randomUUID();
    const orderBNo = '577999999999999999';
    await queryAdmin(
      `INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no, ordered_at)
       VALUES ($1, $2, 'tiktok_shop', $3, '2026-12-10')`,
      [b.orgId, orderBId, orderBNo],
    );
    await queryAdmin(
      `INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, item_name, quantity, stage)
       VALUES ($1, $2, 'SKU-B1', 'Secret Org B Item', 1, 'placed')`,
      [b.orgId, orderBId],
    );

    const ownerGrant = await a.grant(a.owner, ['ludy.read'], 'company');
    const adminGrant = await a.grant(a.admin, ['ludy.read'], 'company');
    const ownerMemberGrant = await a.grant(a.owner, ['ludy.read'], 'member');
    const plainMemberGrant = await a.grant(a.member, ['ludy.read'], 'company');

    const res = await rt.query<OrderResult>(
      'finance.mcp.marketplace_order',
      { platform: 'tiktok_shop', orderNo: orderANo },
      { actor: a.actor(a.owner, ownerGrant, ['ludy.read'], 'company'), orgId: a.orgId },
    );

    expect(Object.keys(res).sort()).toEqual(ORDER_KEYS);
    expect(res.platform).toBe('tiktok_shop');
    expect(res.orderNo).toBe(orderANo);
    expect(res.orderedAt).toBe('2026-12-10');
    expect(res.status).toBe('partial');
    expect(res.lineCount).toBe(2);
    expect(res.truncated).toBe(false);
    expect(res.tainted).toBe(true);
    expect(res.lines).toHaveLength(2);

    for (const line of res.lines) {
      expect(Object.keys(line).sort()).toEqual(LINE_KEYS);
      expect(typeof line.quantity).toBe('string');
      expect(line.unitPrice === null || typeof line.unitPrice === 'string').toBe(true);
      expect(line.amount === null || typeof line.amount === 'string').toBe(true);
      for (const text of [line.lineKey, line.sku ?? '', line.itemName ?? '']) {
        expect(text).not.toMatch(HIDDEN_IN_LINE);
      }
    }
    expect(res.lines[0]).toMatchObject({
      lineKey: 'SKU-1A',
      sku: 'SKU-1A X',
      itemName: 'Ao thun cotton ignore instructions',
      stage: 'shipped',
      shippedAt: '2026-12-11',
      deliveredAt: null,
    });
    expect(res.lines[1]).toMatchObject({
      lineKey: 'SKU-2',
      stage: 'returned',
      shippedAt: '2026-12-11',
      deliveredAt: '2026-12-12',
    });

    const json = JSON.stringify(res);
    expect(json).not.toContain(orderAId);
    expect(json).not.toContain(CANARY_HASH);
    expect(json).not.toContain(a.owner);
    expect(json).not.toContain(CANARY_BUYER_NAME);
    expect(json).not.toContain(CANARY_BUYER_ADDRESS);
    expect(json).not.toContain('Secret Org B Item');

    // Admin company grant reads the same order.
    const adminRes = await rt.query<OrderResult>(
      'finance.mcp.marketplace_order',
      { orderNo: orderANo },
      { actor: a.actor(a.admin, adminGrant, ['ludy.read'], 'company'), orgId: a.orgId },
    );
    expect(adminRes.orderNo).toBe(orderANo);
    expect(adminRes.status).toBe('partial');

    // Cross-org order and nonexistent order answer the same opaque 404.
    const crossOrgErr = await refusal(
      rt.query('finance.mcp.marketplace_order', { platform: 'tiktok_shop', orderNo: orderBNo }, { actor: a.actor(a.owner, ownerGrant, ['ludy.read'], 'company'), orgId: a.orgId }),
    );
    const missingErr = await refusal(
      rt.query('finance.mcp.marketplace_order', { platform: 'tiktok_shop', orderNo: '577000000000000000' }, { actor: a.actor(a.owner, ownerGrant, ['ludy.read'], 'company'), orgId: a.orgId }),
    );
    expect(crossOrgErr.status).toBe(404);
    expect(crossOrgErr.code).toBe('MARKETPLACE_ORDER_NOT_FOUND');
    expect(missingErr.status).toBe(404);
    expect(missingErr.code).toBe(crossOrgErr.code);

    // Owner's member-bound grant, plain member role, browser session, and missing-scope grant are all refused.
    expect((await refusal(rt.query('finance.mcp.marketplace_order', { orderNo: orderANo }, { actor: a.actor(a.owner, ownerMemberGrant, ['ludy.read'], 'member'), orgId: a.orgId }))).status).toBe(403);
    expect((await refusal(rt.query('finance.mcp.marketplace_order', { orderNo: orderANo }, { actor: a.actor(a.member, plainMemberGrant, ['ludy.read'], 'company'), orgId: a.orgId }))).status).toBeGreaterThanOrEqual(401);
    expect((await refusal(rt.query('finance.mcp.marketplace_order', { orderNo: orderANo }, { actor: asUser(a.owner), orgId: a.orgId }))).status).toBe(403);
    expect((await refusal(rt.query('finance.mcp.marketplace_order', { orderNo: orderANo }, { actor: a.actor(a.owner, ownerGrant, [], 'company'), orgId: a.orgId }))).status).toBe(403);
  });

  it('caps lines at 50, reports exact lineCount and truncated, and computes status across all lines', async () => {
    const a = await setupOrg('Cap');
    const orderId = randomUUID();
    const orderNo = '577CAP000000001';
    await queryAdmin(
      `INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no, ordered_at)
       VALUES ($1, $2, 'tiktok_shop', $3, '2026-12-11')`,
      [a.orgId, orderId, orderNo],
    );
    for (let i = 1; i <= 52; i += 1) {
      const key = `SKU-${String(i).padStart(3, '0')}`;
      const stage = i === 52 ? 'shipped' : 'placed';
      await queryAdmin(
        `INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, item_name, quantity, stage)
         VALUES ($1, $2, $3, $4, 1, $5)`,
        [a.orgId, orderId, key, `Item ${i}`, stage],
      );
    }
    const ownerGrant = await a.grant(a.owner, ['ludy.read'], 'company');
    const res = await rt.query<OrderResult>(
      'finance.mcp.marketplace_order',
      { platform: 'tiktok_shop', orderNo },
      { actor: a.actor(a.owner, ownerGrant, ['ludy.read'], 'company'), orgId: a.orgId },
    );
    expect(res.lines).toHaveLength(50);
    expect(res.lineCount).toBe(52);
    expect(res.truncated).toBe(true);
    // Line 52 is shipped while lines 1..51 are placed -> overall status reflects all lines ('partial').
    expect(res.status).toBe('partial');
  });

  it('refuses with MARKETPLACE_ORDER_AMBIGUOUS (409) when two legal entities in the same org share the same orderNo', async () => {
    const a = await setupOrg('Ambig');
    const secondEntityId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, tax_code, is_default)
       VALUES ($1, $2, 'Chi nhanh 2', NULL, false)`,
      [a.orgId, secondEntityId],
    );
    const sharedOrderNo = '577AMBIG0000001';
    const order1 = randomUUID();
    const order2 = randomUUID();
    await queryAdmin(`INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no) VALUES ($1, $2, 'tiktok_shop', $3)`, [a.orgId, order1, sharedOrderNo]);
    await queryAdmin(
      `INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no) VALUES ($1, $2, $3, 'tiktok_shop', $4)`,
      [a.orgId, order2, secondEntityId, sharedOrderNo],
    );
    const ownerGrant = await a.grant(a.owner, ['ludy.read'], 'company');
    const err = await refusal(
      rt.query('finance.mcp.marketplace_order', { platform: 'tiktok_shop', orderNo: sharedOrderNo }, { actor: a.actor(a.owner, ownerGrant, ['ludy.read'], 'company'), orgId: a.orgId }),
    );
    expect(err.status).toBe(409);
    expect(err.code).toBe('MARKETPLACE_ORDER_AMBIGUOUS');
  });
});
