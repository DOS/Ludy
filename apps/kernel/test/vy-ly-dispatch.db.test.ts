// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 31-3 Vy -> Ly dispatch (#13376):
// - Un-hired Ly blocks dispatch (LY_NOT_HIRED) and readiness reports actionable unhired state.
// - Disabled Ly blocks dispatch (LY_DISABLED).
// - All 3 dispatch kinds work with AI off and produce unposted/unsent drafts only:
//   1. month_end_close_pack (delegates to Wave 31-1 finance.close.autopilot_prepare)
//   2. ar_reminder_drafts (tainted proposal draft, zero payment_reminder_log / mail rows)
//   3. ap_payout_batch_draft (tainted proposal draft, zero disbursement_batch / bank transfer / journal rows)
// - Bogus, cross-org, and wrong-amount AI-supplied IDs are rejected deterministically.
// - Locked period returns 409 PERIOD_LOCKED.
// - Idempotent retry reuses the proposal; conflicting payload returns 409 IDEMPOTENCY_CONFLICT.
// - Approving finance.vy_ly.draft_acknowledge records review/acknowledgment only (zero side effects).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  VY_LY_DISPATCH_COMMAND,
  VY_LY_DISPATCH_LOOKUP_QUERY,
  VY_LY_DRAFT_ACK_COMMAND,
  VY_LY_READINESS_QUERY,
  type InboxDetail,
  type VyLyDispatchResult,
  type VyLyReadinessResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 31-3 Vy -> Ly dispatch (#13376)', () => {
  const dbName = `ludy_test_vy_ly_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-vy-ly-test', key: randomBytes(32) };

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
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

  async function unguarded<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    return admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const res = await fn(c);
        await c.query('COMMIT');
        return res;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  const person = (label: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@vy-ly.test`,
      name: `User ${label}`,
    });

  async function setLyEntitlement(
    orgId: string,
    status: 'active' | 'disabled' | 'suspended' | null,
    billingEntitled = true,
  ): Promise<void> {
    if (status === null) {
      await admin((c) =>
        c.query(
          `DELETE FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
          [orgId],
        ),
      );
      return;
    }
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, billing_entitled)
         VALUES ($1, 'finance', $2, $3)
         ON CONFLICT (org_id, coworker_key)
         DO UPDATE SET status = EXCLUDED.status, billing_entitled = EXCLUDED.billing_entitled`,
        [orgId, status, billingEntitled],
      ),
    );
  }

  async function seedOverdueCustomer(
    orgId: string,
    legalEntityId: string,
    name: string,
    amount: string,
    invoiceDate = '2026-08-01',
  ): Promise<string> {
    const partyId = randomUUID();
    const docId = randomUUID();
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'organization', $3, $4)`,
        [orgId, partyId, name, `ar-${partyId.slice(0, 8)}@example.test`],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', $4, $5, 'VND', $6::numeric, 0, $6::numeric, 'sale', $7)`,
        [orgId, docId, partyId, `AR-${docId.slice(0, 6)}`, invoiceDate, amount, legalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'AR sale seed', 'finance.purchase_document', $4, $5)`,
        [orgId, entryId, invoiceDate, docId, legalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', $3::numeric, 0, $4, $5),
                ($1, $2, 2, '511', 0, $3::numeric, NULL, $5)`,
        [orgId, entryId, amount, partyId, legalEntityId],
      );
      await c.query('COMMIT');
    });
    return partyId;
  }

  async function seedApprovedSupplierPayment(
    orgId: string,
    ownerId: string,
    legalEntityId: string,
    amount: string,
  ): Promise<{ supplierId: string; docId: string; paymentId: string }> {
    const supplierId = randomUUID();
    const docId = randomUUID();
    const entryId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC VyLy')`,
        [orgId, supplierId],
      ),
    );
    await rt.execute(
      'finance.supplier_bank_account.add',
      {
        partyId: supplierId,
        bankName: 'Vietcombank',
        accountHolder: 'NCC VYLY LTD',
        accountNumber: '012345678901',
      },
      { orgId, actor: asMfa(ownerId), idempotencyKey: randomUUID() },
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, $5, '2026-10-05', $6::numeric, 0, $6::numeric)`,
        [orgId, docId, legalEntityId, supplierId, `AP-${docId.slice(0, 6)}`, amount],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, '2026-10-05', 'AP purchase seed', 'finance.purchase_document', $4)`,
        [orgId, entryId, legalEntityId, docId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', $3::numeric, 0, NULL, $4),
                ($1, $2, 2, '331', 0, $3::numeric, $5, $4)`,
        [orgId, entryId, amount, legalEntityId, supplierId],
      );
      await c.query('COMMIT');
    });
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.supplier_payment.record', input: { purchaseDocumentId: docId } },
      { orgId, actor: asMfa(ownerId), idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: req.proposalId, revision: 1 },
      { orgId, actor: asMfa(ownerId), idempotencyKey: randomUUID() },
    );
    const paymentId = await admin(async (c) => {
      const row = await c.query<{ id: string }>(
        `SELECT id FROM ludy_finance.supplier_payment WHERE org_id = $1 AND purchase_document_id = $2`,
        [orgId, docId],
      );
      return row.rows[0]!.id;
    });
    await unguarded((c) =>
      c.query(
        `UPDATE ludy_finance.supplier_payment SET payable_after = pg_catalog.now() - interval '1 hour'
         WHERE org_id = $1 AND id = $2`,
        [orgId, paymentId],
      ),
    );
    return { supplierId, docId, paymentId };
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

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrlObj.toString(), max: 4 });
    db = createDb(pool);

    const vault = new CredentialVault([rootKey]);
    const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required' as const,
      subjectVault,
      keyedHashRoots: [hashRoot],
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('blocks dispatch when Ly is unhired or disabled and returns actionable readiness', async () => {
    const owner = await person('unhired-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Unhired ${randomUUID().slice(0, 6)}`);

    const r1 = await rt.query<VyLyReadinessResult>(VY_LY_READINESS_QUERY, {}, { actor: asUser(owner), orgId });
    expect(r1.readiness).toBe('unhired');
    expect(r1.readTools).toEqual([]);

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'month_end_close_pack',
          month: '2026-09',
          idempotencyKey: `unhired-close-${randomUUID().slice(0, 8)}`,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'disabled', true);
    const r2 = await rt.query<VyLyReadinessResult>(VY_LY_READINESS_QUERY, {}, { actor: asUser(owner), orgId });
    expect(r2.readiness).toBe('disabled');
    expect(r2.readTools).toEqual([]);

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          stage: 'overdue',
          idempotencyKey: `disabled-ar-${randomUUID().slice(0, 8)}`,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_DISABLED', status: 403 });
  });

  it('dispatches all 3 draft-only handlers idempotently with zero posted entries, sends, or transfers', async () => {
    const ownerA = await person('owner-a');
    const { orgId: orgA } = await createOrg(rt, asUser(ownerA), `OrgA ${randomUUID().slice(0, 6)}`);
    const ownerB = await person('owner-b');
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), `OrgB ${randomUUID().slice(0, 6)}`);
    const entityA = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgA],
          )
        ).rows[0]!.id,
    );
    const entityB = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgB],
          )
        ).rows[0]!.id,
    );

    await setLyEntitlement(orgA, 'active', true);
    await setLyEntitlement(orgB, 'active', true);

    const customerA = await seedOverdueCustomer(orgA, entityA, 'KH Qua Han A', '1500000', '2026-08-01');
    const customerB = await seedOverdueCustomer(orgB, entityB, 'KH Org B', '900000', '2026-08-01');
    const apA = await seedApprovedSupplierPayment(orgA, ownerA, entityA, '2000000');

    const countRows = async (table: string, orgId: string) =>
      admin(
        async (c) =>
          Number(
            (await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`, [orgId]))
              .rows[0]!.n,
          ),
      );

    const beforeJournal = await countRows('ludy_finance.journal_entry', orgA);
    const beforeReminders = await countRows('ludy_finance.payment_reminder_log', orgA);
    const beforeBatches = await countRows('ludy_finance.disbursement_batch', orgA);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgA);

    // 1. Month-end close autopilot pack draft dispatch (AI off).
    const closeRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'month_end_close_pack',
        month: '2026-09',
        legalEntityId: entityA,
        idempotencyKey: 'close-pack-key-0001',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(closeRes.kind).toBe('month_end_close_pack');
    expect(closeRes.postedEntriesCreated).toBe(0);
    expect(closeRes.outboundSendsCreated).toBe(0);
    expect(closeRes.bankTransfersCreated).toBe(0);
    expect(closeRes.requiresHumanApproval).toBe(true);

    // 2. AR overdue reminder draft dispatch with verified candidate + idempotent retry + conflict check.
    const arKey = 'ar-reminder-key-0001';
    const arRes1 = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'ar_reminder_drafts',
        legalEntityId: entityA,
        stage: 'overdue',
        asOfDate: '2026-10-31',
        candidates: [{ partyId: customerA, expectedTotal: '1500000', note: 'Follow up gently' }],
        idempotencyKey: arKey,
        taintedAiInput: true,
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(arRes1.status).toBe('prepared');
    expect(arRes1.createdProposalIds).toHaveLength(1);
    expect(arRes1.totalAmount).toBe('1500000');
    expect(arRes1.outboundSendsCreated).toBe(0);

    const arRes2 = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'ar_reminder_drafts',
        legalEntityId: entityA,
        stage: 'overdue',
        asOfDate: '2026-10-31',
        candidates: [{ partyId: customerA, expectedTotal: '1500000', note: 'Follow up gently' }],
        idempotencyKey: arKey,
        taintedAiInput: true,
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(arRes2.status).toBe('reused');
    expect(arRes2.reusedProposalIds).toEqual(arRes1.createdProposalIds);
    expect(arRes2.createdProposalIds).toEqual([]);

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: entityA,
          stage: 'due',
          asOfDate: '2026-10-31',
          idempotencyKey: arKey,
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });

    // Reject cross-org party, bogus UUID, and wrong amount deterministically.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: entityA,
          stage: 'overdue',
          asOfDate: '2026-10-31',
          candidates: [{ partyId: customerB }],
          idempotencyKey: 'ar-cross-org-key-01',
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_AI_CANDIDATE', status: 422 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: entityA,
          stage: 'overdue',
          asOfDate: '2026-10-31',
          candidates: [{ partyId: randomUUID() }],
          idempotencyKey: 'ar-bogus-000001',
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_AI_CANDIDATE', status: 422 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: entityA,
          stage: 'overdue',
          asOfDate: '2026-10-31',
          candidates: [{ partyId: customerA, expectedTotal: '1500001' }],
          idempotencyKey: 'ar-bad-amt-0001',
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'AI_AMOUNT_MISMATCH', status: 422 });

    // 3. AP payout draft batch dispatch + idempotent retry + wrong amount rejected.
    const apKey = 'ap-payout-key-0001';
    const apRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'ap_payout_batch_draft',
        legalEntityId: entityA,
        asOfDate: '2026-10-31',
        candidates: [{ supplierPaymentId: apA.paymentId, expectedAmount: '2000000' }],
        idempotencyKey: apKey,
        taintedAiInput: true,
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: apKey },
    );
    expect(apRes.status).toBe('prepared');
    expect(apRes.createdProposalIds).toHaveLength(1);
    expect(apRes.totalAmount).toBe('2000000');
    expect(apRes.bankTransfersCreated).toBe(0);

    // Retry lookup finds the completed dispatch result by actor + idempotencyKey before re-planning.
    const lookedUp = await rt.query<VyLyDispatchResult | null>(
      VY_LY_DISPATCH_LOOKUP_QUERY,
      { idempotencyKey: apKey, legalEntityId: entityA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(lookedUp).toMatchObject({
      kind: 'ap_payout_batch_draft',
      idempotencyKey: apKey,
      totalAmount: '2000000',
      createdProposalIds: apRes.createdProposalIds,
    });
    expect(
      await rt.query<VyLyDispatchResult | null>(
        VY_LY_DISPATCH_LOOKUP_QUERY,
        { idempotencyKey: 'missing-key-000001', legalEntityId: entityA },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).toBeNull();

    // Verify Inbox detail preview: owner sees itemized vyLyDraft with partyName; member sees null.
    const memberA = await person('member-a');
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        orgA,
        memberA,
      ]),
    );
    const arDetailOwner = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: arRes1.createdProposalIds[0]! },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(arDetailOwner.vyLyDraft).toMatchObject({
      draftType: 'ar_reminder_drafts',
      totalAmount: '1500000',
      itemCount: 1,
      taintedAiInput: true,
    });
    if (arDetailOwner.vyLyDraft?.draftType === 'ar_reminder_drafts') {
      expect(arDetailOwner.vyLyDraft.items[0]?.partyName).toBe('KH Qua Han A');
    }
    const apDetailOwner = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: apRes.createdProposalIds[0]! },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(apDetailOwner.vyLyDraft).toMatchObject({
      draftType: 'ap_payout_batch_draft',
      totalAmount: '2000000',
      itemCount: 1,
      taintedAiInput: true,
    });
    if (apDetailOwner.vyLyDraft?.draftType === 'ap_payout_batch_draft') {
      expect(apDetailOwner.vyLyDraft.items[0]?.partyName).toBe('NCC VyLy');
    }
    const arDetailMember = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: arRes1.createdProposalIds[0]! },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(arDetailMember.vyLyDraft).toBeNull();

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ap_payout_batch_draft',
          legalEntityId: entityA,
          asOfDate: '2026-10-31',
          candidates: [{ supplierPaymentId: apA.paymentId, expectedAmount: '1999999' }],
          idempotencyKey: 'ap-bad-amt-0001',
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'AI_AMOUNT_MISMATCH', status: 422 });

    // Approving draft_acknowledge records human review only (zero posting, send, or transfer).
    const ackProposalId = arRes1.createdProposalIds[0]!;
    const propRow = await admin(
      async (c) =>
        (
          await c.query<{ command: string; tainted: boolean; status: string }>(
            `SELECT command, tainted, status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
            [orgA, ackProposalId],
          )
        ).rows[0]!,
    );
    expect(propRow.command).toBe(VY_LY_DRAFT_ACK_COMMAND);
    expect(propRow.tainted).toBe(true);
    expect(propRow.status).toBe('pending');

    await rt.execute(
      'kernel.proposal.approve',
      { id: ackProposalId, revision: 1 },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    expect(await countRows('ludy_finance.journal_entry', orgA)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.payment_reminder_log', orgA)).toBe(beforeReminders);
    expect(await countRows('ludy_finance.disbursement_batch', orgA)).toBe(beforeBatches);
    expect(await countRows('ludy_finance.cash_voucher', orgA)).toBe(beforeVouchers);

    // Locked period refuses drafts cleanly.
    await rt.execute(
      'finance.period.lock',
      { month: '2026-10', legalEntityId: entityA },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: entityA,
          stage: 'overdue',
          asOfDate: '2026-10-31',
          idempotencyKey: 'ar-locked-period-01',
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_LOCKED', status: 409 });
  });

  it('rejects explicit AP candidate when a sibling approved payable creates a duplicate risk', async () => {
    const owner = await person('dup-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `DupOrg ${randomUUID().slice(0, 6)}`);
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );
    await setLyEntitlement(orgId, 'active', true);

    const ap1 = await seedApprovedSupplierPayment(orgId, owner, entityId, '2500000');
    const dupDocId = randomUUID();
    const dupEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, $5, '2026-10-05', 2500000::numeric, 0, 2500000::numeric)`,
        [orgId, dupDocId, entityId, ap1.supplierId, `AP-DUP-${dupDocId.slice(0, 6)}`],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, '2026-10-05', 'AP sibling duplicate seed', 'finance.purchase_document', $4)`,
        [orgId, dupEntryId, entityId, dupDocId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 2500000::numeric, 0, NULL, $3),
                ($1, $2, 2, '331', 0, 2500000::numeric, $4, $3)`,
        [orgId, dupEntryId, entityId, ap1.supplierId],
      );
      await c.query('COMMIT');
    });
    const req2 = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.supplier_payment.record', input: { purchaseDocumentId: dupDocId } },
      { orgId, actor: asMfa(owner), idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: req2.proposalId, revision: 1 },
      { orgId, actor: asMfa(owner), idempotencyKey: randomUUID() },
    );
    await unguarded((c) =>
      c.query(
        `UPDATE ludy_finance.supplier_payment SET payable_after = pg_catalog.now() - interval '1 hour'
         WHERE org_id = $1 AND purchase_document_id = $2`,
        [orgId, dupDocId],
      ),
    );

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ap_payout_batch_draft',
          legalEntityId: entityId,
          asOfDate: '2026-10-31',
          candidates: [{ supplierPaymentId: ap1.paymentId, expectedAmount: '2500000' }],
          idempotencyKey: 'ap-dup-0001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_AI_CANDIDATE', status: 422 });
  });

  it('fails closed with AR_INVOICE_LIMIT_EXCEEDED when selected customers exceed 2,000 invoices', async () => {
    const owner = await person('limit-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `LimitOrg ${randomUUID().slice(0, 6)}`);
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );
    await setLyEntitlement(orgId, 'active', true);

    const partyId = randomUUID();
    const balanceEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'KH Over Limit')`,
        [orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, '2026-08-01', 'AR limit balance seed', 'finance.manual', $2)`,
        [orgId, balanceEntryId, entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', 2001000::numeric, 0, $3, $4),
                ($1, $2, 2, '511', 0, 2001000::numeric, NULL, $4)`,
        [orgId, balanceEntryId, partyId, entityId],
      );
      await c.query(
        `WITH gen AS MATERIALIZED (
           SELECT g, pg_catalog.gen_random_uuid() AS doc_id, pg_catalog.gen_random_uuid() AS entry_id
           FROM pg_catalog.generate_series(1, 2001) AS g
         ),
         ins_docs AS (
           INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date,
             currency, subtotal, vat_amount, total, direction, legal_entity_id
           )
           SELECT $1, doc_id, $2, 'C26TLIM', 'LIM-' || g::text, '2026-08-01',
                  'VND', 1000::numeric, 0, 1000::numeric, 'sale', $3
           FROM gen
         )
         INSERT INTO ludy_finance.journal_entry (
           org_id, id, legal_entity_id, entry_date, description, source_type, source_id
         )
         SELECT $1, entry_id, $3, '2026-08-01', 'AR limit invoice seed', 'finance.purchase_document', doc_id
         FROM gen`,
        [orgId, partyId, entityId],
      );
      await c.query('COMMIT');
    });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: entityId,
          stage: 'overdue',
          asOfDate: '2026-10-31',
          candidates: [{ partyId }],
          idempotencyKey: 'ar-limit-2001-0001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'AR_INVOICE_LIMIT_EXCEEDED', status: 422 });
  });
});
