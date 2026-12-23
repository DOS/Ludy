// SPDX-License-Identifier: AGPL-3.0-only
// Projection, allowlist, batch delivery counting, pagination, privacy, and access invariants for `crm.mcp.sales_orders` (`ludy_sales_orders_list`) and `crm.mcp.sales_order` (`ludy_sales_order`) (#6707, epic #3857; ADR-0051 decisions 2 and 11).
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, PipelineStage, Quote, QuoteDecided, QuoteSent, SalesOrder, SalesOrderDeliveryChanged } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY = 'BÍ MẬT-6707';
const CANARY_STOCK_ID = '99999999-9999-4999-8999-999999999999';
const HIDDEN_IN_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ZWSP = '\u200b';
const RLO = '\u202e';
const BEL = '\u0007';
const DIRTY = `${ZWSP}${RLO}${BEL}`;
const DECIMAL = /^-?\d+(\.\d+)?$/;
const NON_NEG_DECIMAL = /^\d+(\.\d+)?$/;
const POS_DECIMAL = /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.0*[1-9]\d*)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MICRO_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const dec = (value: unknown): string => String(value).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');

const ORDER_SUMMARY_KEYS = [
  'cancelledAt',
  'confirmedAt',
  'createdAt',
  'currency',
  'dealId',
  'dealTitle',
  'deliverableLineCount',
  'deliveredLineCount',
  'id',
  'lineCount',
  'number',
  'orderDate',
  'partyId',
  'partyName',
  'quoteId',
  'status',
  'subtotal',
  'tainted',
  'total',
  'updatedAt',
  'vatAmount',
  'version',
].sort();

// Step 0 (#12121): `conversationId` (UUID or null) and `sourceChannel` (closed channel provider enum or null) join `crm.mcp.sales_orders` and `crm.mcp.sales_order` in Step 1 so Dy sees Inbox chat-order attribution. Optional here before Step 1 adds them; when present, both keys are enforced together with exact types and zero extra keys. Step 1 graduates them into ORDER_SUMMARY_KEYS.
const ORDER_SUMMARY_KEYS_PENDING = ['conversationId', 'sourceChannel'] as const;
const ORDER_SOURCE_CHANNELS = new Set([
  'zalo_oa',
  'facebook_page',
  'instagram',
  'whatsapp',
  'telegram',
  'threads',
  'youtube',
  'google_business',
  'tiktok_shop',
  'email',
  'bio_inquiry',
  'sandbox',
]);

const ORDER_FULL_KEYS = [...ORDER_SUMMARY_KEYS, 'acceptedVia', 'buyer', 'cancelReason', 'deliveries', 'lines', 'znsNoticeConsent', 'znsSends'].sort();

function expectPendingOrderAttribution(record: Record<string, unknown>, baseKeys: readonly string[], label: string): boolean {
  const keys = Object.keys(record);
  const pendingSet = new Set<string>(ORDER_SUMMARY_KEYS_PENDING);
  expect(keys.filter((k) => !pendingSet.has(k)).sort(), label).toEqual(baseKeys);
  expect(keys.filter((k) => !baseKeys.includes(k) && !pendingSet.has(k)), label).toEqual([]);
  const hasConversationId = Object.hasOwn(record, 'conversationId');
  const hasSourceChannel = Object.hasOwn(record, 'sourceChannel');
  expect(hasConversationId, label).toBe(hasSourceChannel);
  if (!hasConversationId) return false;
  expect(record.conversationId === null || (typeof record.conversationId === 'string' && UUID_RE.test(record.conversationId)), label).toBe(true);
  expect(record.sourceChannel === null || (typeof record.sourceChannel === 'string' && ORDER_SOURCE_CHANNELS.has(record.sourceChannel)), label).toBe(true);
  return true;
}
const ZNS_SEND_KEYS = ['createdAt', 'lead', 'noticeType', 'settledAt', 'status'].sort();
const ZNS_SEND_NOTICE_TYPES = new Set(['order_confirmed', 'order_shipped', 'order_delivered']);
const ZNS_SEND_LEADS = new Set(['auto', 'one_off']);
const ZNS_SEND_STATUSES = new Set(['queued', 'sent', 'failed', 'unknown']);
const ZNS_ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
function expectZnsSends(full: McpSalesOrderFull): void {
  expect(Object.hasOwn(full, 'znsSends')).toBe(true);
  const raw = (full as unknown as Record<string, unknown>).znsSends;
  expect(Array.isArray(raw)).toBe(true);
  const list = raw as Array<Record<string, unknown>>;
  expect(list.length).toBeLessThanOrEqual(20);
  for (const item of list) {
    expect(item).not.toBeNull();
    expect(typeof item).toBe('object');
    expect(Array.isArray(item)).toBe(false);
    expect(Object.keys(item).sort()).toEqual(ZNS_SEND_KEYS);
    expect(typeof item.noticeType === 'string' && ZNS_SEND_NOTICE_TYPES.has(item.noticeType)).toBe(true);
    expect(typeof item.lead === 'string' && ZNS_SEND_LEADS.has(item.lead)).toBe(true);
    expect(typeof item.status === 'string' && ZNS_SEND_STATUSES.has(item.status)).toBe(true);
    expect(typeof item.createdAt === 'string' && ZNS_ISO_INSTANT.test(item.createdAt)).toBe(true);
    expect(item.settledAt === null || (typeof item.settledAt === 'string' && ZNS_ISO_INSTANT.test(item.settledAt))).toBe(true);
  }
}
const ZNS_CONSENT_KEYS = ['phoneLast3', 'proven', 'validPhone'].sort();
function expectZnsConsent(full: McpSalesOrderFull): void {
  const raw = (full as unknown as Record<string, unknown>).znsNoticeConsent;
  expect(raw).not.toBeUndefined();
  expect(raw).not.toBeNull();
  expect(typeof raw).toBe('object');
  const consent = raw as Record<string, unknown>;
  expect(Object.keys(consent).sort()).toEqual(ZNS_CONSENT_KEYS);
  expect(typeof consent.proven).toBe('boolean');
  expect(typeof consent.validPhone).toBe('boolean');
  expect(consent.phoneLast3 === null || (typeof consent.phoneLast3 === 'string' && /^\d{3}$/.test(consent.phoneLast3))).toBe(true);
}
const BUYER_KEYS = ['kind', 'name', 'taxCode'].sort();
const LINE_KEYS = [
  'amount',
  'deliveredQuantity',
  'description',
  'discountPercent',
  'kind',
  'lineNo',
  'quantity',
  'remainingQuantity',
  'unit',
  'unitPrice',
  'vatAmount',
  'vatRate',
].sort();
const DELIVERY_KEYS = ['deliveredOn', 'id', 'lineNo', 'quantity', 'reversed'].sort();

