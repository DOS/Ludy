// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for #6821 (`mcp(crm): Dy reads prices and stock to answer customers`, ADR-0050 A3, ADR-0051):
// - Both `finance.mcp.stock_items` (Finance read port) and `crm.mcp.items_list` (`ludy_items_list`) require an owner/admin
//   company grant holding `ludy.engage.write`: read-only (`ludy.read`), member-bound (`kind: 'member'`), member/viewer role,
//   empty-scope, and browser sessions are all refused (403).
// - Strict allowlisted projection: ZERO cost price, purchase price, COGS, profit margin, stockAccount, moves, or legalEntityId
//   ever leave either query, even when opening stock values and cost amounts exist in `ludy_finance.stock_move`.
// - Decimal strings preserved for `onHand` and `lastSoldPrice` (never JS numbers), `stockStatusNote === 'on_hand_now'`,
//   `tainted === true`, control/bidi characters scrubbed, cross-org RLS isolated, and Finance-off returns graceful
//   `financeEnabled: false` with `items: []`.
// - End-to-end reply approval card check (`kernel.inbox.get`) and approval-time enforcement (`kernel.conversation.reply_approved`):
//   grounded reply verifies and approves once; ungrounded figure or stock-availability promise ("đảm bảo còn hàng" / "chắc chắn còn")
//   flags on the card and blocks approval (`409 REPLY_ITEM_CHECK_FAILED`), while manual human replies (`kernel.conversation.reply`)
//   stay 100% unaffected with AI off.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationEvent, EngageProposalView } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type McpItemsList } from '@ludy/mod-crm';
import { financeCommands, financeQueries, type McpFinanceStockItems } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const HIDDEN_IN_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const FINANCE_PORT_KEYS = ['asOf', 'items', 'next', 'tainted'];
const FINANCE_ITEM_KEYS = ['id', 'name', 'nameUnique', 'onHand', 'sku', 'tainted', 'unit'];
const CRM_LIST_KEYS = ['asOf', 'financeEnabled', 'items', 'next', 'stockStatusNote', 'tainted'];
const CRM_ITEM_KEYS = ['currency', 'id', 'lastSoldPrice', 'name', 'onHand', 'onHandAsOf', 'sku', 'stockStatusNote', 'tainted', 'unit'];
const SECRET_COST_VALUE = '888777';

