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
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orchestrateVyToLyDispatch } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  VY_LY_DISPATCH_COMMAND,
  VY_LY_DISPATCH_LOOKUP_QUERY,
  VY_LY_DRAFT_ACK_COMMAND,
  VY_LY_DRAFT_REDACTED_TITLE,
  VY_LY_READINESS_QUERY,
  zInboxVyLyDraftPreview,
  type AgentProfile,
  type FinanceRiskControlSummary,
  type InboxDetail,
  type InboxItem,
  type VyActivityListResult,
  type VyLyDispatchResult,
  type VyOutputsListResult,
  type VyLyReadinessResult,
  type VyRoutineRunProposalsResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { syncPeriodBalanceDelta } from './finance-period-delta-sync.ts';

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

  async function assertVyLyDraftRedacted(orgId: string, nonAdminId: string, proposalId: string, privilegedId?: string) {
    const listed = await rt.query<InboxItem[]>(
      'kernel.inbox.list',
      { ids: [proposalId] },
      { actor: asUser(nonAdminId), orgId },
    );
    expect(listed).toHaveLength(1);
    const listItem = listed[0]!;
    expect(listItem.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    expect(listItem.title).not.toMatch(/\d/);
    expect(listItem.total).toBeNull();
    expect(listItem.issueDate).toBeNull();
    expect(listItem.confidenceReasons ?? []).not.toContain('high_value_amount');

    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asUser(nonAdminId), orgId },
    );
    expect(detail.vyLyDraft).toBeNull();
    expect(detail.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    expect(detail.title).not.toMatch(/\d/);
    expect(detail.total).toBeNull();
    expect(detail.issueDate).toBeNull();
    expect(detail.confidenceReasons ?? []).not.toContain('high_value_amount');

    const profile = await rt.query<AgentProfile>(
      'kernel.agent.profile.get',
      { coworkerKey: 'finance' },
      { actor: asUser(nonAdminId), orgId },
    );
    const pendingMatch = profile.pendingProposals.find((row) => row.id === proposalId);
    expect(pendingMatch).toBeDefined();
    expect(pendingMatch!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    for (const a of profile.activity.filter((row) => row.subjectType === 'proposal' && row.subjectId === proposalId)) {
      expect(a.summary).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    }

    const outputs = await rt.query<VyOutputsListResult>(
      'kernel.vy.outputs.list',
      { kind: 'proposal_draft', limit: 100 },
      { actor: asUser(nonAdminId), orgId },
    );
    const outputMatch = outputs.items.find((row) => row.proposalId === proposalId);
    expect(outputMatch).toBeDefined();
    expect(outputMatch!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);

    if (privilegedId) {
      const privListed = await rt.query<InboxItem[]>(
        'kernel.inbox.list',
        { ids: [proposalId] },
        { actor: asUser(privilegedId), orgId },
      );
      expect(privListed).toHaveLength(1);
      const privDetail = await rt.query<InboxDetail>(
        'kernel.inbox.get',
        { id: proposalId },
        { actor: asUser(privilegedId), orgId },
      );
      expect(privDetail.vyLyDraft).not.toBeNull();
      expect(privDetail.title).not.toBe(VY_LY_DRAFT_REDACTED_TITLE);
      expect(privListed[0]!.title).toBe(privDetail.title);
      expect(privDetail.total).toBe(privDetail.vyLyDraft!.totalAmount);
      expect(privDetail.issueDate).toBe(privDetail.vyLyDraft!.asOfDate);
    }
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

    // Verify Inbox detail preview & list metadata gating (#14310): owner/admin see full metadata; member/viewer see redacted metadata.
    const adminA = await person('admin-a');
    const memberA = await person('member-a');
    const viewerA = await person('viewer-a');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgA, adminA, memberA, viewerA],
      ),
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
    await assertVyLyDraftRedacted(orgA, memberA, arRes1.createdProposalIds[0]!, adminA);
    await assertVyLyDraftRedacted(orgA, viewerA, arRes1.createdProposalIds[0]!, ownerA);
    await assertVyLyDraftRedacted(orgA, memberA, apRes.createdProposalIds[0]!, adminA);
    await assertVyLyDraftRedacted(orgA, viewerA, apRes.createdProposalIds[0]!, ownerA);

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
      { actor: asMfa(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Decided Vy -> Ly drafts remain redacted in vy.activity.list for non-admins (#14310).
    for (const nonAdminId of [memberA, viewerA]) {
      const activity = await rt.query<VyActivityListResult>(
        'kernel.vy.activity.list',
        { limit: 100 },
        { actor: asUser(nonAdminId), orgId: orgA },
      );
      const decidedRow = activity.items.find((row) => row.proposalId === ackProposalId);
      expect(decidedRow).toBeDefined();
      expect(decidedRow!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
      expect(decidedRow!.title).not.toMatch(/\d/);
    }
    const ownerActivity = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { limit: 100 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const ownerDecidedRow = ownerActivity.items.find((row) => row.proposalId === ackProposalId);
    expect(ownerDecidedRow).toBeDefined();
    expect(ownerDecidedRow!.title).not.toBe(VY_LY_DRAFT_REDACTED_TITLE);

    // kernel.task.get redacts linked Vy -> Ly proposal title for non-admins (#14310).
    const linkedTask = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      { title: 'Review draft', assigneePositionId: null, proposalId: ackProposalId },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    for (const nonAdminId of [memberA, viewerA]) {
      const taskView = await rt.query<{ proposal: { id: string; title: string } | null }>(
        'kernel.task.get',
        { id: linkedTask.taskId },
        { actor: asUser(nonAdminId), orgId: orgA },
      );
      expect(taskView.proposal?.id).toBe(ackProposalId);
      expect(taskView.proposal?.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    }
    const ownerTaskView = await rt.query<{ proposal: { id: string; title: string } | null }>(
      'kernel.task.get',
      { id: linkedTask.taskId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerTaskView.proposal?.title).not.toBe(VY_LY_DRAFT_REDACTED_TITLE);

    // kernel.notification.list redacts live proposal title for a demoted/non-admin recipient (#14310).
    const notifId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.notification (org_id, id, user_id, kind, dedupe_key, subject_type, subject_id, legal_entity_id, detail)
         VALUES ($1, $2, $3, 'kernel.approval_waiting', $4, 'kernel.proposal', $5, $6, '{}'::jsonb)`,
        [orgA, notifId, memberA, `vyly-redaction-${notifId}`, ackProposalId, entityA],
      ),
    );
    const notifs = await rt.query<{ items: Array<{ id: string; detail: Record<string, string> }> }>(
      'kernel.notification.list',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    const notifRow = notifs.items.find((row) => row.id === notifId);
    expect(notifRow).toBeDefined();
    expect(notifRow!.detail.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);

    // kernel.vy.routine.run.proposals redacts title, total, currency, and issueDate for non-admins (#14310).
    const pendingApId = apRes.createdProposalIds[0]!;
    const routineId = randomUUID();
    const runId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine (org_id, id, owner_user_id, name, instruction, schedule_kind, status, created_by)
         VALUES ($1, $2, $3, 'Vy Ly redaction check', 'Check summary', 'manual', 'active', $3)`,
        [orgA, routineId, memberA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, private_read, status)
         VALUES ($1, $2, $3, $4, 'manual_run', now(), 'open_core_deterministic', 'worker', false, 'completed')`,
        [orgA, runId, routineId, memberA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, routine_run_id, proposal_id, coworker_key)
         VALUES ($1, $2, $3, 'finance')`,
        [orgA, runId, pendingApId],
      );
    });
    const routineMember = await rt.query<VyRoutineRunProposalsResult>(
      'kernel.vy.routine.run.proposals',
      { runId },
      { actor: asUser(memberA), orgId: orgA },
    );
    const memberProp = [
      ...routineMember.batchEligibleItems,
      ...routineMember.singleReviewItems,
      ...routineMember.decidedItems,
    ].find((row) => row.id === pendingApId);
    expect(memberProp).toBeDefined();
    expect(memberProp!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    expect(memberProp!.total).toBeNull();
    expect(memberProp!.currency).toBeNull();
    expect(memberProp!.issueDate).toBeNull();

    const routineAdmin = await rt.query<VyRoutineRunProposalsResult>(
      'kernel.vy.routine.run.proposals',
      { runId },
      { actor: asUser(adminA), orgId: orgA },
    );
    const adminProp = [
      ...routineAdmin.batchEligibleItems,
      ...routineAdmin.singleReviewItems,
      ...routineAdmin.decidedItems,
    ].find((row) => row.id === pendingApId);
    expect(adminProp).toBeDefined();
    expect(adminProp!.title).not.toBe(VY_LY_DRAFT_REDACTED_TITLE);
    expect(adminProp!.total).toBe('2000000');
    expect(adminProp!.currency).toBe('VND');
    expect(adminProp!.issueDate).toBe('2026-10-31');

    // finance.risk_control.summary redacts stale pending Vy -> Ly proposal titles for non-admins (#14310).
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.proposal SET created_at = now() - interval '30 days' WHERE org_id = $1 AND id = $2`, [
        orgA,
        pendingApId,
      ]),
    );
    for (const nonAdminId of [memberA, viewerA]) {
      const risk = await rt.query<FinanceRiskControlSummary>(
        'finance.risk_control.summary',
        { legalEntityId: entityA, month: '2026-10' },
        { actor: asUser(nonAdminId), orgId: orgA },
      );
      const staleRow = risk.stalePendingProposals.find((row) => row.proposalId === pendingApId);
      expect(staleRow).toBeDefined();
      expect(staleRow!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    }
    const adminRisk = await rt.query<FinanceRiskControlSummary>(
      'finance.risk_control.summary',
      { legalEntityId: entityA, month: '2026-10' },
      { actor: asUser(adminA), orgId: orgA },
    );
    const adminStaleRow = adminRisk.stalePendingProposals.find((row) => row.proposalId === pendingApId);
    expect(adminStaleRow).toBeDefined();
    expect(adminStaleRow!.title).not.toBe(VY_LY_DRAFT_REDACTED_TITLE);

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
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'KH Over Limit')`,
        [orgId, partyId],
      );
      await c.query(
        `CREATE TEMP TABLE _ar_limit_gen ON COMMIT DROP AS
         SELECT g, pg_catalog.gen_random_uuid() AS doc_id, pg_catalog.gen_random_uuid() AS entry_id
         FROM pg_catalog.generate_series(1, 2001) AS g`,
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (
           org_id, id, party_id, invoice_series, invoice_number, invoice_date,
           currency, subtotal, vat_amount, total, direction, legal_entity_id
         )
         SELECT $1, doc_id, $2, 'C26TLIM', 'LIM-' || g::text, '2026-08-01',
                'VND', 1000::numeric, 0, 1000::numeric, 'sale', $3
         FROM _ar_limit_gen`,
        [orgId, partyId, entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (
           org_id, id, legal_entity_id, entry_date, description, source_type, source_id
         )
         SELECT $1, entry_id, $2, '2026-08-01', 'AR limit invoice seed', 'finance.purchase_document', doc_id
         FROM _ar_limit_gen`,
        [orgId, entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (
           org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
         )
         SELECT $1::uuid, entry_id, 1, '131', 1000::numeric, 0, $2::uuid, $3::uuid FROM _ar_limit_gen
         UNION ALL
         SELECT $1::uuid, entry_id, 2, '511', 0, 1000::numeric, NULL::uuid, $3::uuid FROM _ar_limit_gen`,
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

  it('validates full explicit-request payload equality in dispatch_lookup and orchestrateVyToLyDispatch (#13498)', async () => {
    const owner = await person('lookup-eq-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `LookupEqOrg ${randomUUID().slice(0, 6)}`);
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );
    const branchEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch LookupEq', 'branch', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
    );
    await setLyEntitlement(orgId, 'active', true);

    const customerId = await seedOverdueCustomer(orgId, entityId, 'KH Lookup Eq', '1800000', '2026-08-01');
    const arKey = 'lookup-eq-ar-key-01';
    const baseArReq = {
      kind: 'ar_reminder_drafts' as const,
      legalEntityId: entityId,
      stage: 'overdue' as const,
      asOfDate: '2026-10-31',
      maxCustomers: 10,
      idempotencyKey: arKey,
      taintedAiInput: true,
    };

    const created = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      baseArReq,
      { actor: asUser(owner), orgId, idempotencyKey: arKey },
    );
    expect(created.status).toBe('prepared');
    expect(created.createdProposalIds).toHaveLength(1);

    // Exact match returns stored result.
    const exactMatch = await rt.query<VyLyDispatchResult | null>(
      VY_LY_DISPATCH_LOOKUP_QUERY,
      { idempotencyKey: arKey, legalEntityId: entityId, expectedRequest: baseArReq },
      { actor: asUser(owner), orgId },
    );
    expect(exactMatch).toMatchObject({
      kind: 'ar_reminder_drafts',
      idempotencyKey: arKey,
      createdProposalIds: created.createdProposalIds,
    });

    // Omitted defaults matching defaulted stored request also match.
    const defaultedMatch = await rt.query<VyLyDispatchResult | null>(
      VY_LY_DISPATCH_LOOKUP_QUERY,
      {
        idempotencyKey: arKey,
        legalEntityId: entityId,
        expectedRequest: {
          kind: 'ar_reminder_drafts',
          legalEntityId: entityId,
          asOfDate: '2026-10-31',
          idempotencyKey: arKey,
          taintedAiInput: true,
        },
      },
      { actor: asUser(owner), orgId },
    );
    expect(defaultedMatch?.createdProposalIds).toEqual(created.createdProposalIds);

    // Same kind with mismatched stage, maxCustomers, asOfDate, candidates, taintedAiInput, or legalEntityId returns null.
    const mismatches = [
      { ...baseArReq, stage: 'due' as const },
      { ...baseArReq, maxCustomers: 5 },
      { ...baseArReq, asOfDate: '2026-10-30' },
      { ...baseArReq, candidates: [{ partyId: customerId, expectedTotal: '1800000' }] },
      { ...baseArReq, taintedAiInput: false },
      { ...baseArReq, idempotencyKey: 'lookup-eq-other-key' },
      { ...baseArReq, legalEntityId: branchEntityId },
    ];
    for (const expectedRequest of mismatches) {
      const got = await rt.query<VyLyDispatchResult | null>(
        VY_LY_DISPATCH_LOOKUP_QUERY,
        { idempotencyKey: arKey, legalEntityId: entityId, expectedRequest },
        { actor: asUser(owner), orgId },
      );
      expect(got).toBeNull();
    }

    // End-to-end orchestrateVyToLyDispatch rejects same-kind mismatched explicit retry with IDEMPOTENCY_MISMATCH.
    const port = {
      query: <O = unknown>(name: string, input: unknown) =>
        rt.query<O>(name, input, { actor: asUser(owner), orgId }),
      execute: <O = unknown>(name: string, input: unknown, idempotencyKey?: string) =>
        rt.execute<O>(name, input, {
          actor: asUser(owner),
          orgId,
          idempotencyKey: idempotencyKey ?? randomUUID(),
        }),
    };
    await expect(
      orchestrateVyToLyDispatch(
        { runtime: port, config: null },
        {
          taskText: 'Nhac no den han',
          idempotencyKey: arKey,
          legalEntityId: entityId,
          todayIso: '2026-10-31',
          defaultMonth: '2026-10',
          explicitRequest: {
            kind: 'ar_reminder_drafts',
            legalEntityId: entityId,
            stage: 'due',
            asOfDate: '2026-10-31',
            maxCustomers: 10,
            idempotencyKey: arKey,
            taintedAiInput: true,
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_MISMATCH', status: 422 });

    // Matching explicit retry replays the stored result without creating a duplicate proposal.
    const replay = await orchestrateVyToLyDispatch(
      { runtime: port, config: null },
      {
        taskText: 'Nhac no qua han',
        idempotencyKey: arKey,
        legalEntityId: entityId,
        todayIso: '2026-10-31',
        defaultMonth: '2026-10',
        explicitRequest: baseArReq,
      },
    );
    expect(replay.dispatched).toBe(true);
    if (replay.dispatched) {
      expect(replay.result.createdProposalIds).toEqual(created.createdProposalIds);
    }

    // Month-end close dispatch_lookup also rejects mismatched month with same kind.
    const closeKey = 'lookup-eq-close-k01';
    const closeCreated = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'month_end_close_pack',
        month: '2026-09',
        legalEntityId: entityId,
        idempotencyKey: closeKey,
      },
      { actor: asUser(owner), orgId, idempotencyKey: closeKey },
    );
    expect(closeCreated.kind).toBe('month_end_close_pack');
    expect(
      await rt.query<VyLyDispatchResult | null>(
        VY_LY_DISPATCH_LOOKUP_QUERY,
        {
          idempotencyKey: closeKey,
          legalEntityId: entityId,
          expectedRequest: {
            kind: 'month_end_close_pack',
            month: '2026-09',
            legalEntityId: entityId,
            idempotencyKey: closeKey,
          },
        },
        { actor: asUser(owner), orgId },
      ),
    ).toMatchObject({ kind: 'month_end_close_pack', idempotencyKey: closeKey });
    expect(
      await rt.query<VyLyDispatchResult | null>(
        VY_LY_DISPATCH_LOOKUP_QUERY,
        {
          idempotencyKey: closeKey,
          legalEntityId: entityId,
          expectedRequest: {
            kind: 'month_end_close_pack',
            month: '2026-10',
            legalEntityId: entityId,
            idempotencyKey: closeKey,
          },
        },
        { actor: asUser(owner), orgId },
      ),
    ).toBeNull();
  });

  it('auto-select skips paused (including merged duplicates) and non-matching stage customers before top-N cap (#13498)', async () => {
    const owner = await person('autoselect-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `AutoSelOrg ${randomUUID().slice(0, 6)}`);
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

    const pausedKeptIds: string[] = [];
    const dueIds: string[] = [];
    const eligiblePartyId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      // 30 high-balance overdue customers that are paused (10 via a merged duplicate row).
      for (let i = 0; i < 30; i++) {
        const partyId = randomUUID();
        const docId = randomUUID();
        const entryId = randomUUID();
        const amount = String(10_000_000 - i * 10_000);
        pausedKeptIds.push(partyId);
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
           VALUES ($1, $2, 'organization', $3, $4)`,
          [orgId, partyId, `KH Paused ${i}`, `paused-${i}@example.test`],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'C26TP', $4, '2026-08-01', 'VND', $5::numeric, 0, $5::numeric, 'sale', $6)`,
          [orgId, docId, partyId, `P-${i}`, amount, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-08-01', 'AR paused seed', 'finance.purchase_document', $3, $4)`,
          [orgId, entryId, docId, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '131', $3::numeric, 0, $4, $5),
                  ($1, $2, 2, '511', 0, $3::numeric, NULL, $5)`,
          [orgId, entryId, amount, partyId, entityId],
        );
        if (i < 10) {
          const dupId = randomUUID();
          await c.query(
            `INSERT INTO ludy_kernel.party (org_id, id, kind, name, duplicate_of)
             VALUES ($1, $2, 'organization', $3, $4)`,
            [orgId, dupId, `KH Paused Dup ${i}`, partyId],
          );
          await c.query(
            `INSERT INTO ludy_finance.customer_collection (org_id, party_id, paused_until)
             VALUES ($1, $2, '2026-12-31')`,
            [orgId, dupId],
          );
        } else {
          await c.query(
            `INSERT INTO ludy_finance.customer_collection (org_id, party_id, paused_until)
             VALUES ($1, $2, '2026-12-31')`,
            [orgId, partyId],
          );
        }
      }

      // 55 unpaused customers with larger balances than the eligible overdue customer, all in stage 'due' (not 'overdue').
      for (let i = 0; i < 55; i++) {
        const partyId = randomUUID();
        const docId = randomUUID();
        const entryId = randomUUID();
        const amount = String(5_000_000 - i * 10_000);
        dueIds.push(partyId);
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
           VALUES ($1, $2, 'organization', $3, $4)`,
          [orgId, partyId, `KH Due ${i}`, `due-${i}@example.test`],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'C26TD', $4, '2026-10-01', 'VND', $5::numeric, 0, $5::numeric, 'sale', $6)`,
          [orgId, docId, partyId, `D-${i}`, amount, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-10-01', 'AR due seed', 'finance.purchase_document', $3, $4)`,
          [orgId, entryId, docId, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '131', $3::numeric, 0, $4, $5),
                  ($1, $2, 2, '511', 0, $3::numeric, NULL, $5)`,
          [orgId, entryId, amount, partyId, entityId],
        );
      }

      // Rank #86 overall (and #56 among unpaused customers): eligible overdue customer with smallest balance.
      const docId = randomUUID();
      const entryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'organization', 'KH Eligible Beyond 50', 'eligible@example.test')`,
        [orgId, eligiblePartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TO', 'ELIG-1', '2026-08-01', 'VND', 500000::numeric, 0, 500000::numeric, 'sale', $4)`,
        [orgId, docId, eligiblePartyId, entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-08-01', 'AR eligible seed', 'finance.purchase_document', $3, $4)`,
        [orgId, entryId, docId, entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', 500000::numeric, 0, $3, $4),
                ($1, $2, 2, '511', 0, 500000::numeric, NULL, $4)`,
        [orgId, entryId, eligiblePartyId, entityId],
      );
      await c.query('COMMIT');
    });

    const autoRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'ar_reminder_drafts',
        legalEntityId: entityId,
        stage: 'overdue',
        asOfDate: '2026-10-31',
        maxCustomers: 5,
        idempotencyKey: 'ar-autoselect-page2-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(autoRes.status).toBe('prepared');
    expect(autoRes.itemCount).toBe(1);
    expect(autoRes.totalAmount).toBe('500000');
    expect(autoRes.createdProposalIds).toHaveLength(1);

    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: autoRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(detail.vyLyDraft?.draftType).toBe('ar_reminder_drafts');
    if (detail.vyLyDraft?.draftType === 'ar_reminder_drafts') {
      expect(detail.vyLyDraft.items.map((i) => i.partyId)).toEqual([eligiblePartyId]);
      for (const id of [...pausedKeptIds, ...dueIds]) {
        expect(detail.vyLyDraft.items.map((i) => i.partyId)).not.toContain(id);
      }
    }
  });

  it('Wave 37-2: dispatches tax_risk_audit_brief (respects no_data) and recurring_expense_draft_pack with zero PII/side effects (#13752)', async () => {
    const owner = await person('w37-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `W37Org ${randomUUID().slice(0, 6)}`);
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'tax_risk_audit_brief',
          month: '2026-10',
          legalEntityId: entityId,
          idempotencyKey: 'w37-tax-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);

    // Empty org must respect #13707 no_data band and produce status 'empty' with zero proposals.
    const emptyTax = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_risk_audit_brief',
        month: '2026-10',
        legalEntityId: entityId,
        idempotencyKey: 'tax-empty-000001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyTax.status).toBe('empty');
    expect(emptyTax.itemCount).toBe(0);
    expect(emptyTax.createdProposalIds).toEqual([]);
    expect(emptyTax.postedEntriesCreated).toBe(0);
    expect(emptyTax.outboundSendsCreated).toBe(0);
    expect(emptyTax.bankTransfersCreated).toBe(0);

    // Seed one active recurring expense template with a secret free-text label that must NOT leak into the draft payload.
    const secretLabel = 'Secret Rent Landlord Nguyen Van A 0123456789';
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.recurring_expense_template
           (org_id, legal_entity_id, label, category, voucher_type, amount, expense_account, cash_account, day_of_month, active)
         VALUES ($1, $2, $3, 'rent', 'bank_debit', 5000000::numeric, '6422', '1121', 5, true)`,
        [orgId, entityId, secretLabel],
      );
    });

    const recRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'recurring_expense_draft_pack',
        month: '2026-10',
        legalEntityId: entityId,
        maxTemplates: 10,
        idempotencyKey: 'w37-rec-pack-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(recRes.status).toBe('prepared');
    expect(recRes.itemCount).toBe(1);
    expect(recRes.totalAmount).toBe('5000000');
    expect(recRes.postedEntriesCreated).toBe(0);
    expect(recRes.outboundSendsCreated).toBe(0);
    expect(recRes.bankTransfersCreated).toBe(0);

    const recDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: recRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(recDetail.vyLyDraft?.draftType).toBe('recurring_expense_draft_pack');
    expect(JSON.stringify(recDetail.vyLyDraft)).not.toContain(secretLabel);

    // Idempotent replay reuses the existing proposal.
    const recReplay = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'recurring_expense_draft_pack',
        month: '2026-10',
        legalEntityId: entityId,
        maxTemplates: 10,
        idempotencyKey: 'w37-rec-pack-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(recReplay.status).toBe('reused');
    expect(recReplay.reusedProposalIds).toEqual(recRes.createdProposalIds);

    // Seed one journal entry so tax_risk_audit_brief moves out of no_data and prepares a review-only draft.
    const txEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-15'::date, 'Seed activity for tax risk brief', 'finance.manual', $3, $4)`,
        [orgId, txEntryId, randomUUID(), entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 1000000::numeric, 0, $3),
                ($1, $2, 2, '1121', 0, 1000000::numeric, $3)`,
        [orgId, txEntryId, entityId],
      );
      await c.query('COMMIT');
    });

    const populatedTax = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_risk_audit_brief',
        month: '2026-10',
        legalEntityId: entityId,
        idempotencyKey: 'tax-brief-active-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(populatedTax.status).toBe('prepared');
    expect(populatedTax.createdProposalIds).toHaveLength(1);
    expect(populatedTax.postedEntriesCreated).toBe(0);
    expect(populatedTax.outboundSendsCreated).toBe(0);
    expect(populatedTax.bankTransfersCreated).toBe(0);

    const taxDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: populatedTax.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(taxDetail.vyLyDraft?.draftType).toBe('tax_risk_audit_brief');
    if (taxDetail.vyLyDraft?.draftType === 'tax_risk_audit_brief') {
      expect(taxDetail.vyLyDraft.hasData).toBe(true);
      expect(taxDetail.vyLyDraft.riskBand).not.toBe('no_data');
    }

    // Member cannot read vyLyDraft preview, total, or aggregate counts in title (#14310).
    const w37Member = await person('w37-member');
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        orgId,
        w37Member,
      ]),
    );
    await assertVyLyDraftRedacted(orgId, w37Member, recRes.createdProposalIds[0]!, owner);
    await assertVyLyDraftRedacted(orgId, w37Member, populatedTax.createdProposalIds[0]!, owner);
  });

  it('Wave 38-5: dispatches vat_tie_audit_brief and bank_unmatched_triage_pack with exact decimals, no_data gating, zero PII, RBAC, and zero side effects (#13798)', async () => {
    const owner = await person('w38-owner');
    const member = await person('w38-member');
    const { orgId } = await createOrg(rt, asUser(owner), `W38Org ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        orgId,
        member,
      ]),
    );
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'vat_tie_audit_brief',
          period: '2026-10',
          legalEntityId: entityId,
          idempotencyKey: 'w38-vat-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);

    // Ordinary member rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'bank_unmatched_triage_pack',
          legalEntityId: entityId,
          idempotencyKey: 'w38-bnk-member-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Empty org returns 'empty' (no_data semantics) for both kinds with zero proposals.
    const emptyVat = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'vat_tie_audit_brief',
        period: '2026-10',
        legalEntityId: entityId,
        idempotencyKey: 'vat-empty-000001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyVat.status).toBe('empty');
    expect(emptyVat.createdProposalIds).toEqual([]);
    expect(emptyVat.totalAmount).toBe('0');

    const emptyBank = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'bank_unmatched_triage_pack',
        legalEntityId: entityId,
        asOfDate: '2026-10-31',
        idempotencyKey: 'bank-empty-000001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyBank.status).toBe('empty');
    expect(emptyBank.createdProposalIds).toEqual([]);
    expect(emptyBank.totalAmount).toBe('0');

    // Seed a manual debit on 1331 so vat.ledger_tie shows an exact 250000 input difference, plus zero PII.
    const vatEntryId = randomUUID();
    const secretMemo = 'Secret VAT Vendor Nguyen Thi B 0987654321';
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-12'::date, $3, 'finance.manual', $4, $5)`,
        [orgId, vatEntryId, secretMemo, randomUUID(), entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '1331', 250000::numeric, 0, $3),
                ($1, $2, 2, '1121', 0, 250000::numeric, $3)`,
        [orgId, vatEntryId, entityId],
      );
      await c.query('COMMIT');
    });

    const countRows = async (table: string, targetOrgId: string) =>
      admin(
        async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`,
                [targetOrgId],
              )
            ).rows[0]!.n,
          ),
      );

    const beforeJournal = await countRows('ludy_finance.journal_entry', orgId);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgId);

    const vatRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'vat_tie_audit_brief',
        period: '2026-10',
        legalEntityId: entityId,
        idempotencyKey: 'w38-vat-active-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(vatRes.status).toBe('prepared');
    expect(vatRes.totalAmount).toBe('250000');
    expect(vatRes.createdProposalIds).toHaveLength(1);
    expect(vatRes.postedEntriesCreated).toBe(0);
    expect(vatRes.outboundSendsCreated).toBe(0);
    expect(vatRes.bankTransfersCreated).toBe(0);

    const vatDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: vatRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(vatDetail.vyLyDraft?.draftType).toBe('vat_tie_audit_brief');
    expect(JSON.stringify(vatDetail.vyLyDraft)).not.toContain(secretMemo);
    if (vatDetail.vyLyDraft?.draftType === 'vat_tie_audit_brief') {
      expect(vatDetail.vyLyDraft.hasData).toBe(true);
      expect(vatDetail.vyLyDraft.hasMismatch).toBe(true);
      expect(vatDetail.vyLyDraft.inputTie).toEqual({
        working: '0',
        ledger: '250000',
        difference: '250000',
      });
      expect(vatDetail.vyLyDraft.indicator24).toBe('0');
      expect(vatDetail.vyLyDraft.indicator35).toBe('0');
    }

    // Member cannot inspect vyLyDraft preview, total, or aggregate counts in title (#14310).
    await assertVyLyDraftRedacted(orgId, member, vatRes.createdProposalIds[0]!, owner);

    // Idempotent replay reuses the existing VAT proposal.
    const vatReplay = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'vat_tie_audit_brief',
        period: '2026-10',
        legalEntityId: entityId,
        idempotencyKey: 'w38-vat-active-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(vatReplay.status).toBe('reused');
    expect(vatReplay.reusedProposalIds).toEqual(vatRes.createdProposalIds);

    // Seed an unmatched bank line with a TT133 keyword description that must NOT leak raw text into the proposal.
    const rawBankDesc = 'PHI CHUYEN KHOAN SECRET REF 9988776655';
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
         VALUES ($1, '1121', $2, 1, '2026-10-18'::date, $3, -55000::numeric, $4)`,
        [orgId, randomUUID(), rawBankDesc, entityId],
      ),
    );

    const bankRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'bank_unmatched_triage_pack',
        legalEntityId: entityId,
        asOfDate: '2026-10-31',
        maxLines: 25,
        idempotencyKey: 'w38-bnk-active-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(bankRes.status).toBe('prepared');
    expect(bankRes.itemCount).toBe(1);
    expect(bankRes.totalAmount).toBe('55000');
    expect(bankRes.postedEntriesCreated).toBe(0);
    expect(bankRes.outboundSendsCreated).toBe(0);
    expect(bankRes.bankTransfersCreated).toBe(0);

    const bankDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: bankRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(bankDetail.vyLyDraft?.draftType).toBe('bank_unmatched_triage_pack');
    expect(JSON.stringify(bankDetail.vyLyDraft)).not.toContain(rawBankDesc);
    if (bankDetail.vyLyDraft?.draftType === 'bank_unmatched_triage_pack') {
      expect(bankDetail.vyLyDraft.totalOpenCount).toBe(1);
      expect(bankDetail.vyLyDraft.suggestedCount).toBe(1);
      expect(bankDetail.vyLyDraft.items[0]?.suggestionSource).toBe('keyword');
      expect(bankDetail.vyLyDraft.items[0]?.suggestedAccountCode).toBe('6422');
      expect(bankDetail.vyLyDraft.items[0]?.amount).toBe('55000');
      expect(bankDetail.vyLyDraft.items[0]?.direction).toBe('out');
      // What Vy reports of the last 30 days of reconciliation (#14426).
      expect(bankDetail.vyLyDraft.reconciliation).toMatchObject({ windowDays: 30, totalLines: 1, reconciledCount: 0, autoMatchRatePct: 0, noCandidateCount: 1, guidance: 'book_outgoing', truncated: false });
    }

    // Seed two additional non-zero open lines to verify exact overflow skippedCount and totalOpenCount when maxLines caps the pack.
    // (ludy_finance.bank_line enforces CHECK (amount <> 0) via bank_line_amount_check.)
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
         VALUES ($1, '1121', $2, 2, '2026-10-19'::date, 'PHI CHUYEN KHOAN B', -10000::numeric, $3),
                ($1, '1121', $2, 3, '2026-10-20'::date, 'PHI CHUYEN KHOAN C', -20000::numeric, $3)`,
        [orgId, randomUUID(), entityId],
      ),
    );
    const bankPartialRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'bank_unmatched_triage_pack',
        legalEntityId: entityId,
        asOfDate: '2026-10-31',
        maxLines: 1,
        idempotencyKey: 'bank-partial-0001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(bankPartialRes.status).toBe('prepared');
    expect(bankPartialRes.itemCount).toBe(1);
    expect(bankPartialRes.skippedCount).toBe(2);
    const bankPartialDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: bankPartialRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    if (bankPartialDetail.vyLyDraft?.draftType === 'bank_unmatched_triage_pack') {
      expect(bankPartialDetail.vyLyDraft.totalOpenCount).toBe(3);
    }

    // Member cannot inspect vyLyDraft preview, total, or aggregate counts in title (#14310).
    await assertVyLyDraftRedacted(orgId, member, bankRes.createdProposalIds[0]!, owner);
    await assertVyLyDraftRedacted(orgId, member, bankPartialRes.createdProposalIds[0]!, owner);

    // Zero auto-posting or voucher creation occurred.
    expect(await countRows('ludy_finance.journal_entry', orgId)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.cash_voucher', orgId)).toBe(beforeVouchers);
  });

  it('Wave 44-2: dispatches books_health_and_unusual_entries_pack with ended-month gate, score/checks, bounded decimal entries, cross-org/RBAC/kill-switch safety, and zero side effects (#14165)', async () => {
    const owner = await person('w44-owner');
    const member = await person('w44-member');
    const otherOwner = await person('w44-other-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `W44Org ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), `W44Other ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        orgId,
        member,
      ]),
    );
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );
    const otherEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [otherOrgId],
          )
        ).rows[0]!.id,
    );

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2026-10',
          legalEntityId: entityId,
          idempotencyKey: 'w44-bhl-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);

    // Ordinary member rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2026-10',
          legalEntityId: entityId,
          idempotencyKey: 'w44-bhl-member-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Cross-org legalEntityId fails closed.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2026-10',
          legalEntityId: otherEntityId,
          idempotencyKey: 'w44-bhl-xorg-001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Current/ongoing month is rejected (ended-month only for unusual entries, Asia/Ho_Chi_Minh matches databaseToday).
    const currentMonth = await admin(
      async (c) =>
        (
          await c.query<{ ym: string }>(
            `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS ym`,
          )
        ).rows[0]!.ym,
    );
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: currentMonth,
          legalEntityId: entityId,
          idempotencyKey: 'books-curmon-0001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MONTH_NOT_ENDED', status: 422 });

    // Empty org + ended month returns 'empty' (no_data semantics) with zero proposals.
    const emptyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        legalEntityId: entityId,
        idempotencyKey: 'books-empty-00001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyRes.status).toBe('empty');
    expect(emptyRes.createdProposalIds).toEqual([]);
    expect(emptyRes.totalAmount).toBe('0');

    // Seed a Saturday (2026-10-17) manual journal voucher touching control account 331 (>= 5,000,000 VND)
    // so ONE entry matches TWO rules (control_manual + off_day), verifying totalAmount does NOT double-count.
    // The secret PII memo must NOT leak into the draft proposal payload.
    const dualHitJvId = randomUUID();
    const dualHitEntryId = randomUUID();
    const secretMemo = 'Confidential Director Bonus Tran Van C 0901234567';
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_voucher (org_id, id, legal_entity_id, number, voucher_date, description)
         VALUES ($1, $2, $3, 1, '2026-10-17'::date, $4)`,
        [orgId, dualHitJvId, entityId, secretMemo],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-17'::date, $3, 'finance.journal_voucher', $4, $5)`,
        [orgId, dualHitEntryId, secretMemo, dualHitJvId, entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '331', 6500000::numeric, 0, $3),
                ($1, $2, 2, '1111', 0, 6500000::numeric, $3)`,
        [orgId, dualHitEntryId, entityId],
      );
      await c.query('COMMIT');
    });

    const countRows = async (table: string, targetOrgId: string) =>
      admin(
        async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`,
                [targetOrgId],
              )
            ).rows[0]!.n,
          ),
      );

    const beforeJournal = await countRows('ludy_finance.journal_entry', orgId);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgId);
    const beforeMarks = await countRows('ludy_finance.entry_review_mark', orgId);

    const res = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w44-bhl-active-1',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(res.status).toBe('prepared');
    expect(res.itemCount).toBe(2);
    // Distinct entryId sum must be 6500000, NOT 13000000.
    expect(res.totalAmount).toBe('6500000');
    expect(res.createdProposalIds).toHaveLength(1);
    expect(res.postedEntriesCreated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.bankTransfersCreated).toBe(0);

    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: res.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(detail.vyLyDraft?.draftType).toBe('books_health_and_unusual_entries_pack');
    expect(JSON.stringify(detail.vyLyDraft)).not.toContain(secretMemo);
    if (detail.vyLyDraft?.draftType === 'books_health_and_unusual_entries_pack') {
      expect(detail.vyLyDraft.month).toBe('2026-10');
      expect(detail.vyLyDraft.hasData).toBe(true);
      expect(detail.vyLyDraft.score).toBeGreaterThanOrEqual(0);
      expect(detail.vyLyDraft.score).toBeLessThanOrEqual(100);
      expect(detail.vyLyDraft.checks.length).toBeGreaterThan(0);
      expect(detail.vyLyDraft.items).toHaveLength(2);
      expect(detail.vyLyDraft.totalAmount).toBe('6500000');
      expect(detail.vyLyDraft.items.map((i) => i.rule).sort()).toEqual(['control_manual', 'off_day']);
      expect(detail.vyLyDraft.items.every((i) => i.entryId === dualHitEntryId.toLowerCase())).toBe(true);
      expect(detail.vyLyDraft.items.every((i) => i.amount === '6500000')).toBe(true);
    }

    // Stored proposal payload explicitly forbids auto review mark, ledger posting, and outbound sends.
    const storedPayload = await admin(
      async (c) =>
        (
          await c.query<{ payload: Record<string, unknown> }>(
            `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
            [orgId, res.createdProposalIds[0]!],
          )
        ).rows[0]!.payload,
    );
    expect(storedPayload.autoReviewMarkAllowed).toBe(false);
    expect(storedPayload.ledgerPostAllowed).toBe(false);
    expect(storedPayload.outboundSendAllowed).toBe(false);
    expect(storedPayload.requiresHumanApproval).toBe(true);

    // Member cannot inspect vyLyDraft preview, total, or aggregate counts in title (#14310).
    await assertVyLyDraftRedacted(orgId, member, res.createdProposalIds[0]!, owner);

    // Idempotent replay reuses the existing proposal.
    const replay = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w44-bhl-active-1',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(replay.status).toBe('reused');
    expect(replay.reusedProposalIds).toEqual(res.createdProposalIds);

    // Engage finance module kill switch and verify orchestrator skips AI while still working deterministically.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'finance', 'wave44-test', $2)`,
        [orgId, owner],
      ),
    );
    const killOut = await orchestrateVyToLyDispatch(
      {
        runtime: {
          query: (name, qInput) => rt.query(name, qInput, { actor: asUser(owner), orgId }),
          execute: (name, cInput, key) =>
            rt.execute(name, cInput, { actor: asUser(owner), orgId, idempotencyKey: key ?? randomUUID() }),
        },
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator: async () => {
          throw new Error('AI generator must not run when kill switch is engaged');
        },
      },
      {
        taskText: 'Kiểm tra sức khỏe sổ sách tháng 2026-10',
        idempotencyKey: 'w44-bhl-killsw-1',
        legalEntityId: entityId,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(killOut.status).toBe('prepared');
    expect(killOut.dispatched).toBe(true);
    expect(killOut.ai).toBe('off');
    if (killOut.dispatched) {
      expect(killOut.killSwitched).toBe(true);
      expect(killOut.result.kind).toBe('books_health_and_unusual_entries_pack');
      expect(killOut.result.postedEntriesCreated).toBe(0);
      expect(killOut.result.outboundSendsCreated).toBe(0);
      expect(killOut.result.bankTransfersCreated).toBe(0);
    }

    // Zero writes to journal_entry, cash_voucher, or entry_review_mark (human-only!).
    expect(await countRows('ludy_finance.journal_entry', orgId)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.cash_voucher', orgId)).toBe(beforeVouchers);
    expect(await countRows('ludy_finance.entry_review_mark', orgId)).toBe(beforeMarks);
  });

  it('Wave 45-2: dispatches bad_debt_and_cash_forecast_pack with TK 2293 vs booked provision, 13-week shortfall weeks, decimal math, auth/cross-org/cross-entity/kill-switch safety, and zero side effects (#14189)', async () => {
    const owner = await person('w45-owner');
    const member = await person('w45-member');
    const accountant = await person('w45-acct');
    const otherOwner = await person('w45-other-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `W45Org ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), `W45Other ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgId, member, accountant],
      ),
    );
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );
    const branchEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch W45', 'branch', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
    );
    const otherEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [otherOrgId],
          )
        ).rows[0]!.id,
    );

    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: accountant,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntityId,
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'bad_debt_and_cash_forecast_pack',
          asOfDate: '2026-11-30',
          legalEntityId: entityId,
          idempotencyKey: 'w45-bdc-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);

    // Ordinary member rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'bad_debt_and_cash_forecast_pack',
          asOfDate: '2026-11-30',
          legalEntityId: entityId,
          idempotencyKey: 'w45-bdc-member-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Entity-scoped chief accountant blocked on unassigned entity (403 LEGAL_ENTITY_NOT_ALLOWED)
    // and blocked on assigned entity (403 FORBIDDEN, owner/admin only).
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'bad_debt_and_cash_forecast_pack',
          asOfDate: '2026-11-30',
          legalEntityId: entityId,
          idempotencyKey: 'bdc-xent-00001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'bad_debt_and_cash_forecast_pack',
          asOfDate: '2026-11-30',
          legalEntityId: branchEntityId,
          idempotencyKey: 'w45-bdc-acct-001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org legalEntityId fails closed.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'bad_debt_and_cash_forecast_pack',
          asOfDate: '2026-11-30',
          legalEntityId: otherEntityId,
          idempotencyKey: 'w45-bdc-xorg-001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Empty org returns 'empty' (no_data) with zero proposals.
    const emptyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'bad_debt_and_cash_forecast_pack',
        asOfDate: '2026-11-30',
        legalEntityId: entityId,
        idempotencyKey: 'bdc-empty-0001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyRes.status).toBe('empty');
    expect(emptyRes.createdProposalIds).toEqual([]);
    expect(emptyRes.totalAmount).toBe('0');

    // Manual cash_forecast_item alone (zero journal entries) still produces a shortfall proposal.
    const manualOnlyOrg = await createOrg(rt, asUser(owner), `W45Manual ${randomUUID().slice(0, 6)}`);
    await setLyEntitlement(manualOnlyOrg.orgId, 'active', true);
    const manualEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [manualOnlyOrg.orgId],
          )
        ).rows[0]!.id,
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.cash_forecast_item (org_id, legal_entity_id, label, category, direction, amount, first_date, recurrence, created_by)
         VALUES ($1, $2, 'Planned office rent', 'rent', 'out', 1200000::numeric, '2026-12-08'::date, 'once', $3)`,
        [manualOnlyOrg.orgId, manualEntityId, owner],
      ),
    );
    const manualOnlyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'bad_debt_and_cash_forecast_pack',
        asOfDate: '2026-11-30',
        legalEntityId: manualEntityId,
        idempotencyKey: 'bdc-manual-0001',
      },
      { actor: asUser(owner), orgId: manualOnlyOrg.orgId, idempotencyKey: randomUUID() },
    );
    expect(manualOnlyRes.status).toBe('prepared');
    expect(manualOnlyRes.totalAmount).toBe('1200000');

    // Seed overdue AR invoice (2026-03-15 -> months_6_to_12 on 2026-11-30 -> 30% = 3,000,000 VND),
    // booked TK 2293 provision = 1,000,000 VND (top_up = 2,000,000 VND),
    // opening cash = 500,000 VND, and a one-off rent outflow of 2,000,000 VND on 2026-12-10 (week 2 -> -1,500,000 VND shortfall).
    const secretPartyName = 'Confidential Customer Le Thi D AcmeRef';
    const secretRentLabel = 'Secret Penthouse Rent Nguyen Van E';
    await seedOverdueCustomer(orgId, entityId, secretPartyName, '10000000', '2026-03-15');
    await admin(async (c) => {
      await c.query('BEGIN');
      const provEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-31'::date, 'Booked allowance seed', 'finance.journal_voucher', $3, $4)`,
        [orgId, provEntryId, randomUUID(), entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '642', 1000000::numeric, 0, $3),
                ($1, $2, 2, '2293', 0, 1000000::numeric, $3)`,
        [orgId, provEntryId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, provEntryId);
      const cashEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-31'::date, 'Opening cash seed', 'finance.journal_voucher', $3, $4)`,
        [orgId, cashEntryId, randomUUID(), entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '1111', 500000::numeric, 0, $3),
                ($1, $2, 2, '4111', 0, 500000::numeric, $3)`,
        [orgId, cashEntryId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, cashEntryId);
      await c.query(
        `INSERT INTO ludy_finance.cash_forecast_item (org_id, legal_entity_id, label, category, direction, amount, first_date, recurrence, created_by)
         VALUES ($1, $2, $3, 'rent', 'out', 2000000::numeric, '2026-12-10'::date, 'once', $4)`,
        [orgId, entityId, secretRentLabel, owner],
      );
      await c.query('COMMIT');
    });

    const countRows = async (table: string, targetOrgId: string) =>
      admin(
        async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`,
                [targetOrgId],
              )
            ).rows[0]!.n,
          ),
      );
    const beforeJournal = await countRows('ludy_finance.journal_entry', orgId);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgId);

    const res = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'bad_debt_and_cash_forecast_pack',
        asOfDate: '2026-11-30',
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w45-bdc-active-1',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(res.status).toBe('prepared');
    expect(res.createdProposalIds).toHaveLength(1);
    // Exposure = |2,000,000 top-up| + 1,500,000 cash shortfall = 3,500,000 VND.
    expect(res.totalAmount).toBe('3500000');
    expect(res.postedEntriesCreated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.bankTransfersCreated).toBe(0);

    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: res.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(detail.vyLyDraft?.draftType).toBe('bad_debt_and_cash_forecast_pack');
    const serialized = JSON.stringify(detail.vyLyDraft);
    expect(serialized).not.toContain(secretPartyName);
    expect(serialized).not.toContain(secretRentLabel);
    if (detail.vyLyDraft?.draftType === 'bad_debt_and_cash_forecast_pack') {
      expect(detail.vyLyDraft.badDebt.provisionAccount).toBe('2293');
      expect(detail.vyLyDraft.badDebt.expenseAccount).toBe('642');
      expect(detail.vyLyDraft.badDebt.requiredProvision).toBe('3000000');
      expect(detail.vyLyDraft.badDebt.bookedProvision).toBe('1000000');
      expect(detail.vyLyDraft.badDebt.provisionDifference).toBe('2000000');
      expect(detail.vyLyDraft.badDebt.provisionKind).toBe('top_up');
      expect(detail.vyLyDraft.badDebt.buckets).toEqual([
        {
          band: 'months_6_to_12',
          invoiceCount: 1,
          amountDue: '10000000',
          referencePercent: '30',
          requiredProvision: '3000000',
        },
      ]);
      expect(detail.vyLyDraft.cashForecast.openingCash).toBe('500000');
      expect(detail.vyLyDraft.cashForecast.lowDate).toBe('2026-12-10');
      expect(detail.vyLyDraft.cashForecast.lowBalance).toBe('-1500000');
      expect(detail.vyLyDraft.cashForecast.shortfallAmount).toBe('1500000');
      expect(detail.vyLyDraft.cashForecast.shortfallWeeks[0]).toMatchObject({
        week: 2,
        minDate: '2026-12-10',
        minBalance: '-1500000',
        shortfall: '1500000',
      });
    }

    // Stored proposal explicitly forbids posting, sending, and bank transfers.
    const storedPayload = await admin(
      async (c) =>
        (
          await c.query<{ payload: Record<string, unknown> }>(
            `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
            [orgId, res.createdProposalIds[0]!],
          )
        ).rows[0]!.payload,
    );
    expect(storedPayload.ledgerPostAllowed).toBe(false);
    expect(storedPayload.outboundSendAllowed).toBe(false);
    expect(storedPayload.bankTransferAllowed).toBe(false);
    expect(storedPayload.requiresHumanApproval).toBe(true);

    // Member cannot inspect vyLyDraft preview, total, or aggregate counts in title (#14310).
    await assertVyLyDraftRedacted(orgId, member, res.createdProposalIds[0]!, owner);

    // Idempotent replay reuses the existing proposal.
    const replay = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'bad_debt_and_cash_forecast_pack',
        asOfDate: '2026-11-30',
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w45-bdc-active-1',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(replay.status).toBe('reused');
    expect(replay.reusedProposalIds).toEqual(res.createdProposalIds);

    // Engage finance module kill switch and verify orchestrator skips AI while still working deterministically.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'finance', 'wave45-test', $2)`,
        [orgId, owner],
      ),
    );
    const killOut = await orchestrateVyToLyDispatch(
      {
        runtime: {
          query: (name, qInput) => rt.query(name, qInput, { actor: asUser(owner), orgId }),
          execute: (name, cInput, key) =>
            rt.execute(name, cInput, { actor: asUser(owner), orgId, idempotencyKey: key ?? randomUUID() }),
        },
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator: async () => {
          throw new Error('AI generator must not run when kill switch is engaged');
        },
      },
      {
        taskText: 'Tổng hợp dự phòng nợ xấu TK 2293 và cảnh báo thiếu hụt tiền 13 tuần',
        idempotencyKey: 'w45-bdc-killsw-1',
        legalEntityId: entityId,
        todayIso: '2026-11-30',
        defaultMonth: '2026-11',
      },
    );
    expect(killOut.status).toBe('prepared');
    expect(killOut.dispatched).toBe(true);
    expect(killOut.ai).toBe('off');
    if (killOut.dispatched) {
      expect(killOut.killSwitched).toBe(true);
      expect(killOut.result.kind).toBe('bad_debt_and_cash_forecast_pack');
      expect(killOut.result.postedEntriesCreated).toBe(0);
      expect(killOut.result.outboundSendsCreated).toBe(0);
      expect(killOut.result.bankTransfersCreated).toBe(0);
    }

    // Zero writes to journal_entry or cash_voucher.
    expect(await countRows('ludy_finance.journal_entry', orgId)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.cash_voucher', orgId)).toBe(beforeVouchers);
  });

  it('Wave 46-2: dispatches cit_evidence_and_expense_variance_pack with zero-PII aggregates, decimal math, monthly/quarterly periods, auth/cross-org/cross-entity/unended-month/kill-switch safety, and zero side effects (#14245)', async () => {
    const owner = await person('w46-owner');
    const member = await person('w46-member');
    const accountant = await person('w46-acct');
    const otherOwner = await person('w46-other-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `W46Org ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), `W46Other ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgId, member, accountant],
      ),
    );
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );
    const branchEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch W46', 'branch', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
    );
    const otherEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [otherOrgId],
          )
        ).rows[0]!.id,
    );

    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: accountant,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntityId,
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const dbToday = await admin(
      async (c) => (await c.query<{ d: string }>(`SELECT CURRENT_DATE::text AS d`)).rows[0]!.d,
    );
    const shiftMonth = (ym: string, delta: number) => {
      const [y, m] = ym.split('-').map(Number) as [number, number];
      const idx = y * 12 + (m - 1) + delta;
      return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
    };
    const currentMonth = dbToday.slice(0, 7);
    const targetMonth = shiftMonth(currentMonth, -2);
    const prevMonth = shiftMonth(targetMonth, -1);
    // Ensure a quarter that is guaranteed completely ended (previous calendar year Q4).
    const endedQuarter = `${Number(currentMonth.slice(0, 4)) - 1}-Q4`;

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          period: targetMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w46-cit-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);

    // Ordinary member rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          period: targetMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w46-cit-member-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Entity-scoped chief accountant blocked on unassigned entity (LEGAL_ENTITY_NOT_ALLOWED)
    // and blocked on assigned entity (FORBIDDEN, owner/admin only).
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          period: targetMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w46-cit-xent-0001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          period: targetMonth,
          legalEntityId: branchEntityId,
          idempotencyKey: 'w46-cit-acct-0001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org legalEntityId fails closed.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          period: targetMonth,
          legalEntityId: otherEntityId,
          idempotencyKey: 'w46-cit-xorg-0001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Unended current month fails fast with MONTH_NOT_ENDED (422).
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          period: currentMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w46-cit-unended-1',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MONTH_NOT_ENDED', status: 422 });

    // Empty org returns 'empty' with zero proposals.
    const emptyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        period: targetMonth,
        legalEntityId: entityId,
        idempotencyKey: 'cit-empty-0001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyRes.status).toBe('empty');
    expect(emptyRes.createdProposalIds).toEqual([]);
    expect(emptyRes.totalAmount).toBe('0');

    // Seed confidential purchase invoice (25,000,000 VND cash, triggers non_cash_over_threshold)
    // booked to 1561 so 6422 variance is isolated cleanly (prevMonth 10,000,000 -> targetMonth 30,000,000 = +20,000,000).
    const secretVendorName = 'Confidential Supplier Tran Thi X';
    const secretTaxCode = '0319876543';
    const secretMemo = 'Secret Executive Retainer Memo Z';
    const secretInvoiceNo = 'SECRET-INV-9988';
    const vendorId = randomUUID();
    const docId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email)
         VALUES ($1, $2, 'organization', $3, $4, $5)`,
        [orgId, vendorId, secretVendorName, secretTaxCode, `w46-${vendorId.slice(0, 8)}@example.test`],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, payment_method)
         VALUES ($1, $2, $3, $4, 'C26TZZ', $5, $6::date, 'VND', 25000000::numeric, 0, 25000000::numeric, 'purchase', 'cash')`,
        [orgId, docId, entityId, vendorId, secretInvoiceNo, `${targetMonth}-12`],
      );
      const docEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, $5, 'finance.purchase_document', $6)`,
        [orgId, docEntryId, entityId, `${targetMonth}-12`, secretMemo, docId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '156', 25000000::numeric, 0, $3, $4),
                ($1, $2, 2, '331', 0, 25000000::numeric, $3, $4)`,
        [orgId, docEntryId, vendorId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, docEntryId);

      const prevEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, $5, 'finance.journal_voucher', $6)`,
        [orgId, prevEntryId, entityId, `${prevMonth}-15`, secretMemo, randomUUID()],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 10000000::numeric, 0, $3, $4),
                ($1, $2, 2, '1121', 0, 10000000::numeric, NULL, $4)`,
        [orgId, prevEntryId, vendorId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, prevEntryId);

      const curEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, $5, 'finance.journal_voucher', $6)`,
        [orgId, curEntryId, entityId, `${targetMonth}-18`, secretMemo, randomUUID()],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 30000000::numeric, 0, $3, $4),
                ($1, $2, 2, '1121', 0, 30000000::numeric, NULL, $4)`,
        [orgId, curEntryId, vendorId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, curEntryId);
      await c.query('COMMIT');
    });

    const countRows = async (table: string, targetOrgId: string) =>
      admin(
        async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`,
                [targetOrgId],
              )
            ).rows[0]!.n,
          ),
      );
    const beforeJournal = await countRows('ludy_finance.journal_entry', orgId);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgId);

    const res = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        period: targetMonth,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w46-cit-active-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(res.status).toBe('prepared');
    expect(res.createdProposalIds).toHaveLength(1);
    expect(res.postedEntriesCreated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.bankTransfersCreated).toBe(0);

    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: res.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(detail.vyLyDraft?.draftType).toBe('cit_evidence_and_expense_variance_pack');
    const serialized = JSON.stringify(detail.vyLyDraft);
    expect(serialized).not.toContain(secretVendorName);
    expect(serialized).not.toContain(secretTaxCode);
    expect(serialized).not.toContain(secretMemo);
    expect(serialized).not.toContain(secretInvoiceNo);

    if (detail.vyLyDraft?.draftType === 'cit_evidence_and_expense_variance_pack') {
      const citRate = detail.vyLyDraft.citEvidence.citRate;
      const toMicros = (s: string) => {
        const [i, f = ''] = s.split('.');
        return BigInt(i! + f.padEnd(6, '0').slice(0, 6));
      };
      const expectedExposure = ((25_000_000n * toMicros(citRate)) + 500_000n) / 1_000_000n;
      expect(detail.vyLyDraft.citEvidence.scannedDocumentCount).toBe(1);
      expect(detail.vyLyDraft.citEvidence.flaggedInvoiceCount).toBe(1);
      expect(detail.vyLyDraft.citEvidence.totalCitExposure).toBe(expectedExposure.toString());
      expect(detail.vyLyDraft.citEvidence.categories).toEqual([
        { category: 'non_cash_over_threshold', invoiceCount: 1 },
      ]);
      expect(detail.vyLyDraft.expenseVariance.month).toBe(targetMonth);
      expect(detail.vyLyDraft.expenseVariance.lines).toHaveLength(1);
      expect(detail.vyLyDraft.expenseVariance.lines[0]).toMatchObject({
        accountCode: '6422',
        amount: '30000000',
        basisAmount: '10000000',
        changeAmount: '20000000',
        percent: '200.0',
        direction: 'up',
        against: 'previous',
        isNew: false,
      });
      expect(detail.vyLyDraft.totalAmount).toBe((expectedExposure + 20_000_000n).toString());
      expect(res.totalAmount).toBe((expectedExposure + 20_000_000n).toString());
    }

    // Member cannot read vyLyDraft preview, total, or aggregate counts in title (#14310).
    await assertVyLyDraftRedacted(orgId, member, res.createdProposalIds[0]!, owner);

    // Stored proposal enforces false side-effect flags.
    const storedPayload = await admin(
      async (c) =>
        (
          await c.query<{ payload: Record<string, unknown> }>(
            `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
            [orgId, res.createdProposalIds[0]!],
          )
        ).rows[0]!.payload,
    );
    expect(storedPayload.ledgerPostAllowed).toBe(false);
    expect(storedPayload.outboundSendAllowed).toBe(false);
    expect(storedPayload.bankTransferAllowed).toBe(false);
    expect(storedPayload.requiresHumanApproval).toBe(true);

    // Idempotent replay reuses the existing proposal.
    const replay = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        period: targetMonth,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w46-cit-active-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(replay.status).toBe('reused');
    expect(replay.reusedProposalIds).toEqual(res.createdProposalIds);

    // Quarterly period deduplicates cross-period invoices dated in month 1 and posted in month 2.
    const { orgId: qOrgId } = await createOrg(rt, asUser(owner), `W46QOrg ${randomUUID().slice(0, 6)}`);
    await setLyEntitlement(qOrgId, 'active', true);
    const qEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [qOrgId],
          )
        ).rows[0]!.id,
    );
    const qYear = Number(currentMonth.slice(0, 4)) - 1;
    await admin(async (c) => {
      await c.query('BEGIN');
      const qVendorId = randomUUID();
      const qDocId = randomUUID();
      const qEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'organization', 'Cross Period Supplier Q', $3)`,
        [qOrgId, qVendorId, `q-${qVendorId.slice(0, 8)}@example.test`],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, payment_method)
         VALUES ($1, $2, $3, $4, 'C26TQP', 'QP-CROSS-1', $5::date, 'VND', 25000000::numeric, 0, 25000000::numeric, 'purchase', 'cash')`,
        [qOrgId, qDocId, qEntityId, qVendorId, `${qYear}-10-15`],
      );
      // Posted in month 2 of the same quarter (2026-11) while invoice_date is month 1 (2026-10).
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'Cross period entry Q', 'finance.purchase_document', $5)`,
        [qOrgId, qEntryId, qEntityId, `${qYear}-11-10`, qDocId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '156', 25000000::numeric, 0, $3, $4),
                ($1, $2, 2, '331', 0, 25000000::numeric, $3, $4)`,
        [qOrgId, qEntryId, qVendorId, qEntityId],
      );
      await syncPeriodBalanceDelta(c, qOrgId, qEntryId);
      await c.query('COMMIT');
    });
    const qRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        period: endedQuarter,
        legalEntityId: qEntityId,
        lang: 'en',
        idempotencyKey: 'cit-quarter-01',
      },
      { actor: asUser(owner), orgId: qOrgId, idempotencyKey: randomUUID() },
    );
    expect(qRes.status).toBe('prepared');
    const qDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: qRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId: qOrgId },
    );
    expect(qDetail.vyLyDraft?.draftType).toBe('cit_evidence_and_expense_variance_pack');
    if (qDetail.vyLyDraft?.draftType === 'cit_evidence_and_expense_variance_pack') {
      const toMicros = (s: string) => {
        const [i, f = ''] = s.split('.');
        return BigInt(i! + f.padEnd(6, '0').slice(0, 6));
      };
      const expectedQExposure = ((25_000_000n * toMicros(qDetail.vyLyDraft.citEvidence.citRate)) + 500_000n) / 1_000_000n;
      expect(qDetail.vyLyDraft.citEvidence.monthsCovered).toEqual([
        `${qYear}-10`,
        `${qYear}-11`,
        `${qYear}-12`,
      ]);
      expect(qDetail.vyLyDraft.citEvidence.scannedDocumentCount).toBe(1);
      expect(qDetail.vyLyDraft.citEvidence.flaggedInvoiceCount).toBe(1);
      expect(qDetail.vyLyDraft.citEvidence.categories).toEqual([
        { category: 'non_cash_over_threshold', invoiceCount: 1 },
      ]);
      expect(qDetail.vyLyDraft.citEvidence.totalCitExposure).toBe(expectedQExposure.toString());
      expect(qDetail.vyLyDraft.expenseVariance.month).toBe(`${qYear}-12`);
    }

    // Below-threshold invoice dated in month 1 and posted in month 2 of the same quarter
    // must NOT be spuriously flagged as cross_period_accrual.
    const { orgId: qSmallOrgId } = await createOrg(rt, asUser(owner), `W46QSmall ${randomUUID().slice(0, 6)}`);
    await setLyEntitlement(qSmallOrgId, 'active', true);
    const qSmallEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [qSmallOrgId],
          )
        ).rows[0]!.id,
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      const vId = randomUUID();
      const dId = randomUUID();
      const eId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'organization', 'Small Cross Period Q', $3)`,
        [qSmallOrgId, vId, `qs-${vId.slice(0, 8)}@example.test`],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, payment_method)
         VALUES ($1, $2, $3, $4, 'C26TQS', 'QS-SMALL-1', $5::date, 'VND', 2000000::numeric, 0, 2000000::numeric, 'purchase', 'bank_transfer')`,
        [qSmallOrgId, dId, qSmallEntityId, vId, `${qYear}-10-30`],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'Small cross period Q', 'finance.purchase_document', $5)`,
        [qSmallOrgId, eId, qSmallEntityId, `${qYear}-11-02`, dId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '156', 2000000::numeric, 0, $3, $4),
                ($1, $2, 2, '331', 0, 2000000::numeric, $3, $4)`,
        [qSmallOrgId, eId, vId, qSmallEntityId],
      );
      await syncPeriodBalanceDelta(c, qSmallOrgId, eId);
      await c.query('COMMIT');
    });
    const qSmallRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        period: endedQuarter,
        legalEntityId: qSmallEntityId,
        lang: 'en',
        idempotencyKey: 'cit-qsmall-001',
      },
      { actor: asUser(owner), orgId: qSmallOrgId, idempotencyKey: randomUUID() },
    );
    expect(qSmallRes.status).toBe('prepared');
    const qSmallDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: qSmallRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId: qSmallOrgId },
    );
    if (qSmallDetail.vyLyDraft?.draftType === 'cit_evidence_and_expense_variance_pack') {
      expect(qSmallDetail.vyLyDraft.citEvidence.scannedDocumentCount).toBe(1);
      expect(qSmallDetail.vyLyDraft.citEvidence.flaggedInvoiceCount).toBe(0);
      expect(qSmallDetail.vyLyDraft.citEvidence.totalCitExposure).toBe('0');
      expect(qSmallDetail.vyLyDraft.citEvidence.categories).toEqual([]);
    }

    // Kill switch skips AI while routing deterministically.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'finance', 'wave46-test', $2)`,
        [orgId, owner],
      ),
    );
    const killOut = await orchestrateVyToLyDispatch(
      {
        runtime: {
          query: (name, qInput) => rt.query(name, qInput, { actor: asUser(owner), orgId }),
          execute: (name, cInput, key) =>
            rt.execute(name, cInput, { actor: asUser(owner), orgId, idempotencyKey: key ?? randomUUID() }),
        },
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator: async () => {
          throw new Error('AI generator must not run when kill switch is engaged');
        },
      },
      {
        taskText: `Kiểm tra chứng từ TNDN và biến động chi phí ${targetMonth}`,
        idempotencyKey: 'w46-cit-killsw-01',
        legalEntityId: entityId,
        todayIso: dbToday,
        defaultMonth: currentMonth,
      },
    );
    expect(killOut.status).toBe('prepared');
    expect(killOut.dispatched).toBe(true);
    expect(killOut.ai).toBe('off');
    if (killOut.dispatched) {
      expect(killOut.killSwitched).toBe(true);
      expect(killOut.result.kind).toBe('cit_evidence_and_expense_variance_pack');
      expect(killOut.result.postedEntriesCreated).toBe(0);
      expect(killOut.result.outboundSendsCreated).toBe(0);
      expect(killOut.result.bankTransfersCreated).toBe(0);
    }

    // Zero writes to journal_entry or cash_voucher.
    expect(await countRows('ludy_finance.journal_entry', orgId)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.cash_voucher', orgId)).toBe(beforeVouchers);
  });

  it('Wave 47-3: dispatches working_capital_and_inventory_health_pack with DSO/DPO, top-3 concentration, watchlist, slow-moving/provision [DPHTK:], zero PII, auth/cross-org/cross-entity/kill-switch safety, and zero side effects (#14273)', async () => {
    const owner = await person('w47-owner');
    const member = await person('w47-member');
    const accountant = await person('w47-acct');
    const otherOwner = await person('w47-other-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `W47Org ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), `W47Other ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgId, member, accountant],
      ),
    );
    const entityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [orgId],
          )
        ).rows[0]!.id,
    );
    const branchEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch W47', 'branch', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
    );
    const otherEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [otherOrgId],
          )
        ).rows[0]!.id,
    );

    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: accountant,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntityId,
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const dbToday = await admin(
      async (c) => (await c.query<{ d: string }>(`SELECT CURRENT_DATE::text AS d`)).rows[0]!.d,
    );
    const shiftDays = (iso: string, days: number) => {
      const dt = new Date(`${iso}T00:00:00Z`);
      dt.setUTCDate(dt.getUTCDate() + days);
      return dt.toISOString().slice(0, 10);
    };
    const currentMonth = dbToday.slice(0, 7);
    const prevMonthDate = shiftDays(`${currentMonth}-01`, -15);
    const prevMonth = prevMonthDate.slice(0, 7);
    const oldReceiptDate = shiftDays(dbToday, -200);
    const overdueSaleDate = shiftDays(dbToday, -90);
    const overdueDueDate = shiftDays(dbToday, -60);

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'working_capital_and_inventory_health_pack',
          period: prevMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w47-wc-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);

    // Ordinary member rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'working_capital_and_inventory_health_pack',
          period: prevMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w47-wc-member-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-entity accountant blocked (LEGAL_ENTITY_NOT_ALLOWED on unassigned, FORBIDDEN on assigned).
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'working_capital_and_inventory_health_pack',
          period: prevMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w47-wc-xent-0001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'working_capital_and_inventory_health_pack',
          period: prevMonth,
          legalEntityId: branchEntityId,
          idempotencyKey: 'w47-wc-acct-0001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org entity blocked.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'working_capital_and_inventory_health_pack',
          period: prevMonth,
          legalEntityId: otherEntityId,
          idempotencyKey: 'w47-wc-xorg-0001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Future period not yet started is rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'working_capital_and_inventory_health_pack',
          period: '2099-Q4',
          legalEntityId: entityId,
          idempotencyKey: 'w47-wc-future-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PERIOD', status: 422 });

    // Empty org returns status 'empty' with zero proposals.
    const emptyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'working_capital_and_inventory_health_pack',
        period: currentMonth,
        legalEntityId: entityId,
        idempotencyKey: 'w47-wc-empty-0001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyRes.status).toBe('empty');
    expect(emptyRes.createdProposalIds).toEqual([]);
    expect(emptyRes.totalAmount).toBe('0');

    // Seed confidential customer, supplier, overdue AR, open AP, dead stock SKU (200d old), and TK 2294 provision.
    const secretCustomerName = 'VIP Secret Customer Co W47';
    const secretCustomerTax = '0311122234';
    const secretSupplierName = 'Secret Vendor Holdings W47';
    const secretSkuCode = 'SKU-SECRET-99';
    const secretSkuName = 'Confidential Flagship Hardware';
    const customerId = randomUUID();
    const supplierId = randomUUID();
    const itemId = randomUUID();
    const saleDocId = randomUUID();
    const purchaseDocId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email)
         VALUES ($1, $2, 'organization', $3, $4, $5),
                ($1, $6, 'organization', $7, '0314455667', $8)`,
        [
          orgId,
          customerId,
          secretCustomerName,
          secretCustomerTax,
          `w47-c-${customerId.slice(0, 6)}@example.test`,
          supplierId,
          secretSupplierName,
          `w47-s-${supplierId.slice(0, 6)}@example.test`,
        ],
      );
      // Overdue AR sale invoice (100,000,000 VND)
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, due_date, currency, subtotal, vat_amount, total, direction)
         VALUES ($1, $2, $3, $4, 'C26TAA', 'INV-W47-SALE', $5::date, $6::date, 'VND', 100000000::numeric, 0, 100000000::numeric, 'sale')`,
        [orgId, saleDocId, entityId, customerId, overdueSaleDate, overdueDueDate],
      );
      const saleEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'Secret AR sale W47', 'finance.purchase_document', $5)`,
        [orgId, saleEntryId, entityId, overdueSaleDate, saleDocId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', 100000000::numeric, 0, $3, $4),
                ($1, $2, 2, '511', 0, 100000000::numeric, NULL, $4)`,
        [orgId, saleEntryId, customerId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, saleEntryId);

      // Open AP purchase invoice (50,000,000 VND)
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction)
         VALUES ($1, $2, $3, $4, 'BILL-W47-AP', $5::date, 'VND', 50000000::numeric, 0, 50000000::numeric, 'purchase')`,
        [orgId, purchaseDocId, entityId, supplierId, prevMonthDate],
      );
      const apEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'Secret AP bill W47', 'finance.purchase_document', $5)`,
        [orgId, apEntryId, entityId, prevMonthDate, purchaseDocId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '156', 50000000::numeric, 0, NULL, $4),
                ($1, $2, 2, '331', 0, 50000000::numeric, $3, $4)`,
        [orgId, apEntryId, supplierId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, apEntryId);

      // Existing TK 2294 inventory provision (5,000,000 VND)
      const provEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'Prior provision W47', 'finance.journal_voucher', $5)`,
        [orgId, provEntryId, entityId, prevMonthDate, randomUUID()],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '632', 5000000::numeric, 0, NULL, $3),
                ($1, $2, 2, '2294', 0, 5000000::numeric, NULL, $3)`,
        [orgId, provEntryId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, provEntryId);

      // Dead stock SKU (received 200 days ago, never sold, value 20,000,000 VND)
      await c.query(
        `INSERT INTO ludy_finance.stock_item (org_id, id, legal_entity_id, code, name, unit, stock_account)
         VALUES ($1, $2, $3, $4, $5, 'pcs', '156')`,
        [orgId, itemId, entityId, secretSkuCode, secretSkuName],
      );
      await c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, is_opening, amount)
         VALUES ($1, $2, $3, $4::date, 10, 'manual', true, 20000000::numeric)`,
        [orgId, entityId, itemId, oldReceiptDate],
      );
      await c.query('COMMIT');
    });

    const countRows = async (table: string, targetOrgId: string) =>
      admin(
        async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`,
                [targetOrgId],
              )
            ).rows[0]!.n,
          ),
      );
    const beforeJournal = await countRows('ludy_finance.journal_entry', orgId);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgId);

    const res = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'working_capital_and_inventory_health_pack',
        asOfDate: dbToday,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w47-wc-active-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(res.status).toBe('prepared');
    expect(res.createdProposalIds).toHaveLength(1);
    expect(res.postedEntriesCreated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.bankTransfersCreated).toBe(0);

    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: res.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(detail.vyLyDraft?.draftType).toBe('working_capital_and_inventory_health_pack');
    expect(() => zInboxVyLyDraftPreview.parse(detail.vyLyDraft)).not.toThrow();
    const serialized = JSON.stringify(detail.vyLyDraft);
    expect(serialized).not.toContain(secretCustomerName);
    expect(serialized).not.toContain(secretCustomerTax);
    expect(serialized).not.toContain(secretSupplierName);
    expect(serialized).not.toContain(secretSkuCode);
    expect(serialized).not.toContain(secretSkuName);
    expect(serialized).not.toContain(customerId);
    expect(serialized).not.toContain(supplierId);
    expect(serialized).not.toContain(itemId);

    if (detail.vyLyDraft?.draftType === 'working_capital_and_inventory_health_pack') {
      expect(detail.vyLyDraft.workingCapital.closingAr).toBe('100000000');
      expect(detail.vyLyDraft.workingCapital.closingAp).toBe('50000000');
      expect(detail.vyLyDraft.workingCapital.arOverdueTotal).toBe('100000000');
      expect(detail.vyLyDraft.workingCapital.concentration.customerArTop3SharePct).toBe('100.00');
      expect(detail.vyLyDraft.workingCapital.concentration.supplierApTop3SharePct).toBe('100.00');
      expect(detail.vyLyDraft.workingCapital.watchlist.totalCount).toBe(1);
      expect(detail.vyLyDraft.inventoryHealth.dead180PlusCount).toBe(1);
      expect(detail.vyLyDraft.inventoryHealth.dead180PlusValue).toBe('20000000');
      expect(detail.vyLyDraft.inventoryHealth.slowDeadTotalValue).toBe('20000000');
      expect(detail.vyLyDraft.inventoryHealth.provision.proposalTag).toBe(`[DPHTK:${dbToday}]`);
      expect(detail.vyLyDraft.inventoryHealth.provision.existingBalance).toBe('5000000');
      expect(detail.vyLyDraft.inventoryHealth.provision.provisionAccount).toBe('2294');
      expect(detail.vyLyDraft.totalAmount).toBe('120000000');
      expect(res.totalAmount).toBe('120000000');
    }

    // Member cannot read vyLyDraft preview, total, or aggregate counts in title (#14310).
    await assertVyLyDraftRedacted(orgId, member, res.createdProposalIds[0]!, owner);

    // Idempotent replay reuses the existing proposal.
    const replay = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'working_capital_and_inventory_health_pack',
        asOfDate: dbToday,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w47-wc-active-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(replay.status).toBe('reused');
    expect(replay.reusedProposalIds).toEqual(res.createdProposalIds);

    // Kill switch skips AI while routing deterministically.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'finance', 'wave47-test', $2)`,
        [orgId, owner],
      ),
    );
    const killOut = await orchestrateVyToLyDispatch(
      {
        runtime: {
          query: (name, qInput) => rt.query(name, qInput, { actor: asUser(owner), orgId }),
          execute: (name, cInput, key) =>
            rt.execute(name, cInput, { actor: asUser(owner), orgId, idempotencyKey: key ?? randomUUID() }),
        },
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator: async () => {
          throw new Error('AI generator must not run when kill switch is engaged');
        },
      },
      {
        taskText: 'Báo cáo vốn lưu động DSO DPO và hàng tồn chậm luân chuyển',
        idempotencyKey: 'w47-wc-killsw-01',
        legalEntityId: entityId,
        todayIso: dbToday,
        defaultMonth: currentMonth,
      },
    );
    expect(killOut.status).toBe('prepared');
    expect(killOut.dispatched).toBe(true);
    expect(killOut.ai).toBe('off');
    if (killOut.dispatched) {
      expect(killOut.killSwitched).toBe(true);
      expect(killOut.result.kind).toBe('working_capital_and_inventory_health_pack');
      expect(killOut.result.postedEntriesCreated).toBe(0);
      expect(killOut.result.outboundSendsCreated).toBe(0);
      expect(killOut.result.bankTransfersCreated).toBe(0);
    }

    // Zero writes to journal_entry or cash_voucher.
    expect(await countRows('ludy_finance.journal_entry', orgId)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.cash_voucher', orgId)).toBe(beforeVouchers);
  });

  it('Wave 48-3: dispatches tax_filing_and_purchase_reconcile_pack with deduped missing portal invoices, CIT vs TK 3334, FCT exposure, 7 return_kind receipts, household/Global skips, zero PII, RBAC/cross-org/entity/kill-switch safety, and zero side effects (#14299)', async () => {
    const owner = await person('w48-owner');
    const member = await person('w48-member');
    const accountant = await person('w48-acct');
    const otherOwner = await person('w48-other-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `W48Org ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), `W48Other ${randomUUID().slice(0, 6)}`);
    const { orgId: globalOrgId } = await createOrg(rt, asUser(owner), `W48Global ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD', country_code = 'US' WHERE org_id = $1`,
        [globalOrgId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgId, member, accountant],
      ),
    );
    const getDefaultEntity = async (targetOrgId: string) =>
      admin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
              [targetOrgId],
            )
          ).rows[0]!.id,
      );
    const entityId = await getDefaultEntity(orgId);
    const otherEntityId = await getDefaultEntity(otherOrgId);
    const globalEntityId = await getDefaultEntity(globalOrgId);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'us_gaap', '2026.1', '2026-01-01')`,
        [globalOrgId, globalEntityId],
      ),
    );
    const householdEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Household W48', 'household', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
    );
    const branchEntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch W48', 'branch', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
    );

    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: accountant,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntityId,
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const dbToday = await admin(
      async (c) => (await c.query<{ d: string }>(`SELECT CURRENT_DATE::text AS d`)).rows[0]!.d,
    );
    const currentMonth = dbToday.slice(0, 7);
    const curYear = Number(currentMonth.slice(0, 4));
    const curMonthNum = Number(currentMonth.slice(5, 7));
    const curQuarter = Math.ceil(curMonthNum / 3);
    const prevQuarter = curQuarter === 1 ? `${curYear - 1}-Q4` : `${curYear}-Q${curQuarter - 1}`;
    const pqYear = Number(prevQuarter.slice(0, 4));
    const pqNum = Number(prevQuarter.slice(6));
    const pqFirstMonth = `${pqYear}-${String((pqNum - 1) * 3 + 1).padStart(2, '0')}`;
    const pqSecondMonth = `${pqYear}-${String((pqNum - 1) * 3 + 2).padStart(2, '0')}`;
    const pqThirdMonth = `${pqYear}-${String((pqNum - 1) * 3 + 3).padStart(2, '0')}`;
    const pqFirstDate = `${pqFirstMonth}-15`;

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'tax_filing_and_purchase_reconcile_pack',
          period: prevQuarter,
          legalEntityId: entityId,
          idempotencyKey: 'w48-tf-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);
    await setLyEntitlement(globalOrgId, 'active', true);

    // Ordinary member rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'tax_filing_and_purchase_reconcile_pack',
          period: prevQuarter,
          legalEntityId: entityId,
          idempotencyKey: 'w48-tf-member-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-entity accountant blocked.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'tax_filing_and_purchase_reconcile_pack',
          period: prevQuarter,
          legalEntityId: entityId,
          idempotencyKey: 'w48-tf-xent-0001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'tax_filing_and_purchase_reconcile_pack',
          period: prevQuarter,
          legalEntityId: branchEntityId,
          idempotencyKey: 'w48-tf-acct-0001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org entity blocked.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'tax_filing_and_purchase_reconcile_pack',
          period: prevQuarter,
          legalEntityId: otherEntityId,
          idempotencyKey: 'w48-tf-xorg-0001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Future unstarted period rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'tax_filing_and_purchase_reconcile_pack',
          period: '2099-Q4',
          legalEntityId: entityId,
          idempotencyKey: 'w48-tf-future-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PERIOD', status: 422 });

    // Global non-VND org cleanly skips VN tax scans (returns empty with zero proposals).
    const globalRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: prevQuarter,
        legalEntityId: globalEntityId,
        idempotencyKey: 'tax-filing-g-00001',
      },
      { actor: asUser(owner), orgId: globalOrgId, idempotencyKey: randomUUID() },
    );
    expect(globalRes.status).toBe('empty');
    expect(globalRes.createdProposalIds).toEqual([]);
    expect(globalRes.currency).toBe('USD');

    // Empty VN org returns status 'empty'.
    const emptyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: prevQuarter,
        legalEntityId: entityId,
        idempotencyKey: 'w48-tf-empty-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyRes.status).toBe('empty');
    expect(emptyRes.createdProposalIds).toEqual([]);

    // Seed confidential portal seller, duplicate missing invoice across quarterly + monthly lists,
    // revenue/3334 accrual, foreign purchase candidate (FCT), and filing receipts.
    const secretSellerName = 'Secret Missing Supplier W48';
    const secretSellerTax = '0101234564';
    const secretInvoiceNo = '888999';
    const secretForeignName = 'Secret Overseas SaaS Vendor W48';
    const secretReceiptNo = 'SECRET-ETAX-RCPT-48';
    const foreignPartyId = randomUUID();
    const foreignDocId = randomUUID();

    const seedPortalMissing = async (targetEntityId: string, periodKey: string) => {
      const fileId = randomUUID();
      const listId = randomUUID();
      const sha256 = createHash('sha256').update(`${listId}:portal.xlsx`).digest('hex');
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
           VALUES ($1, $2, $3, $4, 'portal.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 1024, 'upload', $5)`,
          [orgId, fileId, sha256, `org/${orgId}/${sha256}`, owner],
        );
        await c.query(
          `INSERT INTO ludy_finance.portal_invoice_list (org_id, id, legal_entity_id, period, direction, file_id, filename, status, created_by)
           VALUES ($1, $2, $3, $4, 'purchase', $5, 'portal.xlsx', 'pending', $6)`,
          [orgId, listId, targetEntityId, periodKey, fileId, owner],
        );
        // Insert rows while list status is still 'pending' (portal_invoice_row_before_insert trigger rejects rows after 'done').
        await c.query(
          `INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, seller_tax_code, seller_name, buyer_tax_code, template, series, number, issue_date, currency, subtotal, vat_amount, total, status)
           VALUES ($1, $2, 1, $3, $4, '0311122234', '1', 'C26TAA', $5, $6::date, 'VND', 1000000, 100000, 1100000, 'original')`,
          [orgId, listId, secretSellerTax, secretSellerName, secretInvoiceNo, pqFirstDate],
        );
        await c.query(
          `UPDATE ludy_finance.portal_invoice_list
              SET status = 'done', row_count = 1, buyer_tax_code = '0311122234', recorded_at = pg_catalog.now()
            WHERE org_id = $1 AND id = $2`,
          [orgId, listId],
        );
        await c.query('COMMIT');
      });
    };

    const seedReceipt = async (targetEntityId: string, returnKind: string, periodKey: string, submittedOn: string) => {
      const fileId = randomUUID();
      const receiptId = randomUUID();
      const sha256 = createHash('sha256').update(`${receiptId}:rcpt.pdf`).digest('hex');
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
           VALUES ($1, $2, $3, $4, 'secret-receipt.pdf', 'application/pdf', 256, 'upload', $5)`,
          [orgId, fileId, sha256, `org/${orgId}/${sha256}`, owner],
        );
        await c.query(
          `INSERT INTO ludy_finance.tax_filing_receipt (
             org_id, id, legal_entity_id, return_kind, period, file_id, file_sha256,
             file_name, content_type, receipt_number, submitted_on, recorded_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'secret-receipt.pdf', 'application/pdf', $8, $9::date, $10)`,
          [orgId, receiptId, targetEntityId, returnKind, periodKey, fileId, sha256, secretReceiptNo, submittedOn, owner],
        );
        await c.query('COMMIT');
      });
    };

    // Seed identical missing invoice under both quarterly and monthly lists to verify deduplication.
    await seedPortalMissing(entityId, prevQuarter);
    await seedPortalMissing(entityId, pqFirstMonth);
    await seedReceipt(entityId, 'vat_01_gtgt', prevQuarter, dbToday);
    await seedReceipt(entityId, 'pit_05_qtt', String(pqYear), dbToday);
    await seedReceipt(entityId, 'cit_03_tndn', String(pqYear), dbToday);
    // All 3 monthly receipts for pit_05_kk satisfy the quarterly pack via cross-frequency aggregation.
    await seedReceipt(entityId, 'pit_05_kk', pqFirstMonth, dbToday);
    await seedReceipt(entityId, 'pit_05_kk', pqSecondMonth, dbToday);
    await seedReceipt(entityId, 'pit_05_kk', pqThirdMonth, dbToday);
    // Partial monthly receipt for vat_01_cnkd (1 of 3 months) stays not_filed on the quarterly pack.
    await seedReceipt(entityId, 'vat_01_cnkd', pqFirstMonth, dbToday);

    // Seed revenue (100,000,000 VND), TK 3334 accrual (5,000,000 VND), a monthly FCT assessment inside the quarter, and an unassessed USD foreign purchase (10,000,000 VND).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'organization', $3, $4)`,
        [orgId, foreignPartyId, secretForeignName, `fct-${foreignPartyId.slice(0, 6)}@example.test`],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, currency, foreign_subtotal, foreign_vat_amount, foreign_total, exchange_rate, exchange_rate_source, subtotal, vat_amount, total, direction)
         VALUES ($1, $2, $3, $4, 'INV', 'FCT-SECRET-01', $5::date, 'USD', 400::numeric, 0, 400::numeric, 25000::numeric, 'entered', 10000000::numeric, 0, 10000000::numeric, 'purchase')`,
        [orgId, foreignDocId, entityId, foreignPartyId, pqFirstDate],
      );
      const foreignEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'Foreign purchase W48', 'finance.purchase_document', $5)`,
        [orgId, foreignEntryId, entityId, pqFirstDate, foreignDocId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '156', 10000000::numeric, 0, NULL, $4),
                ($1, $2, 2, '331', 0, 10000000::numeric, $3, $4)`,
        [orgId, foreignEntryId, foreignPartyId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, foreignEntryId);
      await c.query(
        `INSERT INTO ludy_finance.fct_assessment (
           org_id, legal_entity_id, period, party_id, contract_mode, service_category,
           currency, foreign_amount, exchange_rate, base_vnd, cit_rate, vat_rate,
           cit_taxable_vnd, cit_amount_vnd, vat_taxable_vnd, vat_amount_vnd,
           deductible_vat, status, created_by
         ) VALUES (
           $1, $2, $3, $4, 'gross', 'services_saas',
           'USD', 100::numeric, 25000::numeric, 2500000::numeric, 0.05, 0.05,
           2500000::numeric, 125000::numeric, 2500000::numeric, 125000::numeric,
           true, 'draft', $5
         )`,
        [orgId, entityId, pqSecondMonth, foreignPartyId, owner],
      );
      const revEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'CIT revenue W48', 'finance.journal_voucher', $5)`,
        [orgId, revEntryId, entityId, pqFirstDate, randomUUID()],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '112', 100000000::numeric, 0, $3),
                ($1, $2, 2, '511', 0, 100000000::numeric, $3)`,
        [orgId, revEntryId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, revEntryId);

      const citEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'CIT accrual W48', 'finance.journal_voucher', $5)`,
        [orgId, citEntryId, entityId, pqFirstDate, randomUUID()],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '821', 5000000::numeric, 0, $3),
                ($1, $2, 2, '3334', 0, 5000000::numeric, $3)`,
        [orgId, citEntryId, entityId],
      );
      await syncPeriodBalanceDelta(c, orgId, citEntryId);
      await c.query('COMMIT');
    });

    // Seed household entity portal list to verify graceful CIT skip.
    await seedPortalMissing(householdEntityId, prevQuarter);

    const countRows = async (table: string, targetOrgId: string) =>
      admin(
        async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`,
                [targetOrgId],
              )
            ).rows[0]!.n,
          ),
      );
    const beforeJournal = await countRows('ludy_finance.journal_entry', orgId);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgId);
    const beforeReceipts = await countRows('ludy_finance.tax_filing_receipt', orgId);
    const beforeMail = await countRows('ludy_kernel.mail_message', orgId);

    // Company entity dispatch.
    const res = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: prevQuarter,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w48-tf-active-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(res.status).toBe('prepared');
    expect(res.createdProposalIds).toHaveLength(1);
    expect(res.postedEntriesCreated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.bankTransfersCreated).toBe(0);

    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: res.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(detail.vyLyDraft?.draftType).toBe('tax_filing_and_purchase_reconcile_pack');
    expect(() => zInboxVyLyDraftPreview.parse(detail.vyLyDraft)).not.toThrow();

    const serialized = JSON.stringify(detail.vyLyDraft);
    expect(serialized).not.toContain(secretSellerName);
    expect(serialized).not.toContain(secretSellerTax);
    expect(serialized).not.toContain(secretInvoiceNo);
    expect(serialized).not.toContain(secretForeignName);
    expect(serialized).not.toContain(secretReceiptNo);
    expect(serialized).not.toContain('secret-receipt.pdf');
    expect(serialized).not.toContain(foreignPartyId);
    expect(serialized).not.toContain(foreignDocId);

    if (detail.vyLyDraft?.draftType === 'tax_filing_and_purchase_reconcile_pack') {
      // Missing invoice present in both Q and month list must be deduplicated to 1.
      expect(detail.vyLyDraft.missingInvoices.listDoneCount).toBe(2);
      expect(detail.vyLyDraft.missingInvoices.missingCount).toBe(1);
      expect(detail.vyLyDraft.missingInvoices.missingTotal).toBe('1100000');
      expect(detail.vyLyDraft.citEstimate.skippedReason).toBeNull();
      expect(detail.vyLyDraft.citEstimate.booked3334YearCredit).toBe('5000000');
      expect(detail.vyLyDraft.fct.draftCount).toBe(1);
      expect(detail.vyLyDraft.fct.assessedTaxTotal).toBe('250000');
      expect(detail.vyLyDraft.fct.unassessedCandidateCount).toBe(1);
      expect(detail.vyLyDraft.fct.unassessedCandidateTotal).toBe('10000000');
      expect(detail.vyLyDraft.receipts.totalKindCount).toBe(7);
      expect(detail.vyLyDraft.receipts.storedKindCount).toBe(4);
      expect(detail.vyLyDraft.receipts.statuses).toHaveLength(7);
      const statusMap = new Map(detail.vyLyDraft.receipts.statuses.map((s) => [s.returnKind, s.status]));
      expect(statusMap.get('vat_01_gtgt')).toBe('receipt_stored');
      expect(statusMap.get('pit_05_kk')).toBe('receipt_stored');
      expect(statusMap.get('vat_01_cnkd')).toBe('not_filed');
      expect(statusMap.get('pit_05_qtt')).toBe('receipt_stored');
      expect(statusMap.get('cit_03_tndn')).toBe('receipt_stored');
      expect(statusMap.get('fct_01_ntnn')).toBe('not_filed');
    }

    // Monthly pack sees containing quarter's vat_01_gtgt receipt (cross-frequency monthly <- quarterly).
    const monthlyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: pqFirstMonth,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'tax-filing-m-00001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(monthlyRes.status).toBe('prepared');
    const monthlyDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: monthlyRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    if (monthlyDetail.vyLyDraft?.draftType === 'tax_filing_and_purchase_reconcile_pack') {
      expect(monthlyDetail.vyLyDraft.missingInvoices.missingCount).toBe(1);
      const mVat = monthlyDetail.vyLyDraft.receipts.statuses.find((s) => s.returnKind === 'vat_01_gtgt');
      expect(mVat?.status).toBe('receipt_stored');
      expect(mVat?.basisPeriod).toBe(prevQuarter);
    }

    // Quarter-only portal list is still scanned (filtered to month's issueDate range) by a monthly pack.
    const qOnlyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: pqFirstMonth,
        legalEntityId: householdEntityId,
        lang: 'vi',
        idempotencyKey: 'tax-filing-q-00001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(qOnlyRes.status).toBe('prepared');
    const qOnlyDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: qOnlyRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    if (qOnlyDetail.vyLyDraft?.draftType === 'tax_filing_and_purchase_reconcile_pack') {
      expect(qOnlyDetail.vyLyDraft.missingInvoices.listDoneCount).toBe(1);
      expect(qOnlyDetail.vyLyDraft.missingInvoices.missingCount).toBe(1);
    }

    // Non-December (March) fiscal year-end resolves annual cit_03_tndn/fs_annual receipts to the correct FY.
    const marchOwner = await person('w48-march-owner');
    const { orgId: marchOrgId } = await createOrg(rt, asUser(marchOwner), `W48March ${randomUUID().slice(0, 6)}`);
    await setLyEntitlement(marchOrgId, 'active', true);
    const marchEntityId = await getDefaultEntity(marchOrgId);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tax_profile (org_id, fiscal_year_end_month, updated_by)
         VALUES ($1, 3, $2)`,
        [marchOrgId, marchOwner],
      ),
    );
    const marchExpectedFy = String(pqNum >= 2 ? pqYear + 1 : pqYear);
    const marchFileId = randomUUID();
    const marchReceiptId = randomUUID();
    const marchSha = createHash('sha256').update(`${marchReceiptId}:march.pdf`).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, 'march-cit.pdf', 'application/pdf', 256, 'upload', $5)`,
        [marchOrgId, marchFileId, marchSha, `org/${marchOrgId}/${marchSha}`, marchOwner],
      );
      await c.query(
        `INSERT INTO ludy_finance.tax_filing_receipt (
           org_id, id, legal_entity_id, return_kind, period, file_id, file_sha256,
           file_name, content_type, receipt_number, submitted_on, recorded_by
         ) VALUES ($1, $2, $3, 'cit_03_tndn', $4, $5, $6, 'march-cit.pdf', 'application/pdf', 'MARCH-RCPT-1', $7::date, $8)`,
        [marchOrgId, marchReceiptId, marchEntityId, marchExpectedFy, marchFileId, marchSha, dbToday, marchOwner],
      );
      await c.query('COMMIT');
    });
    const marchRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: prevQuarter,
        legalEntityId: marchEntityId,
        lang: 'vi',
        idempotencyKey: 'tax-filing-fy-00001',
      },
      { actor: asUser(marchOwner), orgId: marchOrgId, idempotencyKey: randomUUID() },
    );
    expect(marchRes.status).toBe('prepared');
    const marchDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: marchRes.createdProposalIds[0]! },
      { actor: asUser(marchOwner), orgId: marchOrgId },
    );
    if (marchDetail.vyLyDraft?.draftType === 'tax_filing_and_purchase_reconcile_pack') {
      expect(marchDetail.vyLyDraft.citEstimate.skippedReason).toBe('non_calendar_fiscal_year');
      expect(marchDetail.vyLyDraft.citEstimate.estimateYtd).toBeNull();
      expect(marchDetail.vyLyDraft.citEstimate.toBook).toBeNull();
      const mCit = marchDetail.vyLyDraft.receipts.statuses.find((s) => s.returnKind === 'cit_03_tndn');
      expect(mCit?.basisPeriod).toBe(marchExpectedFy);
      expect(mCit?.status).toBe('receipt_stored');
    }

    // Household entity gracefully skips CIT estimate while keeping portal missing invoices.
    const hhRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: prevQuarter,
        legalEntityId: householdEntityId,
        lang: 'vi',
        idempotencyKey: 'w48-tf-hh-00001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(hhRes.status).toBe('prepared');
    const hhDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: hhRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    if (hhDetail.vyLyDraft?.draftType === 'tax_filing_and_purchase_reconcile_pack') {
      expect(hhDetail.vyLyDraft.citEstimate.skippedReason).toBe('household');
      expect(hhDetail.vyLyDraft.missingInvoices.missingCount).toBe(1);
    }

    // Member cannot read vyLyDraft preview, total, or aggregate counts in title (#14310).
    await assertVyLyDraftRedacted(orgId, member, res.createdProposalIds[0]!, owner);

    // Idempotent replay reuses the existing proposal.
    const replay = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: prevQuarter,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w48-tf-active-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(replay.status).toBe('reused');
    expect(replay.reusedProposalIds).toEqual(res.createdProposalIds);

    // Kill switch skips AI while routing deterministically.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'finance', 'wave48-test', $2)`,
        [orgId, owner],
      ),
    );
    const killOut = await orchestrateVyToLyDispatch(
      {
        runtime: {
          query: (name, qInput) => rt.query(name, qInput, { actor: asUser(owner), orgId }),
          execute: (name, cInput, key) =>
            rt.execute(name, cInput, { actor: asUser(owner), orgId, idempotencyKey: key ?? randomUUID() }),
        },
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator: async () => {
          throw new Error('AI generator must not run when kill switch is engaged');
        },
      },
      {
        taskText: `Rà soát sẵn sàng khai thuế ${prevQuarter}: hóa đơn cổng thuế thiếu và biên nhận nộp thuế`,
        idempotencyKey: 'w48-tf-killsw-01',
        legalEntityId: entityId,
        todayIso: dbToday,
        defaultMonth: currentMonth,
      },
    );
    expect(killOut.status).toBe('prepared');
    expect(killOut.dispatched).toBe(true);
    expect(killOut.ai).toBe('off');
    if (killOut.dispatched) {
      expect(killOut.killSwitched).toBe(true);
      expect(killOut.result.kind).toBe('tax_filing_and_purchase_reconcile_pack');
      expect(killOut.result.postedEntriesCreated).toBe(0);
      expect(killOut.result.outboundSendsCreated).toBe(0);
      expect(killOut.result.bankTransfersCreated).toBe(0);
    }

    // Zero writes to journal_entry, cash_voucher, tax_filing_receipt, or mail_message.
    expect(await countRows('ludy_finance.journal_entry', orgId)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.cash_voucher', orgId)).toBe(beforeVouchers);
    expect(await countRows('ludy_finance.tax_filing_receipt', orgId)).toBe(beforeReceipts);
    expect(await countRows('ludy_kernel.mail_message', orgId)).toBe(beforeMail);
  });

  it('Wave 49-2: dispatches close_intelligence_and_cap_guard_pack across TT133/TT99/Global USD with decimal.js totals, zero PII, #14310 redaction, RBAC/cross-org/entity/kill-switch safety, and zero side effects (#14335)', async () => {
    const owner = await person('w49-owner');
    const member = await person('w49-member');
    const viewer = await person('w49-viewer');
    const accountant = await person('w49-acct');
    const otherOwner = await person('w49-other-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `W49Org ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), `W49Other ${randomUUID().slice(0, 6)}`);
    const { orgId: globalOrgId } = await createOrg(rt, asUser(owner), `W49Global ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD', country_code = 'US' WHERE org_id = $1`,
        [globalOrgId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer'), ($1, $4, 'member')`,
        [orgId, member, viewer, accountant],
      ),
    );
    const getDefaultEntity = async (targetOrgId: string) =>
      admin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
              [targetOrgId],
            )
          ).rows[0]!.id,
      );
    const entityId = await getDefaultEntity(orgId);
    const otherEntityId = await getDefaultEntity(otherOrgId);
    const globalEntityId = await getDefaultEntity(globalOrgId);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'us_gaap', '2026.1', '2026-01-01')`,
        [globalOrgId, globalEntityId],
      ),
    );
    const tt99EntityId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'W49 TT99 Secret Corp', 'branch', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`,
        [orgId, tt99EntityId],
      ),
    );
    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: accountant,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: tt99EntityId,
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const dbToday = await admin(
      async (c) => (await c.query<{ d: string }>(`SELECT CURRENT_DATE::text AS d`)).rows[0]!.d,
    );
    const currentMonth = dbToday.slice(0, 7);
    const [curYearStr, curMonthStr] = currentMonth.split('-');
    const curYear = Number(curYearStr);
    const curMonthNum = Number(curMonthStr);
    const prevMonth =
      curMonthNum === 1
        ? `${curYear - 1}-12`
        : `${curYear}-${String(curMonthNum - 1).padStart(2, '0')}`;
    const prevDate = `${prevMonth}-15`;

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'close_intelligence_and_cap_guard_pack',
          month: prevMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w49-ci-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);
    await setLyEntitlement(globalOrgId, 'active', true);

    // Ordinary member & viewer rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'close_intelligence_and_cap_guard_pack',
          month: prevMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w49-ci-member-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'close_intelligence_and_cap_guard_pack',
          month: prevMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w49-ci-viewer-01',
        },
        { actor: asUser(viewer), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-entity accountant blocked.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'close_intelligence_and_cap_guard_pack',
          month: prevMonth,
          legalEntityId: entityId,
          idempotencyKey: 'w49-ci-xent-0001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'close_intelligence_and_cap_guard_pack',
          month: prevMonth,
          legalEntityId: tt99EntityId,
          idempotencyKey: 'w49-ci-acct-0001',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org entity blocked.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'close_intelligence_and_cap_guard_pack',
          month: prevMonth,
          legalEntityId: otherEntityId,
          idempotencyKey: 'w49-ci-xorg-0001',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Future unstarted month rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'close_intelligence_and_cap_guard_pack',
          month: '2099-12',
          legalEntityId: entityId,
          idempotencyKey: 'w49-ci-future-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PERIOD', status: 422 });

    // Empty org returns status: 'empty' with zero fake draft proposals.
    const emptyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'close_intelligence_and_cap_guard_pack',
        month: prevMonth,
        legalEntityId: entityId,
        idempotencyKey: 'w49-empty-0001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyRes.status).toBe('empty');
    expect(emptyRes.createdProposalIds).toEqual([]);
    expect(emptyRes.itemCount).toBe(0);
    expect(emptyRes.totalAmount).toBe('0');

    // Seed TT133 default entity: revenue + cap guard candidate (45M on 642) + 1381 debit (2.5M, applies=false under TT133).
    const privateVendor = 'W49PrivateVendorCorp';
    const tt133Jv1 = randomUUID();
    const tt133Je1 = randomUUID();
    const tt133Jv2 = randomUUID();
    const tt133Je2 = randomUUID();
    const tt133Jv3 = randomUUID();
    const tt133Je3 = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_voucher (org_id, id, legal_entity_id, number, voucher_date, description)
         VALUES ($1, $2, $3, 1, $4::date, $5),
                ($1, $6, $3, 2, $4::date, $7),
                ($1, $8, $3, 3, $4::date, 'Shortage 1381 test')`,
        [orgId, tt133Jv1, entityId, prevDate, `Revenue ${privateVendor}`, tt133Jv2, `Laptop ${privateVendor}`, tt133Jv3],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3::date, $4, 'finance.journal_voucher', $5, $6),
                ($1, $7, $3::date, $8, 'finance.journal_voucher', $9, $6),
                ($1, $10, $3::date, 'Shortage 1381 test', 'finance.journal_voucher', $11, $6)`,
        [
          orgId,
          tt133Je1,
          prevDate,
          `Revenue ${privateVendor}`,
          tt133Jv1,
          entityId,
          tt133Je2,
          `Laptop ${privateVendor}`,
          tt133Jv2,
          tt133Je3,
          tt133Jv3,
        ],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '131', 100000000::numeric, 0, $3),
                ($1, $2, 2, '511', 0, 100000000::numeric, $3),
                ($1, $4, 1, '642', 45000000::numeric, 0, $3),
                ($1, $4, 2, '1121', 0, 45000000::numeric, $3),
                ($1, $5, 1, '1381', 2500000::numeric, 0, $3),
                ($1, $5, 2, '156', 0, 2500000::numeric, $3)`,
        [orgId, tt133Je1, entityId, tt133Je2, tt133Je3],
      );
      await c.query('COMMIT');
    });

    // Seed TT99 entity: debit 1381 (applies=true under TT99!).
    const tt99Jv = randomUUID();
    const tt99Je = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_voucher (org_id, id, legal_entity_id, number, voucher_date, description)
         VALUES ($1, $2, $3, 1, $4::date, 'TT99 shortage 1381')`,
        [orgId, tt99Jv, tt99EntityId, prevDate],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3::date, 'TT99 shortage 1381', 'finance.journal_voucher', $4, $5)`,
        [orgId, tt99Je, prevDate, tt99Jv, tt99EntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '1381', 3500000::numeric, 0, $3),
                ($1, $2, 2, '156', 0, 3500000::numeric, $3)`,
        [orgId, tt99Je, tt99EntityId],
      );
      await c.query('COMMIT');
    });

    // Seed Global USD org: revenue entry on 4000 / 1100.
    const glJv = randomUUID();
    const glJe = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_voucher (org_id, id, legal_entity_id, number, voucher_date, description)
         VALUES ($1, $2, $3, 1, $4::date, 'Global USD sale')`,
        [globalOrgId, glJv, globalEntityId, prevDate],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3::date, 'Global USD sale', 'finance.journal_voucher', $4, $5)`,
        [globalOrgId, glJe, prevDate, glJv, globalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '1100', 5000::numeric, 0, $3),
                ($1, $2, 2, '4000', 0, 5000::numeric, $3)`,
        [globalOrgId, glJe, globalEntityId],
      );
      await c.query('COMMIT');
    });

    const countRows = async (table: string, targetOrgId: string) =>
      admin(
        async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`,
                [targetOrgId],
              )
            ).rows[0]!.n,
          ),
      );
    const beforeJournal = await countRows('ludy_finance.journal_entry', orgId);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgId);
    const beforeMail = await countRows('ludy_kernel.mail_message', orgId);

    // 1. TT133 dispatch.
    const tt133Res = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'close_intelligence_and_cap_guard_pack',
        month: prevMonth,
        lookbackMonths: 3,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w49-ci-tt133-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(tt133Res.status).toBe('prepared');
    expect(tt133Res.postedEntriesCreated).toBe(0);
    expect(tt133Res.outboundSendsCreated).toBe(0);
    expect(tt133Res.bankTransfersCreated).toBe(0);
    expect(tt133Res.tainted).toBe(true);

    const tt133Detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: tt133Res.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(tt133Detail.vyLyDraft).not.toBeNull();
    expect(() => zInboxVyLyDraftPreview.parse(tt133Detail.vyLyDraft)).not.toThrow();
    if (tt133Detail.vyLyDraft?.draftType === 'close_intelligence_and_cap_guard_pack') {
      expect(tt133Detail.vyLyDraft.regime).toBe('tt133');
      expect(tt133Detail.vyLyDraft.capitalizationGuard.totalCandidates).toBe(1);
      expect(tt133Detail.vyLyDraft.capitalizationGuard.totalAtRisk).toBe('45000000');
      expect(tt133Detail.vyLyDraft.cashflowTaxTrends.lookbackMonths).toBe(3);
      expect(tt133Detail.vyLyDraft.stockClose1381.balance1381).toBe('2500000');
      expect(tt133Detail.vyLyDraft.stockClose1381.applies).toBe(false);
      // Verify decimal.js totalAmount matches capAtRisk + (1381 when applies) + material/zero_baseline tax/GL deltas.
      const tt133ExpectedVar = tt133Detail.vyLyDraft.varianceMemo.flaggedItems
        .filter(
          (i) =>
            i.deltaAmount !== null &&
            !i.category.startsWith('flux_') &&
            (i.materiality === 'material' || i.materiality === 'zero_baseline'),
        )
        .reduce((acc, i) => acc.plus(money(i.deltaAmount!).abs()), money('0'));
      const tt133ExpectedTotal = money(tt133Detail.vyLyDraft.capitalizationGuard.totalAtRisk)
        .plus(tt133ExpectedVar)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        .toFixed();
      expect(tt133Detail.vyLyDraft.totalAmount).toBe(tt133ExpectedTotal);
      expect(tt133Res.totalAmount).toBe(tt133ExpectedTotal);
      // Zero PII leaked into draft payload or title.
      expect(JSON.stringify(tt133Detail.vyLyDraft)).not.toContain(privateVendor);
      expect(tt133Detail.title).not.toContain(privateVendor);
    }

    // #14310 non-admin redaction verified for both member and viewer.
    await assertVyLyDraftRedacted(orgId, member, tt133Res.createdProposalIds[0]!, owner);
    await assertVyLyDraftRedacted(orgId, viewer, tt133Res.createdProposalIds[0]!, owner);

    // 2. TT99 dispatch triggers Circular 99 account 1381 warning.
    const tt99Res = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'close_intelligence_and_cap_guard_pack',
        month: prevMonth,
        legalEntityId: tt99EntityId,
        lang: 'en',
        idempotencyKey: 'w49-ci-tt99-0001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(tt99Res.status).toBe('prepared');
    const tt99Detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: tt99Res.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    if (tt99Detail.vyLyDraft?.draftType === 'close_intelligence_and_cap_guard_pack') {
      expect(tt99Detail.vyLyDraft.regime).toBe('tt99');
      expect(tt99Detail.vyLyDraft.stockClose1381.balance1381).toBe('3500000');
      expect(tt99Detail.vyLyDraft.stockClose1381.applies).toBe(true);
      const tt99ExpectedVar = tt99Detail.vyLyDraft.varianceMemo.flaggedItems
        .filter(
          (i) =>
            i.deltaAmount !== null &&
            !i.category.startsWith('flux_') &&
            (i.materiality === 'material' || i.materiality === 'zero_baseline'),
        )
        .reduce((acc, i) => acc.plus(money(i.deltaAmount!).abs()), money('0'));
      const tt99ExpectedTotal = money(tt99Detail.vyLyDraft.capitalizationGuard.totalAtRisk)
        .plus(money('3500000'))
        .plus(tt99ExpectedVar)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        .toFixed();
      expect(tt99Detail.vyLyDraft.totalAmount).toBe(tt99ExpectedTotal);
      expect(tt99Res.totalAmount).toBe(tt99ExpectedTotal);
      expect(JSON.stringify(tt99Detail.vyLyDraft)).not.toContain('W49 TT99 Secret Corp');
    }
    await assertVyLyDraftRedacted(orgId, member, tt99Res.createdProposalIds[0]!, owner);

    // 3. Global USD org runs cleanly without VN-only errors.
    const globalRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'close_intelligence_and_cap_guard_pack',
        month: prevMonth,
        legalEntityId: globalEntityId,
        lang: 'en',
        idempotencyKey: 'w49-ci-glob-0001',
      },
      { actor: asUser(owner), orgId: globalOrgId, idempotencyKey: randomUUID() },
    );
    expect(globalRes.status).toBe('prepared');
    expect(globalRes.currency).toBe('USD');
    const globalDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: globalRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId: globalOrgId },
    );
    if (globalDetail.vyLyDraft?.draftType === 'close_intelligence_and_cap_guard_pack') {
      expect(globalDetail.vyLyDraft.localizationPack).toBe('global');
      expect(globalDetail.vyLyDraft.regime).toBe('us_gaap');
      expect(globalDetail.vyLyDraft.currency).toBe('USD');
      expect(globalDetail.vyLyDraft.stockClose1381.applies).toBe(false);
    }

    // Idempotent replay reuses the existing proposal.
    const replay = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'close_intelligence_and_cap_guard_pack',
        month: prevMonth,
        lookbackMonths: 3,
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w49-ci-tt133-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(replay.status).toBe('reused');
    expect(replay.reusedProposalIds).toEqual(tt133Res.createdProposalIds);

    // Kill switch skips AI while routing deterministically.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'finance', 'wave49-test', $2)`,
        [orgId, owner],
      ),
    );
    const killOut = await orchestrateVyToLyDispatch(
      {
        runtime: {
          query: (name, qInput) => rt.query(name, qInput, { actor: asUser(owner), orgId }),
          execute: (name, cInput, key) =>
            rt.execute(name, cInput, { actor: asUser(owner), orgId, idempotencyKey: key ?? randomUUID() }),
        },
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator: async () => {
          throw new Error('AI generator must not run when kill switch is engaged');
        },
      },
      {
        taskText: `Giải trình chênh lệch đóng sổ và kiểm tra vốn hóa tháng ${prevMonth}`,
        idempotencyKey: 'w49-ci-killsw-01',
        legalEntityId: entityId,
        todayIso: dbToday,
        defaultMonth: currentMonth,
      },
    );
    expect(killOut.status).toBe('prepared');
    expect(killOut.dispatched).toBe(true);
    expect(killOut.ai).toBe('off');
    if (killOut.dispatched) {
      expect(killOut.killSwitched).toBe(true);
      expect(killOut.result.kind).toBe('close_intelligence_and_cap_guard_pack');
      expect(killOut.result.postedEntriesCreated).toBe(0);
      expect(killOut.result.outboundSendsCreated).toBe(0);
      expect(killOut.result.bankTransfersCreated).toBe(0);
    }

    // Zero side-effect writes.
    expect(await countRows('ludy_finance.journal_entry', orgId)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.cash_voucher', orgId)).toBe(beforeVouchers);
    expect(await countRows('ludy_kernel.mail_message', orgId)).toBe(beforeMail);
  });

  it('Wave 51-4: dispatches reconciliation_requests_and_sync_health_pack with aggregate counts, VN-only 04/SS-HDDT skipping on global, zero PII/free-text leaks, #14310 redaction, RBAC/cross-org/kill-switch safety, and zero side effects (#14413)', async () => {
    const owner = await person('w51-owner');
    const member = await person('w51-member');
    const viewer = await person('w51-viewer');
    const otherOwner = await person('w51-other-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `W51Org ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), `W51Other ${randomUUID().slice(0, 6)}`);
    const { orgId: globalOrgId } = await createOrg(rt, asUser(owner), `W51Global ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD', country_code = 'US' WHERE org_id = $1`,
        [globalOrgId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgId, member, viewer],
      ),
    );
    const getDefaultEntity = async (targetOrgId: string) =>
      admin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
              [targetOrgId],
            )
          ).rows[0]!.id,
      );
    const entityId = await getDefaultEntity(orgId);
    const otherEntityId = await getDefaultEntity(otherOrgId);
    const globalEntityId = await getDefaultEntity(globalOrgId);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'us_gaap', '2026.1', '2026-01-01')`,
        [globalOrgId, globalEntityId],
      ),
    );

    const dbToday = await admin(
      async (c) =>
        (
          await c.query<{ d: string }>(
            `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS d`,
          )
        ).rows[0]!.d,
    );
    const currentMonth = dbToday.slice(0, 7);

    // Fail-closed while Ly is unhired.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'reconciliation_requests_and_sync_health_pack',
          legalEntityId: entityId,
          idempotencyKey: 'w51-rs-unhired-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    await setLyEntitlement(orgId, 'active', true);
    await setLyEntitlement(globalOrgId, 'active', true);

    // Rejects stale/past asOfDate on live snapshot pack.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'reconciliation_requests_and_sync_health_pack',
          asOfDate: '2026-11-30',
          legalEntityId: entityId,
          idempotencyKey: 'w51-rs-past-date-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toBeDefined();

    // Member & viewer rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'reconciliation_requests_and_sync_health_pack',
          legalEntityId: entityId,
          idempotencyKey: 'w51-rs-member-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'reconciliation_requests_and_sync_health_pack',
          legalEntityId: entityId,
          idempotencyKey: 'w51-rs-viewer-01',
        },
        { actor: asUser(viewer), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org entity rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'reconciliation_requests_and_sync_health_pack',
          legalEntityId: otherEntityId,
          idempotencyKey: 'w51-rs-cross-org-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Empty org returns status: 'empty'.
    const emptyRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'reconciliation_requests_and_sync_health_pack',
        legalEntityId: entityId,
        idempotencyKey: 'w51-rs-empty-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(emptyRes.status).toBe('empty');
    expect(emptyRes.itemCount).toBe(0);
    expect(emptyRes.createdProposalIds).toHaveLength(0);

    // Distinct PII/free-text canary tokens that must NEVER appear in payload or title.
    const canaries = [
      'CANARY_PARTY_NAME_W51',
      '0109998887',
      'CANARY_RESPONDER_W51',
      'CANARY_DISPUTE_NOTE_W51',
      'CANARY_DOC_RECIPIENT_W51',
      'canary-doc@secret.test',
      'CANARY_DOC_NOTE_W51',
      'CANARY_CORRECT_TEXT_W51',
      'CANARY_MISA_REFNO',
      'CANARY_MISA_REASON_W51',
      'CANARY_MISA_PARAM_W51',
    ];
    const bcTokenHash = randomBytes(32).toString('hex');
    const docTokenHash = randomBytes(32).toString('hex');
    canaries.push(bcTokenHash, docTokenHash);

    const partyId = randomUUID();
    const bcAgedId = randomUUID();
    const bcDisputedId = randomUUID();
    const bcConfirmedId = randomUUID();
    const bankLine1 = randomUUID();
    const bankLine2 = randomUUID();
    const bankLine3 = randomUUID();
    const bankLine4 = randomUUID();
    const docReqOverdueId = randomUUID();
    const docReqDraftRemindId = randomUUID();
    const docReqCompletedId = randomUUID();
    const draftId = randomUUID();
    const noticePendingId = randomUUID();
    const noticeDoneId = randomUUID();
    const channelId = randomUUID();
    const misaConnId = randomUUID();
    const misaPushAmbId = randomUUID();
    const misaPushRefusedId = randomUUID();
    const misaPushAcceptedId = randomUUID();
    canaries.push(bcAgedId, bcDisputedId, docReqOverdueId, noticePendingId, misaPushAmbId, misaPushRefusedId, misaConnId, partyId);

    const countRows = async (table: string, targetOrgId: string) =>
      admin(
        async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`,
                [targetOrgId],
              )
            ).rows[0]!.n,
          ),
      );
    const beforeJournal = await countRows('ludy_finance.journal_entry', orgId);
    const beforeVouchers = await countRows('ludy_finance.cash_voucher', orgId);
    const beforeMail = await countRows('ludy_kernel.mail_message', orgId);

    // Seed all 4 tables in VN org.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'CANARY_PARTY_NAME_W51')`,
        [orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.balance_confirmation_request (
           org_id, id, legal_entity_id, party_id, direction, from_date, as_of_date, currency,
           entity_name, party_name, party_tax_code, status, triage_status, link_token_hash,
           responder_name, dispute_note, note, created_at
         ) VALUES
         ($1, $2, $3, $4, '131', '2026-11-01', '2026-11-30', 'VND',
          'W51 Entity', 'CANARY_PARTY_NAME_W51', '0109998887', 'sent', 'none', $5,
          NULL, NULL, 'CANARY_DISPUTE_NOTE_W51', pg_catalog.now() - interval '10 days'),
         ($1, $6, $3, $4, '131', '2026-11-01', '2026-11-30', 'VND',
          'W51 Entity', 'CANARY_PARTY_NAME_W51', '0109998887', 'disputed', 'pending', NULL,
          'CANARY_RESPONDER_W51', 'CANARY_DISPUTE_NOTE_W51', NULL, pg_catalog.now() - interval '2 days'),
         ($1, $7, $3, $4, '331', '2026-11-01', '2026-11-30', 'VND',
          'W51 Entity', 'CANARY_PARTY_NAME_W51', '0109998887', 'confirmed', 'none', NULL,
          'CANARY_RESPONDER_W51', NULL, NULL, pg_catalog.now() - interval '2 days')`,
        [orgId, bcAgedId, entityId, partyId, bcTokenHash, bcDisputedId, bcConfirmedId],
      );

      // Bank lines + document requests (including a draft request with reminder due and open item).
      await c.query(
        `INSERT INTO ludy_finance.bank_line (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
         VALUES
           ($1, $2, $3, '1121', $5, 1, CURRENT_DATE - 10, -1000000, 'SECRET BANK 1'),
           ($1, $4, $3, '1121', $5, 2, CURRENT_DATE - 9, -2000000, 'SECRET BANK 2'),
           ($1, $6, $3, '1121', $5, 3, CURRENT_DATE - 8, -3000000, 'SECRET BANK 3'),
           ($1, $7, $3, '1121', $5, 4, CURRENT_DATE - 7, -4000000, 'SECRET BANK 4')`,
        [orgId, bankLine1, entityId, bankLine2, randomUUID(), bankLine3, bankLine4],
      );
      await c.query(
        `INSERT INTO ludy_finance.document_request (
           org_id, id, legal_entity_id, recipient_name, recipient_email, channel, status,
           due_date, next_remind_at, note, link_token_hash, created_by
         ) VALUES
           ($1, $2, $3, 'CANARY_DOC_RECIPIENT_W51', 'canary-doc@secret.test', 'email', 'partially_received',
            ($8::date - 2), pg_catalog.now() - interval '1 hour', 'CANARY_DOC_NOTE_W51', $4, $5),
           ($1, $6, $3, 'CANARY_DOC_RECIPIENT_W51', 'canary-doc@secret.test', 'link', 'draft',
            ($8::date + 3), pg_catalog.now() - interval '30 minutes', 'CANARY_DOC_NOTE_W51', NULL, $5),
           ($1, $7, $3, 'CANARY_DOC_RECIPIENT_W51', 'canary-doc@secret.test', 'link', 'completed',
            ($8::date - 5), NULL, NULL, NULL, $5)`,
        [orgId, docReqOverdueId, entityId, docTokenHash, owner, docReqDraftRemindId, docReqCompletedId, dbToday],
      );
      await c.query(
        `INSERT INTO ludy_finance.document_request_item (org_id, legal_entity_id, request_id, bank_line_id, status)
         VALUES
           ($1, $2, $3, $4, 'pending'),
           ($1, $2, $3, $5, 'received'),
           ($1, $2, $6, $7, 'pending'),
           ($1, $2, $8, $9, 'matched')`,
        [orgId, entityId, docReqOverdueId, bankLine1, bankLine2, docReqDraftRemindId, bankLine4, docReqCompletedId, bankLine3],
      );

      // Issued e-invoice draft + two 04/SS-HDDT notices (1 pending, 1 completed).
      // einvoice_draft_guard() rejects non-draft inserts even for superuser, so seed under replica mode.
      await c.query('BEGIN');
      try {
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query(
          `INSERT INTO ludy_finance.einvoice_draft (
             org_id, id, legal_entity_id, state, invoice_date, currency, buyer_kind,
             buyer_name, subtotal, vat_amount, total, provider_ref, issued_number,
             issued_at, submitted_at, created_by
           ) VALUES (
             $1, $2, $3, 'issued', CURRENT_DATE, 'VND', 'business',
             'CANARY_PARTY_NAME_W51', 1000000, 100000, 1100000, 'PROV-REF-W51', '0000101',
             pg_catalog.now(), pg_catalog.now(), $4
           )`,
          [orgId, draftId, entityId, owner],
        );
        await c.query(
          `INSERT INTO ludy_finance.einvoice_notice (
             org_id, id, legal_entity_id, draft_id, field, correct_text, created_by
           ) VALUES
             ($1, $2, $3, $4, 'buyer_name', 'CANARY_CORRECT_TEXT_W51', $5),
             ($1, $6, $3, $4, 'buyer_address', 'CANARY_CORRECT_TEXT_W51', $5)`,
          [orgId, noticePendingId, entityId, draftId, owner, noticeDoneId],
        );
        await c.query(
          `UPDATE ludy_finance.einvoice_notice
           SET buyer_notice_state = 'sent', buyer_notified_at = pg_catalog.now(),
               form_state = 'filed', form_filed_at = pg_catalog.now()
           WHERE org_id = $1 AND id = $2`,
          [orgId, noticeDoneId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }

      // MISA AMIS connection + 3 push rows (1 aged ambiguous >3d, 1 refused, 1 accepted).
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'accounting_misa_amis', $3, 'W51 MISA', $4)`,
        [orgId, channelId, entityId, owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.misa_amis_connection (org_id, id, legal_entity_id, channel_connection_id, product, last_test_state, last_tested_at)
         VALUES ($1, $2, $3, $4, 'amis', 'works', pg_catalog.now())`,
        [orgId, misaConnId, entityId, channelId],
      );
      await c.query(
        `INSERT INTO ludy_finance.misa_amis_push (
           org_id, id, legal_entity_id, connection_id, source_type, source_id, voucher_type,
           org_refid, org_refno, payload_digest, params, state, reason, updated_at
         ) VALUES
           ($1, $2, $3, $4, 'cash_voucher', $5, 4, $6, 'CANARY_MISA_REFNO', $7,
            '{"secret":"CANARY_MISA_PARAM_W51"}'::jsonb, 'ambiguous', 'CANARY_MISA_REASON_W51', pg_catalog.now() - interval '4 days'),
           ($1, $8, $3, $4, 'cash_voucher', $9, 4, $10, 'CANARY_MISA_REFNO2', $7,
            '{"secret":"CANARY_MISA_PARAM_W51"}'::jsonb, 'refused', 'CANARY_MISA_REASON_W51', pg_catalog.now()),
           ($1, $11, $3, $4, 'cash_voucher', $12, 4, $13, 'CANARY_MISA_REFNO3', $7,
            '{}'::jsonb, 'accepted', NULL, pg_catalog.now())`,
        [
          orgId,
          misaPushAmbId,
          entityId,
          misaConnId,
          randomUUID(),
          randomUUID(),
          'c'.repeat(64),
          misaPushRefusedId,
          randomUUID(),
          randomUUID(),
          misaPushAcceptedId,
          randomUUID(),
          randomUUID(),
        ],
      );
    });

    // 1. Dispatch VN org.
    const vnRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'reconciliation_requests_and_sync_health_pack',
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w51-rs-vn-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(vnRes.status).toBe('prepared');
    expect(vnRes.postedEntriesCreated).toBe(0);
    expect(vnRes.outboundSendsCreated).toBe(0);
    expect(vnRes.bankTransfersCreated).toBe(0);
    expect(vnRes.totalAmount).toBe('0');
    expect(vnRes.tainted).toBe(true);

    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: vnRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId },
    );
    expect(detail.vyLyDraft).not.toBeNull();
    expect(() => zInboxVyLyDraftPreview.parse(detail.vyLyDraft)).not.toThrow();
    if (detail.vyLyDraft?.draftType === 'reconciliation_requests_and_sync_health_pack') {
      expect(detail.vyLyDraft.localizationPack).toBe('vn');
      expect(detail.vyLyDraft.asOfDate).toBe(dbToday);
      expect(detail.vyLyDraft.balanceConfirmations).toEqual({
        totalCount: 3,
        draftCount: 0,
        sentCount: 1,
        viewedCount: 0,
        confirmedCount: 1,
        disputedCount: 1,
        cancelledCount: 0,
        triageNoneCount: 2,
        triagePendingCount: 1,
        triageCompletedCount: 0,
        triageFailedCount: 0,
        agedOver7dCount: 1,
      });
      expect(detail.vyLyDraft.documentRequests).toEqual({
        totalCount: 3,
        openCount: 2,
        overdueCount: 1,
        reminderDueCount: 2,
        completedCount: 1,
        cancelledCount: 0,
        totalItemCount: 4,
        pendingItemCount: 2,
        receivedPendingReviewCount: 1,
        matchedItemCount: 1,
        waivedItemCount: 0,
      });
      expect(detail.vyLyDraft.einvoiceNotices).toEqual({
        applies: true,
        totalCount: 2,
        pendingAnyCount: 1,
        buyerNoticeTodoCount: 1,
        formTodoCount: 1,
        completedCount: 1,
      });
      expect(detail.vyLyDraft.misaAmisSync).toEqual({
        totalCount: 3,
        queuedCount: 0,
        sendingCount: 0,
        sentCount: 0,
        acceptedCount: 1,
        refusedCount: 1,
        ambiguousCount: 1,
        failedCount: 0,
        agedAmbiguousOver3dCount: 1,
      });
      // itemCount = (1 aged + 1 disputed) + (1 overdue + 1 received review) + 1 04/SS + (1 refused + 1 ambiguous) = 7.
      expect(detail.vyLyDraft.itemCount).toBe(7);
      expect(vnRes.itemCount).toBe(7);

      const serialized = JSON.stringify(detail.vyLyDraft);
      for (const canary of canaries) {
        expect(serialized, `leaked canary ${canary} in draft`).not.toContain(canary);
        expect(detail.title, `leaked canary ${canary} in title`).not.toContain(canary);
      }
    }

    // #14310 non-admin redaction verified for both member and viewer.
    await assertVyLyDraftRedacted(orgId, member, vnRes.createdProposalIds[0]!, owner);
    await assertVyLyDraftRedacted(orgId, viewer, vnRes.createdProposalIds[0]!, owner);

    // Idempotent replay.
    const replayRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'reconciliation_requests_and_sync_health_pack',
        legalEntityId: entityId,
        lang: 'vi',
        idempotencyKey: 'w51-rs-vn-001',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(replayRes.status).toBe('reused');
    expect(replayRes.reusedProposalIds).toEqual([vnRes.createdProposalIds[0]!]);

    // 2. Global org skips VN-only 04/SS-HDDT even when an einvoice_notice row exists.
    const globalPartyId = randomUUID();
    const globalDraftId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Global Party')`,
        [globalOrgId, globalPartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.balance_confirmation_request (
           org_id, legal_entity_id, party_id, direction, from_date, as_of_date, currency,
           entity_name, party_name, status, triage_status
         ) VALUES ($1, $2, $3, '131', '2026-11-01', '2026-11-30', 'USD', 'Global Co', 'Global Party', 'sent', 'none')`,
        [globalOrgId, globalEntityId, globalPartyId],
      );
      await c.query('BEGIN');
      try {
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query(
          `INSERT INTO ludy_finance.einvoice_draft (
             org_id, id, legal_entity_id, state, invoice_date, currency, buyer_kind,
             buyer_name, subtotal, vat_amount, total, provider_ref, issued_number,
             issued_at, submitted_at, created_by
           ) VALUES (
             $1, $2, $3, 'issued', CURRENT_DATE, 'USD', 'business',
             'Global Party', 100, 0, 100, 'GLB-1', '0000102',
             pg_catalog.now(), pg_catalog.now(), $4
           )`,
          [globalOrgId, globalDraftId, globalEntityId, owner],
        );
        await c.query(
          `INSERT INTO ludy_finance.einvoice_notice (
             org_id, legal_entity_id, draft_id, field, correct_text, created_by
           ) VALUES ($1, $2, $3, 'buyer_name', 'Should not be read on global pack', $4)`,
          [globalOrgId, globalEntityId, globalDraftId, owner],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const globalRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'reconciliation_requests_and_sync_health_pack',
        legalEntityId: globalEntityId,
        lang: 'en',
        idempotencyKey: 'w51-rs-global-001',
      },
      { actor: asUser(owner), orgId: globalOrgId, idempotencyKey: randomUUID() },
    );
    expect(globalRes.status).toBe('prepared');
    const globalDetail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: globalRes.createdProposalIds[0]! },
      { actor: asUser(owner), orgId: globalOrgId },
    );
    expect(() => zInboxVyLyDraftPreview.parse(globalDetail.vyLyDraft)).not.toThrow();
    if (globalDetail.vyLyDraft?.draftType === 'reconciliation_requests_and_sync_health_pack') {
      expect(globalDetail.vyLyDraft.localizationPack).toBe('global');
      expect(globalDetail.vyLyDraft.einvoiceNotices).toEqual({
        applies: false,
        totalCount: 0,
        pendingAnyCount: 0,
        buyerNoticeTodoCount: 0,
        formTodoCount: 0,
        completedCount: 0,
      });
      expect(globalDetail.vyLyDraft.balanceConfirmations.sentCount).toBe(1);
    }

    // 3. Kill switch skips AI and routes deterministically.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'finance', 'wave51-test', $2)`,
        [orgId, owner],
      ),
    );
    const killOut = await orchestrateVyToLyDispatch(
      {
        runtime: {
          query: (name, qInput) => rt.query(name, qInput, { actor: asUser(owner), orgId }),
          execute: (name, cInput, key) =>
            rt.execute(name, cInput, { actor: asUser(owner), orgId, idempotencyKey: key ?? randomUUID() }),
        },
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator: async () => {
          throw new Error('AI generator must not run when kill switch is engaged');
        },
      },
      {
        taskText: 'Tổng hợp xác nhận công nợ và kiểm tra sức khỏe đồng bộ MISA AMIS',
        idempotencyKey: 'w51-rs-killsw-01',
        legalEntityId: entityId,
        todayIso: dbToday,
        defaultMonth: currentMonth,
      },
    );
    expect(killOut.status).toBe('prepared');
    expect(killOut.dispatched).toBe(true);
    expect(killOut.ai).toBe('off');
    if (killOut.dispatched) {
      expect(killOut.killSwitched).toBe(true);
      expect(killOut.result.kind).toBe('reconciliation_requests_and_sync_health_pack');
      expect(killOut.result.postedEntriesCreated).toBe(0);
      expect(killOut.result.outboundSendsCreated).toBe(0);
      expect(killOut.result.bankTransfersCreated).toBe(0);
    }

    // Zero side-effect writes.
    expect(await countRows('ludy_finance.journal_entry', orgId)).toBe(beforeJournal);
    expect(await countRows('ludy_finance.cash_voucher', orgId)).toBe(beforeVouchers);
    expect(await countRows('ludy_kernel.mail_message', orgId)).toBe(beforeMail);
  });
});