function expectLineQuantities(line: Record<string, unknown>): void {
  expect(Object.keys(line).sort(), String(line.lineNo)).toEqual(LINE_KEYS);
  if (line.kind === 'item') {
    expect(typeof line.quantity === 'string' && POS_DECIMAL.test(line.quantity), String(line.lineNo)).toBe(true);
    expect(typeof line.deliveredQuantity === 'string' && NON_NEG_DECIMAL.test(line.deliveredQuantity), String(line.lineNo)).toBe(true);
    expect(typeof line.remainingQuantity === 'string' && NON_NEG_DECIMAL.test(line.remainingQuantity), String(line.lineNo)).toBe(true);
    expect(
      money(line.deliveredQuantity as string).plus(line.remainingQuantity as string).equals(money(line.quantity as string)),
      `line ${String(line.lineNo)} delivered + remaining === quantity`,
    ).toBe(true);
  } else {
    expect(line.deliveredQuantity, String(line.lineNo)).toBeNull();
    expect(line.remainingQuantity, String(line.lineNo)).toBeNull();
  }
}

function expectDeliveryFields(delivery: Record<string, unknown>): void {
  expect(Object.keys(delivery).sort()).toEqual(DELIVERY_KEYS);
  expect(typeof delivery.id === 'string' && UUID_RE.test(delivery.id)).toBe(true);
  expect(typeof delivery.quantity === 'string' && POS_DECIMAL.test(delivery.quantity)).toBe(true);
}

interface McpSalesOrderSummary {
  id: string;
  number: string;
  quoteId: string;
  dealId: string;
  dealTitle: string;
  partyId: string;
  partyName: string;
  orderDate: string;
  status: 'confirmed' | 'cancelled';
  subtotal: string;
  vatAmount: string;
  total: string;
  currency: string;
  lineCount: number;
  deliverableLineCount: number;
  deliveredLineCount: number;
  version: number;
  confirmedAt: string;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  tainted: boolean;
}

interface McpSalesOrders {
  orders: McpSalesOrderSummary[];
  next: { createdAt: string; id: string } | null;
}

interface McpSalesOrderFull extends McpSalesOrderSummary {
  buyer: { kind: 'business' | 'consumer'; name: string; taxCode: string | null };
  acceptedVia: string | null;
  cancelReason: string | null;
  lines: Array<Record<string, unknown>>;
  deliveries: Array<{ id: string; lineNo: number; quantity: string; deliveredOn: string; reversed: boolean }>;
}

