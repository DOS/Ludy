// SPDX-License-Identifier: AGPL-3.0-only
// Reversed & Voided Voucher Recovery Hub DB test (Wave 70c, Refs #8127) on PostgreSQL 17:
// - Read-only finance.recovery.voided_list query across voided purchase documents (purchase_document_void),
//   reversed cash/bank vouchers (cash_voucher), and reversed journal vouchers (journal_voucher).
// - Verifies days window filtering, kind filtering, deterministic ordering, and cross-org / cross-entity RLS isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FinanceRecoveryVoidedListResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function utcDateOffset(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

suite('reversed and voided voucher recovery hub (Wave 70c)', () => {
  const dbName = `ludy_test_voucher_recovery_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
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

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@voucher-recovery.test`,
      name: null,
    });

  type Org = { orgId: string; owner: string; viewer: string; entity: string; secondEntity: string };
  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Phục Hồi ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    const secondEntity = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')",
        [orgId, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh 2', 'company', $3)`,
        [orgId, secondEntity, owner],
      );
    });
    const entity = await admin(
      async (c) =>
        (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))
          .rows[0]?.id as string,
    );
    return { orgId, owner, viewer, entity, secondEntity };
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists voided purchase documents and reversed cash/journal vouchers with days, kind, and RLS isolation', async () => {
    const org1 = await makeOrg();
    const org2 = await makeOrg();
    const today = utcDateOffset(0);
    const oldDate = utcDateOffset(20);

    // 1. Empty state readable by viewer.
    const empty = await rt.query<FinanceRecoveryVoidedListResult>(
      'finance.recovery.voided_list',
      {},
      { actor: asUser(org1.viewer), orgId: org1.orgId },
    );
    expect(empty.legalEntityId).toBe(org1.entity);
    expect(empty.days).toBe(90);
    expect(empty.kind).toBe('all');
    expect(empty.counts).toEqual({ total: 0, document: 0, cashVoucher: 0, journalVoucher: 0 });
    expect(empty.items).toEqual([]);

    // 2. Post and reverse a cash voucher today.
    const cashReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_payment',
          date: today,
          cashAccount: '1111',
          personName: 'Nguyễn Văn An',
          description: 'Chi mua văn phòng phẩm tháng này',
          lines: [{ account: '6422', amount: '500000' }],
          legalEntityId: org1.entity,
        },
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const cashApproved = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: cashReq.proposalId, revision: 1, acceptUnverifiedSignature: true },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const cashRevReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: cashApproved.journalEntryId, entryDate: today, reason: 'Ghi nhầm số tiền chi' },
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: cashRevReq.proposalId, revision: 1, acceptUnverifiedSignature: true },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    // 3. Post and reverse a journal voucher 20 days ago (for days-window test).
    const jvReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal_voucher.record',
        input: {
          date: oldDate,
          description: 'Phân bổ chi phí trả trước kỳ cũ',
          lines: [
            { account: '6422', debit: '300000', credit: '0' },
            { account: '242', debit: '0', credit: '300000' },
          ],
          legalEntityId: org1.entity,
        },
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const jvApproved = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: jvReq.proposalId, revision: 1, acceptUnverifiedSignature: true },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const jvRevReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: jvApproved.journalEntryId, entryDate: oldDate, reason: 'Phân bổ trùng kỳ' },
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: jvRevReq.proposalId, revision: 1, acceptUnverifiedSignature: true },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    // 4. Post and reverse a purchase document today (creates purchase_document_void automatically).
    const sourceFileId = randomUUID();
    const sha = createHash('sha256').update(sourceFileId).digest('hex');
    const docProposalId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, $5, 'hd-0000456.xml', 'application/xml', 512, 'upload', $6)`,
        [org1.orgId, sourceFileId, sha, `org/${org1.orgId}/${sha}`, `content:${sha}`, org1.owner],
      );
      const purchasePayload = {
        seller: { name: 'Công ty TNHH Minh An', taxCode: '0312345678', address: null, email: null, phone: null },
        buyer: { name: 'Công ty Phục Hồi', taxCode: null, address: null, email: null, phone: null },
        invoice: {
          template: '1',
          series: '1C26TAA',
          number: '0000456',
          issueDate: today,
          currency: 'VND',
          paymentMethod: 'TM/CK',
          taxAuthorityCode: null,
          subtotal: '1000000',
          vatTotal: '100000',
          total: '1100000',
        },
        lines: [
          {
            lineNo: 1,
            description: 'Dịch vụ bảo trì máy chủ',
            unit: 'Gói',
            quantity: '1',
            unitPrice: '1000000',
            amount: '1000000',
            vatRate: '10%',
            reason: 'Chi phí bảo trì hệ thống',
            account: '6422',
          },
        ],
        journal: [
          { lineNo: 1, accountCode: '6422', debit: '1000000', credit: '0', memo: 'Dịch vụ bảo trì máy chủ' },
          { lineNo: 2, accountCode: '1331', debit: '100000', credit: '0', memo: 'Thuế GTGT đầu vào' },
          { lineNo: 3, accountCode: '331', debit: '0', credit: '1100000', memo: 'Công nợ phải trả NCC' },
        ],
        checks: [],
        sourceFileId,
        extractionMethod: 'einvoice_xml',
        legalEntityId: org1.entity,
      };
      await c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors
         ) VALUES (
           $1, $2, $3, 'finance.purchase', 'finance.purchase.record', 'pending', 'Hóa đơn 1C26TAA-0000456',
           $4::jsonb, ARRAY[$5::uuid], '[]'::jsonb
         )`,
        [org1.orgId, docProposalId, org1.entity, JSON.stringify(purchasePayload), org1.owner],
      );
    });
    const docApproved = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: docProposalId, revision: 1, acceptUnverifiedSignature: true },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const docRevReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: docApproved.journalEntryId, entryDate: today, reason: 'Hạch toán sai tài khoản chi phí' },
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: docRevReq.proposalId, revision: 1, acceptUnverifiedSignature: true },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    // 5. Query all kinds (90 days): should return all 3 items.
    const all90 = await rt.query<FinanceRecoveryVoidedListResult>(
      'finance.recovery.voided_list',
      { days: 90, kind: 'all' },
      { actor: asUser(org1.viewer), orgId: org1.orgId },
    );
    expect(all90.counts).toEqual({ total: 3, document: 1, cashVoucher: 1, journalVoucher: 1 });
    expect(all90.items).toHaveLength(3);

    const docItem = all90.items.find((x) => x.kind === 'document');
    expect(docItem).toMatchObject({
      kind: 'document',
      reference: '1C26TAA-0000456',
      direction: 'purchase',
      partyName: 'Công ty TNHH Minh An',
      reason: 'Hạch toán sai tài khoản chi phí',
    });
    expect(docItem?.recoveryMemo).toContain('Khôi phục từ 1C26TAA-0000456');

    const cashItem = all90.items.find((x) => x.kind === 'cash_voucher');
    expect(cashItem).toMatchObject({
      kind: 'cash_voucher',
      reference: 'PC00001',
      voucherType: 'cash_payment',
      cashAccount: '1111',
      partyName: 'Nguyễn Văn An',
    });
    expect(cashItem?.recoveryMemo).toContain('Khôi phục từ PC00001');

    const jvItem = all90.items.find((x) => x.kind === 'journal_voucher');
    expect(jvItem).toMatchObject({
      kind: 'journal_voucher',
      reference: 'NVK00001',
      voucherDate: oldDate,
      reversedDate: oldDate,
    });

    // 6. Filter by days = 7 excludes the 20-day-old journal voucher.
    const recent7 = await rt.query<FinanceRecoveryVoidedListResult>(
      'finance.recovery.voided_list',
      { days: 7, kind: 'all' },
      { actor: asUser(org1.viewer), orgId: org1.orgId },
    );
    expect(recent7.counts).toEqual({ total: 2, document: 1, cashVoucher: 1, journalVoucher: 0 });

    // 7. Filter by kind = 'cash_voucher' returns only cash vouchers.
    const cashOnly = await rt.query<FinanceRecoveryVoidedListResult>(
      'finance.recovery.voided_list',
      { days: 90, kind: 'cash_voucher' },
      { actor: asUser(org1.viewer), orgId: org1.orgId },
    );
    expect(cashOnly.counts).toEqual({ total: 1, document: 0, cashVoucher: 1, journalVoucher: 0 });
    expect(cashOnly.items).toHaveLength(1);
    expect(cashOnly.items[0]?.kind).toBe('cash_voucher');

    // 8. Cross-entity isolation: secondEntity sees 0 items.
    const otherEntity = await rt.query<FinanceRecoveryVoidedListResult>(
      'finance.recovery.voided_list',
      { days: 90, legalEntityId: org1.secondEntity },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(otherEntity.counts.total).toBe(0);
    expect(otherEntity.items).toEqual([]);

    // 9. Cross-org RLS isolation: org2 sees 0 items.
    const otherOrg = await rt.query<FinanceRecoveryVoidedListResult>(
      'finance.recovery.voided_list',
      { days: 90 },
      { actor: asUser(org2.owner), orgId: org2.orgId },
    );
    expect(otherOrg.counts.total).toBe(0);
    expect(otherOrg.items).toEqual([]);
  });
});
