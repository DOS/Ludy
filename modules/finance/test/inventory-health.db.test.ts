// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Inventory Capital Health (Wave 8C-1, issue #11094).
// Verifies live SQL execution under caller RLS (org_id + ctx_le_scope()):
// - GL 152/153/155/156, 2294, 1381, 632 (excluding 911% closing), DIO, and 156 tie-out
// - 60/90/180d+ aging via LATERAL LIMIT 1 backward index seeks (excluding transfer/reversal/count & reversed moves)
// - neverSold fallback, negative-stock estimatedUnitCost from last valued receipt, unpriced outward moves
// - unclosed prior stock months strictly after lastClosedMonth + unpostedProvisionalCogsVnd
// - pending [DPHTK:<asOf>] proposal detection on ludy_kernel.proposal
// - strict cross-org and cross-legal-entity RLS isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { Decimal, money } from '@ludy/l10n-vn';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  inventoryProvisionKey,
  zFinanceInventoryHealthOut,
  type FinanceInventoryHealthOut,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Inventory Capital Health DB integration (Wave 8C-1, #11094)', () => {
  const dbName = `ludy_test_ih_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle | undefined;
  let appPool: PoolHandle | undefined;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'ih-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@inventory-health.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; viewer: string; entity: string };

  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Ton Kho ${label}`);
    const viewer = await identity(`viewer-${label}`);
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'viewer')",
      [orgId, viewer],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, viewer, entity };
  }

  async function seedParty(org: OrgCtx, name: string): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
       VALUES ($1::uuid, $2::uuid, 'organization', $3)`,
      [org.orgId, id, name],
    );
    return id;
  }

  async function seedStockItem(
    org: OrgCtx,
    code: string,
    name: string,
    stockAccount = '156',
  ): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.stock_item (org_id, id, legal_entity_id, code, name, unit, stock_account, trade)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'cai', $6, 'goods')`,
      [org.orgId, id, org.entity, code, name, stockAccount],
    );
    return id;
  }

  async function seedJournalEntry(
    org: OrgCtx,
    date: string,
    description: string,
    lines: ReadonlyArray<{ account: string; debit: string; credit: string }>,
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, 'finance.journal_voucher', $5::uuid, $6::uuid)`,
        [org.orgId, entryId, date, description, randomUUID(), org.entity],
      );
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid)`,
          [org.orgId, entryId, i + 1, line.account, line.debit, line.credit, org.entity],
        );
      }
      await client.query('COMMIT');
      return entryId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedPurchaseReceipt(
    org: OrgCtx,
    partyId: string,
    itemId: string,
    date: string,
    invoiceNo: string,
    qty: string,
    amount: string,
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const docId = randomUUID();
    const moveId = randomUUID();
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'C25TIH', $4, $5::date, 'VND', $6, 0, $6, 'purchase', $7::uuid)`,
        [org.orgId, docId, partyId, invoiceNo, date, amount, org.entity],
      );
      await client.query(
        `INSERT INTO ludy_finance.purchase_line
           (org_id, document_id, line_no, description, unit, quantity, unit_price, amount, vat_amount, debit_account, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, 1, 'Hang nhap kho', 'cai', $3, $4, $5, 0, '156', $6::uuid)`,
        [
          org.orgId,
          docId,
          qty,
          money(amount).div(money(qty)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(),
          amount,
          org.entity,
        ],
      );
      await client.query(
        `INSERT INTO ludy_finance.stock_move
           (org_id, id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::date, $6, 'document_line', $7::uuid, 1, 1)`,
        [org.orgId, moveId, org.entity, itemId, date, qty, docId],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, 'finance.purchase_document', $5::uuid, $6::uuid)`,
        [org.orgId, entryId, date, `Purchase ${invoiceNo}`, docId, org.entity],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '156', $3, 0, NULL, $4::uuid),
           ($1::uuid, $2::uuid, 2, '331', 0, $3, $5::uuid, $4::uuid)`,
        [org.orgId, entryId, amount, org.entity, partyId],
      );
      await client.query('COMMIT');
      return moveId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedManualMove(
    org: OrgCtx,
    itemId: string,
    date: string,
    qty: string,
    amount: string | null = null,
    isOpening = false,
  ): Promise<string> {
    const moveId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move
         (org_id, id, legal_entity_id, item_id, move_date, quantity, source_type, amount, is_opening)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::date, $6, 'manual', $7, $8)`,
      [org.orgId, moveId, org.entity, itemId, date, qty, amount, isOpening],
    );
    return moveId;
  }

  async function seedReversalMove(
    org: OrgCtx,
    itemId: string,
    date: string,
    reversesMoveId: string,
    oppositeQty: string,
  ): Promise<string> {
    const moveId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move
         (org_id, id, legal_entity_id, item_id, move_date, quantity, source_type, reverses_move_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::date, $6, 'reversal', $7::uuid)`,
      [org.orgId, moveId, org.entity, itemId, date, oppositeQty, reversesMoveId],
    );
    return moveId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'ih-app-pw', ludy_worker: 'ih-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'ih-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, { manifests: [kernelManifest.tables, financeManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: financeCommands, queries: financeQueries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('computes GL 152-156 tie-out, 60/90/180d+ aging, negative-stock, unpriced moves, unclosed months, pending [DPHTK:], and enforces RLS', async () => {
    const orgA = await makeOrg('A');
    const orgB = await makeOrg('B');
    const supplierA = await seedParty(orgA, 'NCC Kho Mau');

    // Seed SKUs across aging, negative-stock, and unpriced scenarios (asOf = 2025-07-31)
    const skuActive = await seedStockItem(orgA, 'SKU-ACT', 'Hang ban chay');
    const skuDeadNeverSold = await seedStockItem(orgA, 'SKU-DEAD', 'Hang ton lau 180+ ngay');
    const skuNegative = await seedStockItem(orgA, 'SKU-NEG', 'Hang am kho');
    const skuUnpriced = await seedStockItem(orgA, 'SKU-UNP', 'Hang xuat chua co gia');

    // 1. SKU-ACT: bought 10 @ 1,000,000 on 2025-06-01, sold 4 on 2025-07-10 -> closing 6 @ 1,000,000 = 6,000,000 (21d idle -> active_0_59)
    await seedPurchaseReceipt(orgA, supplierA, skuActive, '2025-06-01', 'PM-ACT-1', '10', '10000000');
    await seedManualMove(orgA, skuActive, '2025-07-10', '-4', null);

    // 2. SKU-DEAD: bought 5 @ 2,000,000 on 2025-01-10 -> closing 5 = 10,000,000.
    // Also add a July outward move AND immediately reverse it to prove reversed outward moves are excluded from lastOutDate!
    await seedPurchaseReceipt(orgA, supplierA, skuDeadNeverSold, '2025-01-10', 'PM-DEAD-1', '5', '10000000');
    const reversedOutId = await seedManualMove(orgA, skuDeadNeverSold, '2025-07-20', '-1', null);
    await seedReversalMove(orgA, skuDeadNeverSold, '2025-07-21', reversedOutId, '1');

    // 3. SKU-NEG: bought 2 @ 500,000 on 2025-06-05, sold 5 on 2025-07-15 -> closing -3, last valued receipt unit cost = 500,000 -> understated COGS = 1,500,000
    await seedPurchaseReceipt(orgA, supplierA, skuNegative, '2025-06-05', 'PM-NEG-1', '2', '1000000');
    await seedManualMove(orgA, skuNegative, '2025-07-15', '-5', null);

    // 4. SKU-UNP: outward move of -2 on 2025-07-18 with ZERO prior receipts -> negative AND unpriced!
    await seedManualMove(orgA, skuUnpriced, '2025-07-18', '-2', null);

    // Seed GL balances as of 2025-07-31:
    // Purchases above already posted Dr 156 = 21,000,000 (10M + 10M + 1M).
    // Add 152: 2M; 153: 1M; 155: 3M; 1381: 500k; 2294: 1.5M (Cr);
    // 632 operating COGS in July: 12M (Cr 156) + 1.5M (Cr 2294) = 13.5M;
    // plus a 911 closing entry of 13.5M Cr 632 (MUST be excluded!).
    await seedJournalEntry(orgA, '2025-07-01', 'Nhap ton kho 152/153/155 & 1381', [
      { account: '152', debit: '2000000', credit: '0' },
      { account: '153', debit: '1000000', credit: '0' },
      { account: '155', debit: '3000000', credit: '0' },
      { account: '1381', debit: '500000', credit: '0' },
      { account: '1121', debit: '0', credit: '6500000' },
    ]);
    await seedJournalEntry(orgA, '2025-07-20', 'Gia von hoat dong thang 07', [
      { account: '632', debit: '12000000', credit: '0' },
      { account: '156', debit: '0', credit: '12000000' },
    ]);
    await seedJournalEntry(orgA, '2025-07-25', 'Trich lap du phong TK 2294', [
      { account: '632', debit: '1500000', credit: '0' },
      { account: '2294', debit: '0', credit: '1500000' },
    ]);
    await seedJournalEntry(orgA, '2025-07-31', 'Ket chuyen 632 sang 911 (loai tru)', [
      { account: '911', debit: '13500000', credit: '0' },
      { account: '632', debit: '0', credit: '13500000' },
    ]);

    // Seed a pending [DPHTK:2025-07-31] proposal on ludy_kernel.proposal
    const pendingPropId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.proposal
         (org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'pending', 'Du phong giam gia HTK', $6::jsonb, ARRAY[$7::uuid], '[]'::jsonb)`,
      [
        orgA.orgId,
        pendingPropId,
        orgA.entity,
        JOURNAL_VOUCHER_KIND,
        JOURNAL_VOUCHER_COMMAND,
        JSON.stringify({
          legalEntityId: orgA.entity,
          description: `Trich lap du phong HTK ${inventoryProvisionKey('2025-07-31')}`,
        }),
        orgA.owner,
      ],
    );

    const out = await rt.query<FinanceInventoryHealthOut>(
      'finance.inventory_health.workbench',
      { period: '2025-07', asOf: '2025-07-31' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );

    expect(() => zFinanceInventoryHealthOut.parse(out)).not.toThrow();

    // GL assertions: 152=2M, 153=1M, 155=3M, 156=(21M-12M)=9M => gross=15M, provision2294=1.5M => net=13.5M
    expect(out.gl.gl152).toBe('2000000');
    expect(out.gl.gl153).toBe('1000000');
    expect(out.gl.gl155).toBe('3000000');
    expect(out.gl.gl156).toBe('9000000');
    expect(out.gl.glInventoryGross).toBe('15000000');
    expect(out.gl.existingProvision2294).toBe('1500000');
    expect(out.gl.negative2294Anomaly).toBe(false);
    expect(out.gl.glInventoryNet).toBe('13500000');
    expect(out.gl.waitingShortage1381).toBe('500000');
    expect(out.gl.subledger156Value).toBe('14500000');
    expect(out.gl.reconciliationGap156).toBe('-5500000');
    expect(out.gl.glSubledgerMismatch).toBe(true);
    // Period COGS = 12M + 1.5M = 13.5M (911 closing entry excluded!)
    expect(out.gl.periodCogs).toBe('13500000');
    // DIO = 15,000,000 * 31 / 13,500,000 = 34.444... -> 34.4
    expect(out.gl.dioDays).toBe('34.4');

    // Aging assertions: SKU-ACT active (6M), SKU-DEAD dead_180_plus (10M, neverSold=true, 202d idle because July move was reversed!)
    expect(out.aging.positiveSkuCount).toBe(2);
    expect(out.aging.buckets.active_0_59.skuCount).toBe(1);
    expect(out.aging.buckets.active_0_59.closingValue).toBe('6000000');
    expect(out.aging.buckets.dead_180_plus.skuCount).toBe(1);
    expect(out.aging.buckets.dead_180_plus.closingValue).toBe('10000000');
    expect(out.slowDeadSkus).toHaveLength(1);
    expect(out.slowDeadSkus[0]!.code).toBe('SKU-DEAD');
    expect(out.slowDeadSkus[0]!.neverSold).toBe(true);
    expect(out.slowDeadSkus[0]!.lastOutDate).toBeNull();
    expect(out.slowDeadSkus[0]!.lastInDate).toBe('2025-01-10');
    expect(out.slowDeadSkus[0]!.daysIdle).toBe(202);

    // Negative stock & unpriced moves: SKU-NEG (-3 @ 500k = 1.5M understated COGS) + SKU-UNP (-2, null cost, unpriced)
    expect(out.cogsHealth.status).toBe('critical');
    expect(out.cogsHealth.negativeStockCount).toBe(2);
    const negRow = out.negativeStockSkus.find((r) => r.code === 'SKU-NEG');
    expect(negRow).toBeDefined();
    expect(negRow!.shortfallQuantity).toBe('3');
    expect(negRow!.estimatedUnitCost).toBe('500000');
    expect(negRow!.estimatedUnderstatedCogsVnd).toBe('1500000');
    expect(out.cogsHealth.totalEstimatedUnderstatedCogsVnd).toBe('1500000');
    expect(out.cogsHealth.unpricedCount).toBe(1);
    expect(out.unpricedSkus[0]!.code).toBe('SKU-UNP');

    // Unclosed prior periods (2025-01, 2025-06, 2025-07 have moves, none closed) + provisional COGS from July outs (4M + 2.5M = 6.5M)
    expect(out.cogsHealth.lastClosedMonth).toBeNull();
    expect(out.cogsHealth.unclosedMonths).toEqual(['2025-01', '2025-06', '2025-07']);
    expect(out.cogsHealth.unpostedProvisionalCogsVnd).toBe('6500000');

    // TT48 hint detects pending [DPHTK:2025-07-31] proposal and blockers
    expect(out.provisionHint.pendingProposalId).toBe(pendingPropId);
    expect(out.provisionHint.prerequisites.hasNegativeStock).toBe(true);
    expect(out.provisionHint.prerequisites.hasUnclosedPriorPeriods).toBe(true);
    expect(out.provisionHint.prerequisites.hasWaitingShortage1381).toBe(true);
    expect(out.provisionHint.prerequisites.readyForProposal).toBe(false);

    // Cross-org RLS isolation: Org B sees zero balances and cannot read Org A's legal entity
    const outOrgB = await rt.query<FinanceInventoryHealthOut>(
      'finance.inventory_health.workbench',
      { period: '2025-07', asOf: '2025-07-31' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(outOrgB.gl.glInventoryGross).toBe('0');
    expect(outOrgB.itemsScanned).toBe(0);
    expect(outOrgB.provisionHint.pendingProposalId).toBeNull();

    await expect(
      rt.query(
        'finance.inventory_health.workbench',
        { period: '2025-07', asOf: '2025-07-31', legalEntityId: orgA.entity },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
  });

  it('classifies freshly restocked SKU after prior stockout as active_0_59 rather than dead_180_plus (Audit R13-1 #7)', async () => {
    const org = await makeOrg('restock');
    const supplier = await seedParty(org, 'NCC Restock');
    const skuRestocked = await seedStockItem(org, 'SKU-RESTOCK', 'Hang nhap lai sau het kho');

    // Bought 10 on 2024-11-01, sold out all 10 on 2024-12-01 (>240d before 2025-07-31),
    // then freshly restocked 5 on 2025-07-20 (11d before 2025-07-31).
    await seedPurchaseReceipt(org, supplier, skuRestocked, '2024-11-01', 'PM-RS-1', '10', '10000000');
    await seedManualMove(org, skuRestocked, '2024-12-01', '-10', null);
    await seedPurchaseReceipt(org, supplier, skuRestocked, '2025-07-20', 'PM-RS-2', '5', '5000000');

    const out = await rt.query<FinanceInventoryHealthOut>(
      'finance.inventory_health.workbench',
      { period: '2025-07', asOf: '2025-07-31' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    expect(() => zFinanceInventoryHealthOut.parse(out)).not.toThrow();
    expect(out.aging.positiveSkuCount).toBe(1);
    expect(out.aging.buckets.active_0_59.skuCount).toBe(1);
    expect(out.aging.buckets.active_0_59.closingValue).toBe('5000000');
    expect(out.aging.buckets.dead_180_plus.skuCount).toBe(0);
    expect(out.slowDeadSkus).toHaveLength(0);
  });

  it('rejects duplicate [DPHTK:<asOf>] inventory provision proposals, double-postings, and stale TK 2294 over-reversals with 409 (Audit R13-1 / Batch 88)', async () => {
    const org = await makeOrg('dphtk-guard');
    const member = await identity('member-dphtk');
    const adminUser = await identity('admin-dphtk');
    await adminQuery(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'admin')`,
      [org.orgId, member, adminUser],
    );

    const asMfa = (userId: string) => ({
      type: 'user' as const,
      userId,
      aal: 'aal2' as const,
      sessionId: randomUUID(),
      mfaAt: Math.floor(Date.now() / 1000),
    });

    const askProvision = (
      asOf: string,
      lines: ReadonlyArray<{ account: string; debit: string; credit: string }>,
      requester = member,
    ) =>
      rt.execute<{ proposalId: string }>(
        'kernel.proposal.request',
        {
          command: JOURNAL_VOUCHER_COMMAND,
          input: {
            date: asOf,
            description: `${inventoryProvisionKey(asOf)} Trich lap du phong giam gia HTK`,
            legalEntityId: org.entity,
            lines,
          },
        },
        { actor: asUser(requester), orgId: org.orgId, idempotencyKey: randomUUID() },
      );

    const approveProposal = async (proposalId: string, approver = org.owner) => {
      const detail = await rt.query<{ revision: number }>(
        'kernel.inbox.get',
        { id: proposalId },
        { actor: asUser(approver), orgId: org.orgId },
      );
      return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
        'kernel.proposal.approve',
        { id: proposalId, revision: detail.revision },
        { actor: asMfa(approver), orgId: org.orgId },
      );
    };

    const topUpLines = [
      { account: '632', debit: '2000000', credit: '0' },
      { account: '2294', debit: '0', credit: '2000000' },
    ];

    // 1. Duplicate pending proposal for the same (entity, asOf) is rejected with 409 DUPLICATE_PROVISION_PROPOSAL
    const first = await askProvision('2025-07-31', topUpLines);
    await expect(askProvision('2025-07-31', topUpLines)).rejects.toMatchObject({
      code: 'DUPLICATE_PROVISION_PROPOSAL',
      status: 409,
    });

    // 2. Concurrent requests for a fresh date serialize under advisory lock: exactly 1 succeeds, 1 rejects with 409
    const concurrent = await Promise.allSettled([
      askProvision('2025-08-31', topUpLines, member),
      askProvision('2025-08-31', topUpLines, adminUser),
    ]);
    const fulfilled = concurrent.filter((r) => r.status === 'fulfilled');
    const rejected = concurrent.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'DUPLICATE_PROVISION_PROPOSAL',
      status: 409,
    });

    // 3. Approving the first proposal posts TK 2294 (+2,000,000); requesting a second for 2025-07-31 rejects with 409
    await approveProposal(first.proposalId);
    await expect(askProvision('2025-07-31', topUpLines)).rejects.toMatchObject({
      code: 'DUPLICATE_PROVISION_PROPOSAL',
      status: 409,
    });

    // 3b. Approval-time double-posting guard: if a standing [DPHTK:2025-10-31] entry posts before approval,
    //     approving a pre-existing proposal for 2025-10-31 MUST reject with 409 DUPLICATE_PROVISION_PROPOSAL!
    const octProp = await askProvision('2025-10-31', topUpLines);
    await seedJournalEntry(org, '2025-10-31', `${inventoryProvisionKey('2025-10-31')} But toan da ghi`, [
      { account: '632', debit: '1000000', credit: '0' },
      { account: '2294', debit: '0', credit: '1000000' },
    ]);
    await expect(approveProposal(octProp.proposalId)).rejects.toMatchObject({
      code: 'DUPLICATE_PROVISION_PROPOSAL',
      status: 409,
    });

    // 4. Stale TK 2294 reversal check at approval time:
    //    Prepare a reversal of 1,500,000 (allowed while TK 2294 credit balance is 2,000,000),
    //    then drain 1,000,000 from TK 2294 via an intervening entry, leaving only 1,000,000;
    //    approving the stale reversal MUST reject with 409 INVENTORY_PROVISION_REVERSAL_EXCEEDS_BALANCE!
    const reversalLines = [
      { account: '2294', debit: '1500000', credit: '0' },
      { account: '632', debit: '0', credit: '1500000' },
    ];
    const revProp = await askProvision('2025-09-30', reversalLines);
    await seedJournalEntry(org, '2025-09-15', 'Hoan nhap mot phan TK 2294', [
      { account: '2294', debit: '1000000', credit: '0' },
      { account: '632', debit: '0', credit: '1000000' },
    ]);
    await expect(approveProposal(revProp.proposalId)).rejects.toMatchObject({
      code: 'INVENTORY_PROVISION_REVERSAL_EXCEEDS_BALANCE',
      status: 409,
    });
  });

  it('computes Global US GAAP USD GL/COGS tie-out on 1200-1230/1290/5000 (excluding 8900) and does not block provision on unrelated 1120 other receivables (#12438)', async () => {
    const owner = await identity('owner-us-gaap');
    const { orgId } = await createOrg(
      rt,
      asUser(owner),
      'Acme US Inventory LLC',
      undefined,
      undefined,
      {
        countryCode: 'US',
        localizationPack: 'global',
        baseCurrency: 'USD',
      },
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    const org: OrgCtx = { orgId, owner, viewer: owner, entity };

    await rt.execute(
      'finance.books.configure_global',
      { legalEntityId: org.entity, regime: 'us_gaap' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const todayRows = await adminQuery<{ today: string }>(
      "SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today",
    );
    const today = todayRows[0]?.today;
    if (!today) throw new Error('database today missing');
    const period = today.slice(0, 7);
    const monthStart = `${period}-01`;

    // Create Global stock items on 1200 (merchandise) and 1210 (raw materials) via command
    const merch = await rt.execute<{ id: string }>(
      'finance.stock_item.save',
      {
        itemId: null,
        legalEntityId: org.entity,
        code: 'US-SKU-1',
        name: 'Merchandise Widget',
        unit: 'pcs',
        stockAccount: '1200',
        trade: 'goods',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const rawMat = await rt.execute<{ id: string }>(
      'finance.stock_item.save',
      {
        itemId: null,
        legalEntityId: org.entity,
        code: 'US-RAW-1',
        name: 'Steel Sheet',
        unit: 'kg',
        stockAccount: '1210',
        trade: 'goods',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Opening stock in current month: 1200 = $200.50, 1210 = $50.25 (total sub-ledger = $250.75)
    await seedManualMove(org, merch.id, monthStart, '10', '200.50', true);
    await seedManualMove(org, rawMat.id, monthStart, '5', '50.25', true);

    // Seed matching GL balances on 1200 ($200.50), 1210 ($50.25), 1290 provision ($15.25),
    // unrelated 1120 Other Receivables ($75.00), COGS 5000 ($125.00), and 8900 closing (excluded!)
    await seedJournalEntry(org, monthStart, 'US GAAP opening inventory and other receivables', [
      { account: '1200', debit: '200.50', credit: '0' },
      { account: '1210', debit: '50.25', credit: '0' },
      { account: '1120', debit: '75.00', credit: '0' },
      { account: '1010', debit: '0', credit: '325.75' },
    ]);
    await seedJournalEntry(org, monthStart, 'Operating COGS and write-down allowance', [
      { account: '5000', debit: '125.00', credit: '0' },
      { account: '1290', debit: '0', credit: '15.25' },
      { account: '1010', debit: '0', credit: '109.75' },
    ]);
    await seedJournalEntry(org, monthStart, 'Close 5000 to 8900 income summary (excluded)', [
      { account: '8900', debit: '125.00', credit: '0' },
      { account: '5000', debit: '0', credit: '125.00' },
    ]);

    const out = await rt.query<FinanceInventoryHealthOut>(
      'finance.inventory_health.workbench',
      { period, asOf: today },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    expect(() => zFinanceInventoryHealthOut.parse(out)).not.toThrow();
    expect(out.regime).toBe('us_gaap');
    expect(out.gl.gl152).toBe('50.25');
    expect(out.gl.gl156).toBe('200.5');
    expect(out.gl.glInventoryGross).toBe('250.75');
    expect(out.gl.existingProvision2294).toBe('15.25');
    expect(out.gl.glInventoryNet).toBe('235.5');
    // Unrelated 1120 Other Receivables ($75.00) MUST NOT report as inventory shortage or block provision!
    expect(out.gl.waitingShortage1381).toBe('0');
    expect(out.provisionHint.prerequisites.hasWaitingShortage1381).toBe(false);
    // 1200 + 1210 tie out with GL -> 0 gap, no mismatch, readyForProposal = true
    expect(out.gl.subledger156Value).toBe('250.75');
    expect(out.gl.reconciliationGap156).toBe('0');
    expect(out.gl.glSubledgerMismatch).toBe(false);
    expect(out.cogsHealth.status).toBe('healthy');
    expect(out.provisionHint.prerequisites.readyForProposal).toBe(true);
    // COGS = 125.00 (8900 closing excluded!)
    expect(out.gl.periodCogs).toBe('125');
    expect(out.provisionHint.accounts).toEqual({ expense: '5000', provision: '1290' });

    // Request a decimal USD provision proposal on 5000/1290 (Dr 5000 10.50 / Cr 1290 10.50)
    const prop = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: JOURNAL_VOUCHER_COMMAND,
        input: {
          date: today,
          description: `${inventoryProvisionKey(today)} Inventory write-down provision top-up`,
          legalEntityId: org.entity,
          lines: [
            { account: '5000', debit: '10.5', credit: '0' },
            { account: '1290', debit: '0', credit: '10.5' },
          ],
        },
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(prop.proposalId).toBeTruthy();

    // Unreconciled 1210-only GL adjustment MUST trigger glSubledgerMismatch and block provision
    await seedJournalEntry(org, monthStart, 'Unreconciled raw materials GL adjustment', [
      { account: '1210', debit: '10.00', credit: '0' },
      { account: '1010', debit: '0', credit: '10.00' },
    ]);
    const mismatchOut = await rt.query<FinanceInventoryHealthOut>(
      'finance.inventory_health.workbench',
      { period, asOf: today },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(mismatchOut.gl.glSubledgerMismatch).toBe(true);
    expect(mismatchOut.gl.reconciliationGap156).toBe('10');
    expect(mismatchOut.provisionHint.prerequisites.readyForProposal).toBe(false);
  });
});