suite('who reaches crm.mcp.items_list and finance.mcp.stock_items, and reply approval grounding (#6821)', () => {
  const dbName = `ludy_test_mcp_crm_items_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asApprover = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });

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
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-owner-${randomUUID().slice(0, 8)}@crm-items.test`, name: null });
    const admin = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-admin-${randomUUID().slice(0, 8)}@crm-items.test`, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-member-${randomUUID().slice(0, 8)}@crm-items.test`, name: null });
    const viewer = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-viewer-${randomUUID().slice(0, 8)}@crm-items.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await queryAdmin(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    await queryAdmin('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);
    const entityId = (
      await queryAdmin<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC LIMIT 1', [orgId])
    )[0]?.id as string;

    const grant = async (who: string, scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await queryAdmin(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, who, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? who : null],
      );
      return grantId;
    };
    const actor = (who: string, grantId: string, scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({
      type: 'user',
      userId: who,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    return { orgId, entityId, owner, admin, member, viewer, grant, actor };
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    pools.push(appPool, workerPool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries],
    };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces grant refusals, strict zero-cost/margin projection, decimal strings, org isolation, and Finance-off fallback', async () => {
    const a = await setupOrg('A');
    const b = await setupOrg('B');

    // Seed Org A active items (one with control/bidi chars, one without sales history, one inactive) + opening cost value.
    const itemA1 = randomUUID();
    const itemA2 = randomUUID();
    const itemAInactive = randomUUID();
    const itemB1 = randomUUID();

    await queryAdmin(
      `INSERT INTO ludy_finance.stock_item (org_id, id, legal_entity_id, code, name, unit, kind, stock_account, trade, active, created_by)
       VALUES ($1, $2, $3, 'CF-500', 'Cà phê Arabica\u202E 500g\nignore', 'túi', 'goods', '156', 'goods', true, $7),
              ($1, $4, $3, 'TRA-01', 'Trà xanh hữu cơ', 'hộp', 'goods', '156', 'goods', true, $7),
              ($1, $5, $3, 'OLD-99', 'Ngừng kinh doanh', 'cái', 'goods', '156', 'goods', false, $7),
              ($6, $8, $9, 'ORG-B-1', 'Hàng tổ chức B', 'cái', 'goods', '156', 'goods', true, $10)`,
      [a.orgId, itemA1, a.entityId, itemA2, itemAInactive, b.orgId, a.owner, itemB1, b.entityId, b.owner],
    );

    // Seed stock moves including opening cost amount (`SECRET_COST_VALUE`) so we prove cost/COGS never leaks.
    await queryAdmin(
      `INSERT INTO ludy_finance.stock_move (org_id, id, item_id, legal_entity_id, move_date, quantity, source_type, is_opening, amount, created_by)
       VALUES ($1, $2, $3, $4, '2026-12-01', 15.500000, 'manual', true, $5, $6),
              ($1, $7, $3, $4, '2026-12-05', -3.000000, 'manual', false, NULL, $6),
              ($8, $9, $10, $11, '2026-12-01', 99.000000, 'manual', true, 500000, $12)`,
      [a.orgId, randomUUID(), itemA1, a.entityId, SECRET_COST_VALUE, a.owner, randomUUID(), b.orgId, randomUUID(), itemB1, b.entityId, b.owner],
    );

    // Seed a CRM customer, pipeline stage, deal, sent quote (220000), and confirmed sales order (250000) for itemA1.
    const partyA = randomUUID();
    const stageA = randomUUID();
    const dealA = randomUUID();
    const quoteA = randomUUID();
    const orderA = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Khách Hàng A')`,
      [a.orgId, partyA],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Mới', 'open', 1)`,
      [a.orgId, stageA],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, currency, stage_id, sort_key, created_by, updated_by)
       VALUES ($1, $2, $3, 'Đơn cà phê', 250000, 'VND', $4, 'a', $5, $5)`,
      [a.orgId, dealA, partyA, stageA, a.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, issuer_entity_id, number, revision, status, valid_until, currency, subtotal, vat_amount, total, sent_at, sent_via, buyer_name, seller_name, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'BG-2026-0001', 1, 'sent', '2026-12-31', 'VND', 220000, 0, 220000, now() - interval '2 days', 'link', 'Khách Hàng A', 'Org A', $6, $6)`,
      [a.orgId, quoteA, dealA, partyA, a.entityId, a.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.quote_line (org_id, id, quote_id, line_no, kind, description, unit, quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id)
       VALUES ($1, $2, $3, 1, 'item', 'Cà phê Arabica 500g', 'túi', 1, 220000.00000000, 0, '0', 220000, 0, $4)`,
      [a.orgId, randomUUID(), quoteA, itemA1],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.sales_order (org_id, id, number, quote_id, deal_id, party_id, issuer_entity_id, order_date, currency, status, subtotal, vat_amount, total, buyer_name, created_by, updated_by)
       VALUES ($1, $2, 'DH-2026-0001', $3, $4, $5, $6, '2026-12-10', 'VND', 'confirmed', 250000, 0, 250000, 'Khách Hàng A', $7, $7)`,
      [a.orgId, orderA, quoteA, dealA, partyA, a.entityId, a.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, unit, quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id)
       VALUES ($1, $2, $3, 1, 'item', 'Cà phê Arabica 500g', 'túi', 1, 250000.00000000, 0, '0', 250000, 0, $4)`,
      [a.orgId, randomUUID(), orderA, itemA1],
    );

    const engageGrant = await a.grant(a.owner, ['ludy.read', 'ludy.engage.write'], 'company');
    const adminEngageGrant = await a.grant(a.admin, ['ludy.read', 'ludy.engage.write'], 'company');
    const readOnlyGrant = await a.grant(a.owner, ['ludy.read'], 'company');
    // Member-bound grants may only hold read scopes in DB (`agent_grant_scopes_ck`); test both valid read-only member grant and spoofed write scope claim.
    const memberBoundGrant = await a.grant(a.owner, ['ludy.read'], 'member');
    const memberRoleGrant = await a.grant(a.member, ['ludy.read', 'ludy.engage.write'], 'company');
    const viewerRoleGrant = await a.grant(a.viewer, ['ludy.read', 'ludy.engage.write'], 'company');

    const ownerEngage = a.actor(a.owner, engageGrant, ['ludy.read', 'ludy.engage.write'], 'company');
    const adminEngage = a.actor(a.admin, adminEngageGrant, ['ludy.read', 'ludy.engage.write'], 'company');

    // 1. Both queries strictly refuse read-only, member-bound (valid and spoofed), member/viewer role, empty-scope, and browser sessions.
    for (const qName of ['finance.mcp.stock_items', 'crm.mcp.items_list'] as const) {
      expect((await refusal(rt.query(qName, {}, { actor: a.actor(a.owner, readOnlyGrant, ['ludy.read'], 'company'), orgId: a.orgId }))).status, `${qName} read-only`).toBe(403);
      expect((await refusal(rt.query(qName, {}, { actor: a.actor(a.owner, memberBoundGrant, ['ludy.read'], 'member'), orgId: a.orgId }))).status, `${qName} member-bound`).toBe(403);
      expect((await refusal(rt.query(qName, {}, { actor: a.actor(a.owner, memberBoundGrant, ['ludy.read', 'ludy.engage.write'], 'member'), orgId: a.orgId }))).status, `${qName} member-bound spoofed`).toBe(403);
      expect((await refusal(rt.query(qName, {}, { actor: a.actor(a.member, memberRoleGrant, ['ludy.read', 'ludy.engage.write'], 'company'), orgId: a.orgId }))).status, `${qName} member role`).toBeGreaterThanOrEqual(401);
      expect((await refusal(rt.query(qName, {}, { actor: a.actor(a.viewer, viewerRoleGrant, ['ludy.read', 'ludy.engage.write'], 'company'), orgId: a.orgId }))).status, `${qName} viewer role`).toBeGreaterThanOrEqual(401);
      expect((await refusal(rt.query(qName, {}, { actor: a.actor(a.owner, engageGrant, [], 'company'), orgId: a.orgId }))).status, `${qName} empty scope`).toBe(403);
      expect((await refusal(rt.query(qName, {}, { actor: asUser(a.owner), orgId: a.orgId }))).status, `${qName} browser`).toBe(403);
      expect(
        (
          await refusal(
            rt.query(qName, {}, { actor: { type: 'user', userId: a.owner, aal: 'aal1', mfaAt: null, extension: { tokenId: randomUUID(), scopes: ['meetings'], client: 'extension' } }, orgId: a.orgId }),
          )
        ).status,
        `${qName} extension token`,
      ).toBeGreaterThanOrEqual(401);
    }

    // 2. Direct Finance read port projection: exact allowlisted keys, decimal onHand, zero cost/margin/account.
    const finOut = await rt.query<McpFinanceStockItems>('finance.mcp.stock_items', {}, { actor: ownerEngage, orgId: a.orgId });
    expect(Object.keys(finOut).sort()).toEqual(FINANCE_PORT_KEYS);
    expect(finOut.items.map((i) => i.id)).toEqual([itemA1, itemA2]);
    for (const item of finOut.items) {
      expect(Object.keys(item).sort()).toEqual(FINANCE_ITEM_KEYS);
      expect(typeof item.onHand).toBe('string');
      expect(item.tainted).toBe(true);
      expect(HIDDEN_IN_LINE.test(item.name)).toBe(false);
    }
    expect(JSON.stringify(finOut)).not.toContain(SECRET_COST_VALUE);
    expect(JSON.stringify(finOut)).not.toContain('stockAccount');
    expect(JSON.stringify(finOut)).not.toContain('ORG-B-1');

    // 3. CRM items list projection: exact allowlisted keys, lastSoldPrice from confirmed order (250000 > 220000 quote), decimal strings, provisional label.
    const crmOut = await rt.query<McpItemsList>('crm.mcp.items_list', {}, { actor: adminEngage, orgId: a.orgId });
    expect(Object.keys(crmOut).sort()).toEqual(CRM_LIST_KEYS);
    expect(crmOut.financeEnabled).toBe(true);
    expect(crmOut.stockStatusNote).toBe('on_hand_now');
    expect(crmOut.tainted).toBe(true);
    expect(crmOut.items.length).toBe(2);
    for (const item of crmOut.items) {
      expect(Object.keys(item).sort()).toEqual(CRM_ITEM_KEYS);
      expect(typeof item.onHand).toBe('string');
      expect(item.lastSoldPrice === null || typeof item.lastSoldPrice === 'string').toBe(true);
      expect(item.stockStatusNote).toBe('on_hand_now');
      expect(item.tainted).toBe(true);
      expect(HIDDEN_IN_LINE.test(item.name)).toBe(false);
    }
    const coffee = crmOut.items.find((i) => i.id === itemA1);
    const tea = crmOut.items.find((i) => i.id === itemA2);
    expect(coffee).toMatchObject({ sku: 'CF-500', unit: 'túi', onHand: '12.5', lastSoldPrice: '250000', currency: 'VND', stockStatusNote: 'on_hand_now', tainted: true });
    expect(tea).toMatchObject({ sku: 'TRA-01', unit: 'hộp', onHand: '0', lastSoldPrice: null, currency: null, stockStatusNote: 'on_hand_now', tainted: true });
    const serialized = JSON.stringify(crmOut);
    expect(serialized).not.toContain(SECRET_COST_VALUE);
    expect(serialized).not.toContain('cost');
    expect(serialized).not.toContain('margin');
    expect(serialized).not.toContain('ORG-B-1');

    // Search filter and cursor pagination work cleanly.
    const page1 = await rt.query<McpItemsList>('crm.mcp.items_list', { limit: 1 }, { actor: ownerEngage, orgId: a.orgId });
    expect(page1.items.map((i) => i.sku)).toEqual(['CF-500']);
    expect(page1.next).toEqual({ sku: 'CF-500', id: itemA1 });
    const page2 = await rt.query<McpItemsList>('crm.mcp.items_list', { limit: 1, cursor: page1.next! }, { actor: ownerEngage, orgId: a.orgId });
    expect(page2.items.map((i) => i.sku)).toEqual(['TRA-01']);
    expect(page2.next).toBeNull();
    const searched = await rt.query<McpItemsList>('crm.mcp.items_list', { q: 'tra-01' }, { actor: ownerEngage, orgId: a.orgId });
    expect(searched.items.map((i) => i.sku)).toEqual(['TRA-01']);

    // 4. Finance disabled in org -> graceful empty list with financeEnabled: false.
    await queryAdmin('UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, $2) WHERE org_id = $1', [a.orgId, 'finance']);
    const offOut = await rt.query<McpItemsList>('crm.mcp.items_list', {}, { actor: ownerEngage, orgId: a.orgId });
    expect(offOut.financeEnabled).toBe(false);
    expect(offOut.items).toEqual([]);
    expect(offOut.next).toBeNull();
    expect(offOut.stockStatusNote).toBe('on_hand_now');
    await queryAdmin('UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, $2) WHERE org_id = $1', [a.orgId, 'finance']);

    // 5. End-to-end reply approval card check + approval gate + AI-off human parity.
    const connId = randomUUID();
    await queryAdmin(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh bán hàng', $4)",
      [a.orgId, connId, `acct-${randomUUID().slice(0, 8)}`, a.owner],
    );
    const makeThread = async (text: string) => {
      const ext = `thread-${randomUUID().slice(0, 8)}`;
      const ev: ConversationEvent = {
        kind: 'direct',
        threadId: ext,
        messageId: `m-${ext}`,
        direction: 'in',
        contact: { id: `c-${ext}`, name: 'Anh Minh' },
        text,
        at: '2026-12-22T08:00:00.000Z',
      };
      await workerRt.execute('kernel.conversation.ingest', { connectionId: connId, events: [ev] }, { actor: { type: 'system', component: 'conversations' }, orgId: a.orgId });
      const rows = await queryAdmin<{ id: string }>(
        'SELECT id::text AS id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3',
        [a.orgId, connId, ext],
      );
      return rows[0]?.id as string;
    };

    // 5a. Ungrounded price/stock reply -> red flag on approval card AND approval blocked (409 REPLY_ITEM_CHECK_FAILED).
    const convBad = await makeThread('Cà phê Arabica 500g còn hàng không, giá bao nhiêu?');
    const badProp = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: convBad, body: 'Dạ hiện còn 50 túi, giá 199.000đ ạ', lastSeenSeq: 1, citedItemIds: [itemA1] } },
      { actor: ownerEngage, orgId: a.orgId },
    );
    const badDetail = await rt.query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: badProp.proposalId }, { actor: asUser(a.admin), orgId: a.orgId });
    expect(badDetail.engage?.about).toContainEqual({ label: 'itemFiguresCheck', value: 'mismatch:50, 199.000đ' });
    expect((await refusal(rt.execute('kernel.proposal.approve', { id: badProp.proposalId, revision: 1 }, { actor: asApprover(a.admin), orgId: a.orgId }))).code).toBe('REPLY_ITEM_CHECK_FAILED');

    // Cross-org citedItemIds (item belonging to Org B) -> fails closed as missing_source and blocks approval.
    const convForeign = await makeThread('Hàng này còn không?');
    const foreignProp = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: convForeign, body: 'Dạ còn 99 cái ạ', lastSeenSeq: 1, citedItemIds: [itemB1] } },
      { actor: ownerEngage, orgId: a.orgId },
    );
    const foreignDetail = await rt.query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: foreignProp.proposalId }, { actor: asUser(a.admin), orgId: a.orgId });
    expect(foreignDetail.engage?.about).toContainEqual({ label: 'itemFiguresCheck', value: 'missing_source' });
    expect((await refusal(rt.execute('kernel.proposal.approve', { id: foreignProp.proposalId, revision: 1 }, { actor: asApprover(a.admin), orgId: a.orgId }))).code).toBe('REPLY_ITEM_CHECK_FAILED');

    // 5b. Stock-availability promise ("đảm bảo còn hàng") -> red flag AND blocked even with grounded numbers or omitted citedItemIds.
    const convPromise = await makeThread('Cho mình hỏi cà phê còn không?');
    const promiseProp = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: convPromise, body: 'Dạ hiện còn 12.5 túi, đảm bảo còn hàng cho anh, giá 250.000đ ạ', lastSeenSeq: 1, citedItemIds: [itemA1] } },
      { actor: ownerEngage, orgId: a.orgId },
    );
    const promiseDetail = await rt.query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: promiseProp.proposalId }, { actor: asUser(a.admin), orgId: a.orgId });
    expect(promiseDetail.engage?.about.some((entry) => entry.label === 'stockPromiseFlag')).toBe(true);
    expect((await refusal(rt.execute('kernel.proposal.approve', { id: promiseProp.proposalId, revision: 1 }, { actor: asApprover(a.admin), orgId: a.orgId }))).code).toBe('REPLY_ITEM_CHECK_FAILED');

    const convPromiseOmitted = await makeThread('Hàng có sẵn không shop?');
    const omittedPromiseProp = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: convPromiseOmitted, body: 'Dạ bên em chắc chắn còn hàng cho anh nhé', lastSeenSeq: 1 } },
      { actor: ownerEngage, orgId: a.orgId },
    );
    const omittedPromiseDetail = await rt.query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: omittedPromiseProp.proposalId }, { actor: asUser(a.admin), orgId: a.orgId });
    expect(omittedPromiseDetail.engage?.about.some((entry) => entry.label === 'stockPromiseFlag')).toBe(true);
    expect((await refusal(rt.execute('kernel.proposal.approve', { id: omittedPromiseProp.proposalId, revision: 1 }, { actor: asApprover(a.admin), orgId: a.orgId }))).code).toBe('REPLY_ITEM_CHECK_FAILED');

    // 5c. Grounded reply citing exact stock and lastSoldPrice without availability promise -> verified on card AND approval sends once!
    const convGood = await makeThread('Cà phê 500g giá sao shop?');
    const goodProp = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: convGood, body: 'Dạ mã CF-500 hiện còn 12.5 túi tại thời điểm kiểm tra, giá bán gần nhất 250.000đ ạ', lastSeenSeq: 1, citedItemIds: [itemA1] } },
      { actor: ownerEngage, orgId: a.orgId },
    );
    const goodDetail = await rt.query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: goodProp.proposalId }, { actor: asUser(a.admin), orgId: a.orgId });
    expect(goodDetail.engage?.about.find((entry) => entry.label === 'itemFiguresCheck')?.value).toBe('verified:2:CF-500 (Cà phê Arabica 500g ignore)');
    expect(goodDetail.engage?.about.some((entry) => entry.label === 'stockPromiseFlag')).toBe(false);
    await rt.execute('kernel.proposal.approve', { id: goodProp.proposalId, revision: 1 }, { actor: asApprover(a.admin), orgId: a.orgId });
    const sentGood = await queryAdmin<{ n: number }>("SELECT count(*)::int AS n FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'out'", [a.orgId, convGood]);
    expect(sentGood[0]?.n).toBe(1);

    // 5d. Duplicate-name SKUs: two active SKUs both named "Áo thun" with a free-text order line (`stock_item_id IS NULL`).
    // Citing or filtering only one SKU MUST mark `nameUnique: false`, return `lastSoldPrice: null`, and block a reply claiming that price.
    const shirtS = randomUUID();
    const shirtL = randomUUID();
    const quoteShirt = randomUUID();
    const orderShirt = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_finance.stock_item (org_id, id, legal_entity_id, code, name, unit, kind, stock_account, trade, active, created_by)
       VALUES ($1, $2, $3, 'AO-S', 'Áo thun', 'cái', 'goods', '156', 'goods', true, $5),
              ($1, $4, $3, 'AO-L', 'Áo thun', 'cái', 'goods', '156', 'goods', true, $5)`,
      [a.orgId, shirtS, a.entityId, shirtL, a.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, issuer_entity_id, number, revision, status, valid_until, currency, subtotal, vat_amount, total, sent_at, sent_via, buyer_name, seller_name, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'BG-2026-0002', 1, 'accepted', '2026-12-31', 'VND', 150000, 0, 150000, now() - interval '1 day', 'link', 'Khách Hàng A', 'Org A', $6, $6)`,
      [a.orgId, quoteShirt, dealA, partyA, a.entityId, a.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.sales_order (org_id, id, number, quote_id, deal_id, party_id, issuer_entity_id, order_date, currency, status, subtotal, vat_amount, total, buyer_name, created_by, updated_by)
       VALUES ($1, $2, 'DH-2026-0002', $3, $4, $5, $6, '2026-12-11', 'VND', 'confirmed', 150000, 0, 150000, 'Khách Hàng A', $7, $7)`,
      [a.orgId, orderShirt, quoteShirt, dealA, partyA, a.entityId, a.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, unit, quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id)
       VALUES ($1, $2, $3, 1, 'item', 'Áo thun', 'cái', 1, 150000.00000000, 0, '0', 150000, 0, NULL)`,
      [a.orgId, randomUUID(), orderShirt],
    );
    const singleShirtPort = await rt.query<McpFinanceStockItems>('finance.mcp.stock_items', { q: 'AO-S' }, { actor: ownerEngage, orgId: a.orgId });
    expect(singleShirtPort.items).toHaveLength(1);
    expect(singleShirtPort.items[0]?.nameUnique).toBe(false);
    const singleShirtList = await rt.query<McpItemsList>('crm.mcp.items_list', { q: 'AO-S' }, { actor: ownerEngage, orgId: a.orgId });
    expect(singleShirtList.items).toHaveLength(1);
    expect(singleShirtList.items[0]?.lastSoldPrice).toBeNull();
    const convDup = await makeThread('Áo thun size S giá sao shop?');
    const dupProp = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: convDup, body: 'Dạ mã AO-S giá 150.000đ ạ', lastSeenSeq: 1, citedItemIds: [shirtS] } },
      { actor: ownerEngage, orgId: a.orgId },
    );
    const dupDetail = await rt.query<{ engage: EngageProposalView | null }>('kernel.inbox.get', { id: dupProp.proposalId }, { actor: asUser(a.admin), orgId: a.orgId });
    expect(dupDetail.engage?.about).toContainEqual({ label: 'itemFiguresCheck', value: 'mismatch:150.000đ' });
    expect((await refusal(rt.execute('kernel.proposal.approve', { id: dupProp.proposalId, revision: 1 }, { actor: asApprover(a.admin), orgId: a.orgId }))).code).toBe('REPLY_ITEM_CHECK_FAILED');

    // 5e. AI off: human sends a reply manually through `kernel.conversation.reply` directly without any AI gate interference.
    const convManual = await makeThread('Còn hàng không?');
    await rt.execute('kernel.conversation.reply', { conversationId: convManual, body: 'Dạ anh ơi em giữ riêng 99 túi giá 180.000đ, đảm bảo còn hàng nhé!', lastSeenSeq: 1 }, { actor: asUser(a.owner), orgId: a.orgId });
    const sentManual = await queryAdmin<{ n: number }>("SELECT count(*)::int AS n FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'out'", [a.orgId, convManual]);
    expect(sentManual[0]?.n).toBe(1);
  }, 120_000);
});