suite('the CRM sales order MCP reads (#6707)', () => {
  const dbName = `ludy_test_mcp_sales_orders_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  let issuerA = '';
  const users = { owner: '', admin: '', member: '', viewer: '', foreign: '' };
  type RoleKey = keyof typeof users;
  const party: Record<string, string> = {};
  const deal: Record<string, string> = {};
  const order: Record<string, string> = {};

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  let counter = 0;
  async function grant(org: string, userId: string, kind: 'company' | 'member', scopes: readonly string[] = ['ludy.read']): Promise<UserActor> {
    const id = randomUUID();
    counter += 1;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', $5, $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, userId, `client-${counter}-${id}`, scopes.length > 0 ? scopes : ['ludy.read'], `oauth-${id}`, kind, kind === 'member' ? userId : null],
    );
    return { type: 'user', userId, aal: 'aal1', mcp: { grantId: id, clientId: `client-${counter}`, clientName: 'Test client', scopes, kind } };
  }

  const as = async (who: RoleKey, kind: 'company' | 'member', org = orgA, scopes: readonly string[] = ['ludy.read']) => ({
    actor: await grant(org, users[who], kind, scopes),
    orgId: org,
  });
  const listOrders = async (who: RoleKey, kind: 'company' | 'member', input: unknown = {}, org = orgA) =>
    runtime.query<McpSalesOrders>('crm.mcp.sales_orders', input, await as(who, kind, org));
  const getOrder = async (who: RoleKey, kind: 'company' | 'member', input: Record<string, unknown>, org = orgA) =>
    runtime.query<McpSalesOrderFull>('crm.mcp.sales_order', input, await as(who, kind, org));
  const orderKeys = (listed: McpSalesOrders) => listed.orders.map((o) => Object.entries(order).find(([, id]) => id === o.id)?.[0]);

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  const noHidden = (...texts: Array<string | null | undefined>) => {
    for (const text of texts) expect(text ?? '', String(text)).not.toMatch(HIDDEN_IN_LINE);
  };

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
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
    for (const key of Object.keys(users) as RoleKey[]) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-sales-orders', subject: key, email: `${key}@mcp-sales-orders.test`, name: key });
    }
    const asUser = (who: RoleKey): UserActor => ({ type: 'user', userId: users[who], aal: 'aal1' });
    const exec = <T>(who: RoleKey, command: string, input: unknown, org: string) => runtime.execute<T>(command, input, { actor: asUser(who), orgId: org });

    orgA = (await createOrg(runtime, asUser('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org B')).orgId;
    for (const [who, role] of [['admin', 'admin'], ['member', 'member'], ['viewer', 'viewer']] as const) {
      await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)`, [orgA, users[who], role]);
    }
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    const makeParty = async (key: string, org: string, opts: { name: string; taxCode?: string | null | undefined; phone?: string | null | undefined }) => {
      party[key] = (
        await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone, tax_code, address)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [
            org,
            opts.name,
            opts.taxCode ? 'organization' : 'person',
            `bimat6707-${key}@example.test`,
            opts.phone ?? '0900000001',
            opts.taxCode ?? null,
            `12 Lê Lợi ${CANARY} ${key}`,
          ],
        )
      ).rows[0]?.id as string;
    };
    await makeParty('a1', orgA, { name: `Công ty Minh Tâm${DIRTY}`, taxCode: '0101234564' });
    await makeParty('a2', orgA, { name: 'Nguyễn Văn Mua' });
    await makeParty('b1', orgB, { name: `${CANARY} khách của B`, taxCode: '0101234564' });

    await exec<PipelineStage[]>('owner', 'crm.pipeline.setup', {}, orgA);
    await exec<PipelineStage[]>('foreign', 'crm.pipeline.setup', {}, orgB);

    const makeDeal = async (key: string, who: RoleKey, org: string, partyId: string, title: string, amount: string) => {
      const created = await exec<Deal>(who, 'crm.deal.create', { partyId, title, amount, expectedClose: '2026-12-31' }, org);
      deal[key] = created.id;
      return created;
    };
    await makeDeal('d1', 'member', orgA, party.a1 as string, 'Hợp đồng phần mềm', '15000000');
    await makeDeal('d2', 'member', orgA, party.a2 as string, 'Gói bảo trì', '3000000');
    await makeDeal('b1', 'foreign', orgB, party.b1 as string, `${CANARY} cơ hội B`, '5000000');
    await sqlAdmin(`UPDATE ludy_crm.deal SET title = $3 WHERE org_id = $1 AND id = $2`, [orgA, deal.d1, `Hợp đồng${DIRTY}\nphần mềm`]);

    const makeOrder = async (
      key: string,
      who: RoleKey,
      org: string,
      dealKey: string,
      lines: unknown[],
      acceptInput: { acceptedVia?: string | undefined } = {},
    ): Promise<SalesOrder> => {
      const q0 = await exec<Quote>(who, 'crm.quote.save', { dealId: deal[dealKey], lines: [] }, org);
      const q1 = await exec<Quote>(who, 'crm.quote.save', { quoteId: q0.id, version: q0.version, lines }, org);
      const sent = await exec<QuoteSent>(who, 'crm.quote.send', { quoteId: q1.id, version: q1.version, via: 'link' }, org);
      const decided = await exec<QuoteDecided>(who, 'crm.quote.accept', { quoteId: sent.quote.id, version: sent.quote.version, ...acceptInput }, org);
      order[key] = decided.orderId as string;
      return runtime.query<SalesOrder>('crm.sales_order.get', { orderId: decided.orderId as string }, { actor: asUser(who), orgId: org });
    };

    const item = (over: Record<string, unknown> = {}) => ({ kind: 'item', description: 'Gói phần mềm năm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '10%', ...over });

    // o1: confirmed business order with 2 item lines + 1 text line; line 1 delivered, line 2 delivered then reversed.
    const o1 = await makeOrder(
      'o1',
      'member',
      orgA,
      'd1',
      [
        item({ description: 'Phần mềm quản lý', unit: 'gói', quantity: '2', unitPrice: '1500000', discountPercent: '10', vatRate: '10%' }),
        item({ description: 'Đào tạo nhân viên', unit: 'buổi', quantity: '1', unitPrice: '2000000', vatRate: '10%' }),
        { kind: 'text', description: 'Giao hàng trong giờ hành chính' },
      ],
      { acceptedVia: 'chat' },
    );
    issuerA = o1.issuerEntityId;
    await exec('member', 'crm.sales_order.deliver', { orderId: o1.id, lineNo: 1 }, orgA);
    await exec('member', 'crm.sales_order.deliver', { orderId: o1.id, lineNo: 2 }, orgA);
    await exec('member', 'crm.sales_order.undeliver', { orderId: o1.id, lineNo: 2 }, orgA);
    await sqlAdmin(
      `UPDATE ludy_crm.sales_order SET buyer_name = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, o1.id, `Công ty Minh Tâm${DIRTY}\nTNHH`],
    );
    await sqlAdmin(
      `UPDATE ludy_crm.sales_order_line SET description = $3, unit = $4, stock_item_id = $5 WHERE org_id = $1 AND order_id = $2 AND line_no = 1`,
      [orgA, o1.id, `Phần mềm${DIRTY}\nquản lý`, `gói${DIRTY}`, CANARY_STOCK_ID],
    );

    // o2: consumer order cancelled with dirty cancelReason.
    const o2 = await makeOrder('o2', 'member', orgA, 'd2', [item({ description: 'Gói bảo trì 12 tháng', quantity: '1', unitPrice: '3000000', vatRate: 'KCT' })], { acceptedVia: 'email' });
    await exec('member', 'crm.sales_order.cancel', { orderId: o2.id, version: o2.version, reason: 'Khách hoãn triển khai' }, orgA);
    await sqlAdmin(`UPDATE ludy_crm.sales_order SET cancel_reason = $3 WHERE org_id = $1 AND id = $2`, [orgA, o2.id, `Khách hoãn${DIRTY}\ntriển khai`]);

    // o3: confirmed business order on d1 with 1 item line + 1 text line, zero deliveries.
    await makeOrder('o3', 'member', orgA, 'd1', [item({ description: 'Gói mở rộng', quantity: '1', unitPrice: '1000000', vatRate: '8%' }), { kind: 'text', description: 'Ghi chú đơn 3' }]);

    // b1: foreign org order carrying CANARY in every text and secret field.
    const ob = await makeOrder('b1', 'foreign', orgB, 'b1', [item({ description: `${CANARY} hàng B` })]);
    await sqlAdmin(`UPDATE ludy_crm.sales_order_line SET stock_item_id = $3 WHERE org_id = $1 AND order_id = $2 AND line_no = 1`, [orgB, ob.id, CANARY_STOCK_ID]);

    for (const [i, key] of ['o1', 'o2', 'o3'].entries()) {
      await sqlAdmin(`UPDATE ludy_crm.sales_order SET created_at = now() - make_interval(hours => $3) WHERE org_id = $1 AND id = $2`, [orgA, order[key], 10 - i]);
    }
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // ---------------------------------------------------------------------------------------------------------------
  // crm.mcp.sales_orders
  // ---------------------------------------------------------------------------------------------------------------

  describe('crm.mcp.sales_orders', () => {
    it('lists every sales order of the org newest first, none of another org, with exact batch counts and no reversed deliveries counted', async () => {
      const listed = await listOrders('owner', 'company');
      expect(orderKeys(listed)).toEqual(['o3', 'o2', 'o1']);
      expect(listed.next).toBeNull();
      expect(JSON.stringify(listed)).not.toContain(CANARY);
      expect(orderKeys(listed)).not.toContain('b1');
      expect(orderKeys(await listOrders('admin', 'company'))).toEqual(['o3', 'o2', 'o1']);

      const byKey = (k: string) => listed.orders.find((o) => o.id === order[k]) as McpSalesOrderSummary;
      expect(byKey('o1')).toMatchObject({
        status: 'confirmed',
        dealId: deal.d1,
        partyId: party.a1,
        currency: 'VND',
        lineCount: 3,
        deliverableLineCount: 2,
        deliveredLineCount: 1,
        tainted: true,
      });
      expect(byKey('o2')).toMatchObject({
        status: 'cancelled',
        dealId: deal.d2,
        partyId: party.a2,
        currency: 'VND',
        lineCount: 1,
        deliverableLineCount: 1,
        deliveredLineCount: 0,
        tainted: true,
      });
      expect(byKey('o2').cancelledAt).not.toBeNull();
      expect(byKey('o3')).toMatchObject({
        status: 'confirmed',
        dealId: deal.d1,
        partyId: party.a1,
        currency: 'VND',
        lineCount: 2,
        deliverableLineCount: 1,
        deliveredLineCount: 0,
        tainted: true,
      });
    });

    it('returns exact summary keys, decimal-string money, plainLine scrubbed text, and never leaks PII or internal fields', async () => {
      const listed = await listOrders('owner', 'company');
      let seenPending: boolean | null = null;
      for (const o of listed.orders) {
        const hasPending = expectPendingOrderAttribution(o as unknown as Record<string, unknown>, ORDER_SUMMARY_KEYS, o.id);
        if (seenPending === null) seenPending = hasPending;
        else expect(hasPending, `${o.id}: cross-element pending attribution consistency`).toBe(seenPending);
        if (hasPending) {
          expect((o as unknown as Record<string, unknown>).conversationId, o.id).toBeNull();
          expect((o as unknown as Record<string, unknown>).sourceChannel, o.id).toBeNull();
        }
        expect(o.orderDate, o.id).toMatch(DAY_RE);
        expect(o.currency).toBe('VND');
        expect(o.tainted).toBe(true);
        for (const amount of [o.subtotal, o.vatAmount, o.total]) {
          expect(typeof amount).toBe('string');
          expect(amount).toMatch(DECIMAL);
        }
        noHidden(o.dealTitle, o.partyName);
      }
      const o1 = listed.orders.find((o) => o.id === order.o1) as McpSalesOrderSummary;
      expect(o1.dealTitle).toBe('Hợp đồng phần mềm');
      expect(o1.partyName).toBe('Công ty Minh Tâm');
      expect(dec(o1.subtotal)).toBe('4700000');
      expect(dec(o1.vatAmount)).toBe('470000');
      expect(dec(o1.total)).toBe('5170000');

      const json = JSON.stringify(listed);
      for (const leak of [
        'buyer_address',
        'buyer_email',
        'buyerAddress',
        'buyerEmail',
        'issuer_entity_id',
        'issuerEntityId',
        'created_by',
        'createdBy',
        'cancelled_by',
        'cancelledBy',
        'stock_item_id',
        'stockItemId',
        'lines',
        'deliveries',
        'buyer',
        issuerA,
        users.member,
        CANARY,
        CANARY_STOCK_ID,
        'bimat6707',
        'Lê Lợi',
      ]) {
        expect(json, leak).not.toContain(leak);
      }
    });

    it('filters by dealId, partyId, and status, and returns empty for another org ids', async () => {
      expect(orderKeys(await listOrders('owner', 'company', { status: 'confirmed' }))).toEqual(['o3', 'o1']);
      expect(orderKeys(await listOrders('owner', 'company', { status: 'cancelled' }))).toEqual(['o2']);
      expect(orderKeys(await listOrders('owner', 'company', { dealId: deal.d1 }))).toEqual(['o3', 'o1']);
      expect(orderKeys(await listOrders('owner', 'company', { partyId: party.a2 }))).toEqual(['o2']);
      expect(orderKeys(await listOrders('owner', 'company', { dealId: deal.d1, status: 'cancelled' }))).toEqual([]);
      expect((await listOrders('owner', 'company', { dealId: deal.b1 })).orders).toEqual([]);
      expect((await listOrders('owner', 'company', { partyId: party.b1 })).orders).toEqual([]);
    });

    it('pages with microsecond keyset cursor without gaps or duplicates, defaults to 20, caps at 50, and rejects invalid inputs', async () => {
      const stamps = ['.123400', '.123500', '.123600'];
      for (const [i, key] of ['o1', 'o2', 'o3'].entries()) {
        await sqlAdmin(`UPDATE ludy_crm.sales_order SET created_at = $3::timestamptz WHERE org_id = $1 AND id = $2`, [orgA, order[key], `2026-01-01T00:00:00${stamps[i]}Z`]);
      }
      try {
        const seen: (string | undefined)[] = [];
        let cursor: { createdAt: string; id: string } | null = null;
        for (let page = 0; page < 5; page += 1) {
          const got: McpSalesOrders = await listOrders('owner', 'company', cursor ? { limit: 1, cursor } : { limit: 1 });
          seen.push(...orderKeys(got));
          cursor = got.next;
          if (cursor === null) break;
        }
        expect(seen).toEqual(['o3', 'o2', 'o1']);
      } finally {
        for (const [i, key] of ['o1', 'o2', 'o3'].entries()) {
          await sqlAdmin(`UPDATE ludy_crm.sales_order SET created_at = now() - make_interval(hours => $3) WHERE org_id = $1 AND id = $2`, [orgA, order[key], 10 - i]);
        }
      }

      const first = await listOrders('owner', 'company', { limit: 2 });
      expect(orderKeys(first)).toEqual(['o3', 'o2']);
      expect(first.next).toEqual({ createdAt: expect.stringMatching(MICRO_ISO), id: order.o2 });
      const second = await listOrders('owner', 'company', { limit: 2, cursor: first.next });
      expect(orderKeys(second)).toEqual(['o1']);
      expect(second.next).toBeNull();

      // Default limit is 20 and max limit is 50: 52 extra orders make 55 total.
      await sqlAdmin(
        `WITH q AS (
           INSERT INTO ludy_crm.quote (org_id, deal_id, party_id, number, revision, status, valid_until, subtotal, vat_amount, total, created_by)
           SELECT $1, $2, $3, 'BG-BULK-' || g, 1, 'accepted', '2026-12-31', 1000, 100, 1100, $4
           FROM generate_series(1, 52) AS g
           RETURNING id
         )
         INSERT INTO ludy_crm.sales_order (org_id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, status, buyer_name, subtotal, vat_amount, total, created_by, created_at)
         SELECT $1, q.id, $2, $3, $5, 'DH-BULK-' || row_number() OVER (), '2026-12-01', 'confirmed', 'Hàng loạt', 1000, 100, 1100, $4, now() - make_interval(days => row_number() OVER ()::int)
         FROM q`,
        [orgA, deal.d1, party.a1, users.owner, issuerA],
      );
      try {
        const def = await listOrders('owner', 'company');
        expect(def.orders).toHaveLength(20);
        expect(def.next).not.toBeNull();
        const max = await listOrders('owner', 'company', { limit: 50 });
        expect(max.orders).toHaveLength(50);
        expect(max.next).not.toBeNull();
      } finally {
        await sqlAdmin(`DELETE FROM ludy_crm.sales_order WHERE org_id = $1 AND number LIKE 'DH-BULK-%'`, [orgA]);
        await sqlAdmin(`DELETE FROM ludy_crm.quote WHERE org_id = $1 AND number LIKE 'BG-BULK-%'`, [orgA]);
      }

      expect((await refusal(listOrders('owner', 'company', { limit: 51 }))).status).toBeLessThan(500);
      await refusal(listOrders('owner', 'company', { limit: 0 }));
      await refusal(listOrders('owner', 'company', { smuggled: true }));
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // crm.mcp.sales_order
  // ---------------------------------------------------------------------------------------------------------------

  describe('crm.mcp.sales_order', () => {
    it('reads a confirmed business order with buyer, lines, deliveries (including reversed), scrubbed text, and zero forbidden fields', async () => {
      const full = await getOrder('owner', 'company', { orderId: order.o1 });
      const hasPendingO1 = expectPendingOrderAttribution(full as unknown as Record<string, unknown>, ORDER_FULL_KEYS, 'o1');
      if (hasPendingO1) {
        expect((full as unknown as Record<string, unknown>).conversationId).toBeNull();
        expect((full as unknown as Record<string, unknown>).sourceChannel).toBeNull();
      }
      expectZnsSends(full);
      expectZnsConsent(full);
      expect(full.tainted).toBe(true);
      expect(full).toMatchObject({
        id: order.o1,
        status: 'confirmed',
        currency: 'VND',
        lineCount: 3,
        deliverableLineCount: 2,
        deliveredLineCount: 1,
        acceptedVia: 'chat',
        cancelReason: null,
        buyer: { kind: 'business', name: 'Công ty Minh Tâm TNHH', taxCode: '0101234564' },
      });
      expect(Object.keys(full.buyer).sort()).toEqual(BUYER_KEYS);
      noHidden(full.buyer.name, full.buyer.taxCode, full.dealTitle, full.partyName);

      expect(full.lines.map((l) => l.lineNo)).toEqual([1, 2, 3]);
      for (const l of full.lines) {
        expectLineQuantities(l);
        expect(typeof l.amount).toBe('string');
        expect(typeof l.vatAmount).toBe('string');
        expect(String(l.amount)).toMatch(DECIMAL);
        expect(String(l.vatAmount)).toMatch(DECIMAL);
        noHidden(l.description as string, l.unit as string | null);
      }
      expect(full.lines[0]).toMatchObject({ kind: 'item', description: 'Phần mềm quản lý', unit: 'gói', discountPercent: '10', vatRate: '10%' });
      expect(dec(full.lines[0]?.deliveredQuantity)).toBe('2');
      expect(dec(full.lines[0]?.remainingQuantity)).toBe('0');
      expect(dec(full.lines[1]?.deliveredQuantity)).toBe('0');
      expect(dec(full.lines[1]?.remainingQuantity)).toBe('1');
      expect(dec(full.lines[0]?.amount)).toBe('2700000');
      expect(dec(full.lines[0]?.vatAmount)).toBe('270000');
      expect(full.lines[2]).toMatchObject({
        kind: 'text',
        description: 'Giao hàng trong giờ hành chính',
        quantity: null,
        deliveredQuantity: null,
        remainingQuantity: null,
        unitPrice: null,
        vatRate: null,
      });

      expect(full.deliveries).toHaveLength(2);
      for (const d of full.deliveries) expectDeliveryFields(d);
      expect(full.deliveries.find((d) => d.lineNo === 1)).toMatchObject({ lineNo: 1, reversed: false });
      expect(dec(full.deliveries.find((d) => d.lineNo === 1)?.quantity)).toBe('2');
      expect(full.deliveries.find((d) => d.lineNo === 2)).toMatchObject({ lineNo: 2, reversed: true });
      expect(dec(full.deliveries.find((d) => d.lineNo === 2)?.quantity)).toBe('1');
      expect(full.deliveries[0]?.deliveredOn).toMatch(DAY_RE);

      const json = JSON.stringify(full);
      for (const leak of [
        'buyer_address',
        'buyer_email',
        'address',
        'email',
        'issuer_entity_id',
        'issuerEntityId',
        'created_by',
        'createdBy',
        'cancelled_by',
        'cancelledBy',
        'stock_item_id',
        'stockItemId',
        issuerA,
        users.member,
        CANARY,
        CANARY_STOCK_ID,
        'bimat6707',
        'Lê Lợi',
      ]) {
        expect(json, leak).not.toContain(leak);
      }
    });

    it('reads a cancelled consumer order with consumer buyer kind, acceptedVia, and scrubbed cancelReason', async () => {
      const full = await getOrder('owner', 'company', { orderId: order.o2 });
      const hasPendingO2 = expectPendingOrderAttribution(full as unknown as Record<string, unknown>, ORDER_FULL_KEYS, 'o2');
      if (hasPendingO2) {
        expect((full as unknown as Record<string, unknown>).conversationId).toBeNull();
        expect((full as unknown as Record<string, unknown>).sourceChannel).toBeNull();
      }
      expectZnsSends(full);
      expectZnsConsent(full);
      expect(full).toMatchObject({
        id: order.o2,
        status: 'cancelled',
        acceptedVia: 'email',
        cancelReason: 'Khách hoãn triển khai',
        buyer: { kind: 'consumer', name: 'Nguyễn Văn Mua', taxCode: null },
        lineCount: 1,
        deliverableLineCount: 1,
        deliveredLineCount: 0,
        deliveries: [],
      });
      expect(full.cancelledAt).not.toBeNull();
      for (const l of full.lines) expectLineQuantities(l);
      expect(dec(full.lines[0]?.deliveredQuantity)).toBe('0');
      expect(dec(full.lines[0]?.remainingQuantity)).toBe('1');
      noHidden(full.cancelReason, full.buyer.name);
      expect(await getOrder('admin', 'company', { orderId: order.o2 })).toEqual(full);
    });

    it('tracks partial, reversed, and re-delivered quantities with delivered + remaining === quantity and counts only fully delivered lines (#11937)', async () => {
      const asMember = { actor: { type: 'user', userId: users.member, aal: 'aal1' } as UserActor, orgId: orgA };
      const q0 = await runtime.execute<Quote>('crm.quote.save', { dealId: deal.d1, lines: [] }, asMember);
      const q1 = await runtime.execute<Quote>(
        'crm.quote.save',
        {
          quoteId: q0.id,
          version: q0.version,
          lines: [{ kind: 'item', description: 'Hàng giao từng phần', unit: 'cái', quantity: '100', unitPrice: '10000', vatRate: '0%' }],
        },
        asMember,
      );
      const sent = await runtime.execute<QuoteSent>('crm.quote.send', { quoteId: q1.id, version: q1.version, via: 'link' }, asMember);
      const decided = await runtime.execute<QuoteDecided>('crm.quote.accept', { quoteId: sent.quote.id, version: sent.quote.version }, asMember);
      const partialOrderId = decided.orderId as string;
      try {
        // Partial delivery: 60 of 100 -> deliveredLineCount stays 0, deliveredQuantity=60, remainingQuantity=40.
        const first = await runtime.execute<SalesOrderDeliveryChanged>(
          'crm.sales_order.deliver',
          { orderId: partialOrderId, lineNo: 1, quantity: '60' },
          asMember,
        );
        const partial = await getOrder('owner', 'company', { orderId: partialOrderId });
        expect(partial.deliverableLineCount).toBe(1);
        expect(partial.deliveredLineCount).toBe(0);
        for (const l of partial.lines) expectLineQuantities(l);
        for (const d of partial.deliveries) expectDeliveryFields(d);
        expect(dec(partial.lines[0]?.deliveredQuantity)).toBe('60');
        expect(dec(partial.lines[0]?.remainingQuantity)).toBe('40');
        expect(partial.deliveries).toHaveLength(1);
        expect(partial.deliveries[0]).toMatchObject({ id: first.delivery.id, lineNo: 1, reversed: false });
        expect(dec(partial.deliveries[0]?.quantity)).toBe('60');

        // Reversal by exact deliveryId restores remainingQuantity=100.
        await runtime.execute('crm.sales_order.undeliver', { orderId: partialOrderId, lineNo: 1, deliveryId: first.delivery.id }, asMember);
        const afterReverse = await getOrder('owner', 'company', { orderId: partialOrderId });
        expect(afterReverse.deliveredLineCount).toBe(0);
        for (const l of afterReverse.lines) expectLineQuantities(l);
        for (const d of afterReverse.deliveries) expectDeliveryFields(d);
        expect(dec(afterReverse.lines[0]?.deliveredQuantity)).toBe('0');
        expect(dec(afterReverse.lines[0]?.remainingQuantity)).toBe('100');
        expect(afterReverse.deliveries[0]).toMatchObject({ id: first.delivery.id, reversed: true });

        // Re-deliver in two batches (60 + 40) -> deliveredLineCount becomes 1, remainingQuantity=0.
        const redeliv1 = await runtime.execute<SalesOrderDeliveryChanged>(
          'crm.sales_order.deliver',
          { orderId: partialOrderId, lineNo: 1, quantity: '60' },
          asMember,
        );
        const redeliv2 = await runtime.execute<SalesOrderDeliveryChanged>(
          'crm.sales_order.deliver',
          { orderId: partialOrderId, lineNo: 1, quantity: '40' },
          asMember,
        );
        const full = await getOrder('owner', 'company', { orderId: partialOrderId });
        expect(full.deliveredLineCount).toBe(1);
        for (const l of full.lines) expectLineQuantities(l);
        for (const d of full.deliveries) expectDeliveryFields(d);
        expect(dec(full.lines[0]?.deliveredQuantity)).toBe('100');
        expect(dec(full.lines[0]?.remainingQuantity)).toBe('0');
        expect(full.deliveries).toHaveLength(3);
        expect(full.deliveries.filter((d) => !d.reversed).map((d) => d.id)).toEqual([redeliv1.delivery.id, redeliv2.delivery.id]);
      } finally {
        await sqlAdmin('DELETE FROM ludy_crm.sales_order WHERE org_id = $1 AND id = $2', [orgA, partialOrderId]);
        await sqlAdmin('DELETE FROM ludy_crm.quote WHERE org_id = $1 AND id = $2', [orgA, q0.id]);
      }
    });

    it('exposes unknown ZNS order sends with exact allowlisted keys and zero PII or internal leakage (#8366)', async () => {
      const connId = randomUUID();
      const sendId = randomUUID();
      const canaryPhoneHash = 'a'.repeat(64);
      const canaryProviderMsg = `zalo-provider-${CANARY}`;
      await sqlAdmin(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'zalo_oa', 'oa-sales-order-8366', 'Zalo OA 8366', 'active', $3)`,
        [orgA, connId, users.owner],
      );
      await sqlAdmin(
        `INSERT INTO ludy_crm.booking_zns_send (org_id, id, order_id, notice_type, channel_connection_id, template_id, month_key, lead, cost_vnd, status, provider_msg_id, error_code, phone_hash, settled_at)
         VALUES ($1, $2, $3, 'order_shipped', $4, 'tmpl-canary-8366', '2026-12', 'one_off', 350.00, 'unknown', $5, 'STALE_QUEUED', $6, now())`,
        [orgA, sendId, order.o1, connId, canaryProviderMsg, canaryPhoneHash],
      );
      try {
        const full = await getOrder('owner', 'company', { orderId: order.o1 });
        const fullRecord = full as unknown as Record<string, unknown>;
        const hasAttr = expectPendingOrderAttribution(fullRecord, ORDER_FULL_KEYS, 'o1 zns');
        if (hasAttr) {
          expect(fullRecord.conversationId).toBeNull();
          expect(fullRecord.sourceChannel).toBeNull();
        }
        expectZnsSends(full);
        const sends = (full as unknown as { znsSends: Array<Record<string, unknown>> }).znsSends;
        expect(sends).toHaveLength(1);
        expect(sends[0]).toMatchObject({ noticeType: 'order_shipped', lead: 'one_off', status: 'unknown' });
        expect(sends[0]?.settledAt).not.toBeNull();
        const json = JSON.stringify(full);
        for (const leak of [sendId, canaryProviderMsg, canaryPhoneHash, 'tmpl-canary-8366', 'STALE_QUEUED']) {
          expect(json, leak).not.toContain(leak);
        }
      } finally {
        await sqlAdmin('DELETE FROM ludy_crm.booking_zns_send WHERE org_id = $1 AND id = $2', [orgA, sendId]);
        await sqlAdmin('DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [orgA, connId]);
      }
    });

    it('answers uniform 404 ORDER_NOT_FOUND for missing or cross-org order ids', async () => {
      const crossOrg = await refusal(getOrder('owner', 'company', { orderId: order.b1 }));
      const missing = await refusal(getOrder('owner', 'company', { orderId: randomUUID() }));
      expect(crossOrg.status).toBe(404);
      expect(crossOrg.code).toBe('ORDER_NOT_FOUND');
      expect(missing.status).toBe(404);
      expect(missing.code).toBe(crossOrg.code);
      expect(crossOrg.message).toBe(missing.message);
      expect(crossOrg.message).not.toContain(CANARY);
      await refusal(getOrder('owner', 'company', { orderId: order.o1, extra: true }));
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Access control and scope enforcement
  // ---------------------------------------------------------------------------------------------------------------

  describe('access control and scope enforcement', () => {
    it('refuses a non-MCP browser caller and a grant missing ludy.read scope on both queries', async () => {
      const asPerson = { actor: { type: 'user', userId: users.owner, aal: 'aal1' } as UserActor, orgId: orgA };
      expect((await refusal(runtime.query('crm.mcp.sales_orders', {}, asPerson))).status).toBe(403);
      expect((await refusal(runtime.query('crm.mcp.sales_order', { orderId: order.o1 }, asPerson))).status).toBe(403);

      const noScope = await as('owner', 'company', orgA, []);
      expect((await refusal(runtime.query('crm.mcp.sales_orders', {}, noScope))).details).toMatchObject({ rule: 'mcp_scope' });
      expect((await refusal(runtime.query('crm.mcp.sales_order', { orderId: order.o1 }, noScope))).details).toMatchObject({ rule: 'mcp_scope' });
    });

    it('allows member and viewer member-bound grants identically to crm.mcp.quotes and crm.mcp.quote', async () => {
      expect(orderKeys(await listOrders('member', 'member'))).toEqual(['o3', 'o2', 'o1']);
      expect(orderKeys(await listOrders('viewer', 'member'))).toEqual(['o3', 'o2', 'o1']);
      expect((await getOrder('member', 'member', { orderId: order.o1 })).id).toBe(order.o1);
      expect((await getOrder('viewer', 'member', { orderId: order.o1 })).id).toBe(order.o1);
    });
  });
});
