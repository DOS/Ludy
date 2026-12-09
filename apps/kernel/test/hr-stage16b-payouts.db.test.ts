// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16B (S16-2, #7407) PostgreSQL 17 DB integration tests:
// - Deterministic TT111/2013 Art. 25 PIT withholding: 0% (< 2M), split_payment_warning (>= 2M monthly),
//   10% (>= 2M without 08/CK-TNCN or without MST), 0% (>= 2M with active 08/CK-TNCN + MST), 20% non-resident
// - Lifecycle state machine (draft -> approved -> paid, draft|approved -> void), 5-min MFA step-up on approve
// - NAPAS VietQR generation (A000000727 / QRIBFTTA / CRC16-CCITT, zero-PII CTV<YYYYMM> memo, MFA step-up, audit check)
// - Cross-org & legal-entity scope isolation
// - TT133 (zero-setup default & direct settlement) & TT99 balanced kernel.proposal.request + double-posting guard
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrContractorCommitmentResult,
  HrContractorPayoutSummary,
  HrContractorPayoutWriteResult,
  HrContractorPostingResult,
  HrContractorVietQrResult,
  HrContractorWriteResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { crc16Ccitt } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { contractorVietQrGet, hrCommands, hrQueries } from '@ludy/mod-hr';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 16B contractor payouts, 10%/20% PIT, VietQR & TT133/TT99 ledger posting (#7407)', () => {
  const dbName = `ludy_test_hr16b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asStaleMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000) - 600,
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg(regime: 'tt133' | 'tt99' = 'tt133') {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr16b',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr16b.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const member = await person('member', 'Nhan Vien');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 16B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    if (regime === 'tt99') {
      await adminPool.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         SELECT $1, id, 'tt99', '2026.1', '2026-01-01'
           FROM ludy_kernel.legal_entity
          WHERE org_id = $1 AND is_default`,
        [orgId],
      );
    }

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa> | ReturnType<typeof asStaleMfa>,
    ) =>
      rt.execute<T>(command, input, {
        actor: actorOverride ?? asUser(userId),
        orgId,
        idempotencyKey: randomUUID(),
      });

    const query = <T>(
      userId: string,
      q: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa> | ReturnType<typeof asStaleMfa>,
    ) => rt.query<T>(q, input, { actor: actorOverride ?? asUser(userId), orgId });

    const approveProposal = async (proposalId: string, approverUserId: string) => {
      const detail = await query<{ revision: number }>(approverUserId, 'kernel.inbox.get', { id: proposalId });
      return exec<{ voucherId: string; journalEntryId: string; code: string }>(
        approverUserId,
        'kernel.proposal.approve',
        { id: proposalId, revision: detail.revision },
        asMfa(approverUserId),
      );
    };

    const journalLinesOf = async (entryId: string) => {
      const rows = (
        await adminPool.query<{ account_code: string; debit: string; credit: string }>(
          `SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit
             FROM ludy_finance.journal_line
            WHERE org_id = $1 AND entry_id = $2
            ORDER BY account_code ASC`,
          [orgId, entryId],
        )
      ).rows;
      return rows;
    };

    return { orgId, owner, admin, member, viewer, exec, query, approveProposal, journalLinesOf };
  }

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'app_pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('computes 0%/10%/20% PIT & split_payment_warning, enforces MFA approve/VietQR & isolation, and creates balanced TT133 proposals', async () => {
    const o1 = await setupOrg('tt133');
    const o2 = await setupOrg('tt133');

    // Resident with MST + VCB bank account
    const residentMst = await o1.exec<HrContractorWriteResult>(o1.admin, 'hr.contractor.create', {
      displayName: 'Nguyen Van Hung',
      residencyStatus: 'resident',
      bankCode: 'VCB',
      taxCode: '8123456789',
      bankAccount: '1020304050',
    });

    // Resident without MST (10% always if >= 2M)
    const residentNoMst = await o1.exec<HrContractorWriteResult>(o1.admin, 'hr.contractor.create', {
      displayName: 'Tran Thi Lan',
      residencyStatus: 'resident',
      bankCode: 'CAKE',
      bankAccount: '0901234567',
    });

    // Non-resident (20% regardless of amount or 08/CK-TNCN)
    const nonResident = await o1.exec<HrContractorWriteResult>(o1.admin, 'hr.contractor.create', {
      displayName: 'Kenji Tanaka',
      residencyStatus: 'non_resident',
      bankCode: 'TCB',
      taxCode: '8999888777',
      bankAccount: '190333444555',
    });

    // 1. Resident < 2M -> 0% PIT, no split warning
    const pSmall1 = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.create', {
      contractorId: residentMst.contractorId,
      payoutDate: '2026-03-05',
      description: 'Thiet ke banner dot 1',
      costFunction: 'sales',
      grossAmount: '1500000',
    });
    expect(pSmall1).toMatchObject({
      pitRate: '0.0000',
      pitAmount: '0',
      netAmount: '1500000',
      exemptionCommitmentId: null,
      splitPaymentWarning: false,
    });

    // Voided payout in same month should NOT count toward split_payment_warning threshold
    const pToVoid = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.create', {
      contractorId: residentMst.contractorId,
      payoutDate: '2026-03-08',
      description: 'Khoan chi nhap sai can huy',
      costFunction: 'sales',
      grossAmount: '600000',
    });
    expect(pToVoid.splitPaymentWarning).toBe(true);
    await o1.exec(o1.admin, 'hr.contractor.payout.void', { payoutId: pToVoid.payoutId });

    // Next < 2M payout still < 2M cumulative (1.5M + 400k = 1.9M) -> splitPaymentWarning = false
    const pSmall2 = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.create', {
      contractorId: residentMst.contractorId,
      payoutDate: '2026-03-10',
      description: 'Chinh sua anh san pham',
      costFunction: 'sales',
      grossAmount: '400000',
    });
    expect(pSmall2.splitPaymentWarning).toBe(false);

    // Next < 2M payout pushes cumulative >= 2M (1.5M + 400k + 300k = 2.2M) -> 0% PIT + splitPaymentWarning = true
    const pSmall3 = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.create', {
      contractorId: residentMst.contractorId,
      payoutDate: '2026-03-12',
      description: 'Thiet ke banner dot 2',
      costFunction: 'sales',
      grossAmount: '300000',
    });
    expect(pSmall3).toMatchObject({
      pitRate: '0.0000',
      pitAmount: '0',
      netAmount: '300000',
      splitPaymentWarning: true,
    });

    // 2. Resident >= 2M WITHOUT 08/CK-TNCN -> 10% PIT
    const pTenPct = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.create', {
      contractorId: residentMst.contractorId,
      payoutDate: '2026-03-15',
      description: 'Tu van chien dich Q1',
      costFunction: 'admin',
      grossAmount: '5000000',
    });
    expect(pTenPct).toMatchObject({
      pitRate: '0.1000',
      pitAmount: '500000',
      netAmount: '4500000',
      exemptionCommitmentId: null,
      splitPaymentWarning: false,
    });

    // Resident >= 2M without MST -> 10% PIT
    const pNoMst = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.create', {
      contractorId: residentNoMst.contractorId,
      payoutDate: '2026-03-18',
      description: 'Ho tro su kien ban hang',
      costFunction: 'sales',
      grossAmount: '3000000',
    });
    expect(pNoMst).toMatchObject({
      pitRate: '0.1000',
      pitAmount: '300000',
      netAmount: '2700000',
      exemptionCommitmentId: null,
    });

    // Save active 08/CK-TNCN for 2026 -> >= 2M resident with MST gets 0% PIT + exemptionCommitmentId
    const cmt = await o1.exec<HrContractorCommitmentResult>(o1.admin, 'hr.contractor.commitment.save', {
      contractorId: residentMst.contractorId,
      taxYear: 2026,
      signedOn: '2026-01-05',
      estimatedAnnualIncomeBelowThreshold: true,
    });
    const pExempt = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.create', {
      contractorId: residentMst.contractorId,
      payoutDate: '2026-03-20',
      description: 'Thiet ke bo tai lieu ban hang',
      costFunction: 'admin',
      grossAmount: '4000000',
    });
    expect(pExempt).toMatchObject({
      pitRate: '0.0000',
      pitAmount: '0',
      netAmount: '4000000',
      exemptionCommitmentId: cmt.commitmentId,
      splitPaymentWarning: false,
    });

    // 3. Non-resident -> 20% PIT (ignores any commitment)
    const pNonResident = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.create', {
      contractorId: nonResident.contractorId,
      payoutDate: '2026-03-22',
      description: 'Kiem thu ky thuat',
      costFunction: 'production',
      grossAmount: '1000000',
    });
    expect(pNonResident).toMatchObject({
      pitRate: '0.2000',
      pitAmount: '200000',
      netAmount: '800000',
      exemptionCommitmentId: null,
    });

    // 4. Lifecycle state machine & 5-minute MFA step-up
    await expect(
      o1.exec(o1.admin, 'hr.contractor.payout.approve', { payoutId: pTenPct.payoutId }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    await expect(
      o1.exec(o1.admin, 'hr.contractor.payout.approve', { payoutId: pTenPct.payoutId }, asStaleMfa(o1.admin)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    // Cannot mark_paid from draft
    await expect(
      o1.exec(o1.admin, 'hr.contractor.payout.mark_paid', {
        payoutId: pTenPct.payoutId,
        paidOn: '2026-03-25',
      }),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_PAYOUT_INVALID_STATE' });

    // Cannot create VietQR for draft or void payout
    await expect(
      o1.query(o1.admin, 'hr.contractor.vietqr.get', { payoutId: pTenPct.payoutId }, asMfa(o1.admin)),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_PAYOUT_NOT_APPROVED' });
    await expect(
      o1.query(o1.admin, 'hr.contractor.vietqr.get', { payoutId: pToVoid.payoutId }, asMfa(o1.admin)),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_PAYOUT_NOT_APPROVED' });

    // Approve payouts with fresh MFA
    const approvedTenPct = await o1.exec<HrContractorPayoutWriteResult>(
      o1.admin,
      'hr.contractor.payout.approve',
      { payoutId: pTenPct.payoutId },
      asMfa(o1.admin),
    );
    expect(approvedTenPct.status).toBe('approved');
    await o1.exec(o1.admin, 'hr.contractor.payout.approve', { payoutId: pNonResident.payoutId }, asMfa(o1.admin));
    await o1.exec(o1.admin, 'hr.contractor.payout.approve', { payoutId: pNoMst.payoutId }, asMfa(o1.admin));

    // 5. VietQR requires fresh MFA, returns valid NAPAS payload with zero-PII CTV<YYYYMM> memo
    await expect(
      o1.query(o1.admin, 'hr.contractor.vietqr.get', { payoutId: pTenPct.payoutId }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const qr = await o1.query<HrContractorVietQrResult>(
      o1.admin,
      'hr.contractor.vietqr.get',
      { payoutId: pTenPct.payoutId },
      asMfa(o1.admin),
    );
    expect(qr).toMatchObject({
      payoutId: pTenPct.payoutId,
      bankCode: 'VCB',
      amount: '4500000',
      memo: 'CTV202603',
      maskedAccount: '******4050',
      accountNumber: '1020304050',
      status: 'ready',
    });
    expect(qr.qrPayload).toBeTruthy();
    expect(qr.qrPayload!).toContain('A000000727');
    expect(qr.qrPayload!).toContain('QRIBFTTA');
    expect(qr.qrPayload!).toContain('CTV202603');
    expect(qr.qrPayload!).not.toContain('Nguyen');
    expect(qr.qrPayload!).not.toContain('8123456789');
    const body = qr.qrPayload!.slice(0, -4);
    const crc = qr.qrPayload!.slice(-4);
    expect(crc16Ccitt(body)).toBe(crc);

    // Unsupported BIN bank (CAKE) degrades gracefully
    const cakeQr = await o1.query<HrContractorVietQrResult>(
      o1.admin,
      'hr.contractor.vietqr.get',
      { payoutId: pNoMst.payoutId },
      asMfa(o1.admin),
    );
    expect(cakeQr.status).toBe('unsupported_bank_bin');
    expect(cakeQr.qrPayload).toBeNull();

    // payout.list masks bank account and never exposes sealed values
    const listed = await o1.query<HrContractorPayoutSummary[]>(o1.admin, 'hr.contractor.payout.list', {
      payoutMonth: '2026-03',
    });
    expect(listed.length).toBeGreaterThanOrEqual(5);
    for (const item of listed) {
      if (item.contractorHasBankAccount) {
        expect(item.contractorBankAccountMasked).toBe('****');
      }
      expect(JSON.stringify(item)).not.toContain('1020304050');
    }

    // Audit row check: zero plaintext account numbers or contractor names in audit_event
    const qrAuditRows = (
      await adminPool.query<{ detail: Record<string, unknown> }>(
        `SELECT detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.contractor.vietqr.get' AND outcome = 'ok'`,
        [o1.orgId],
      )
    ).rows;
    expect(qrAuditRows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(qrAuditRows)).not.toContain('1020304050');
    expect(JSON.stringify(qrAuditRows)).not.toContain('Nguyen Van Hung');

    // Mark pTenPct as paid; cannot void once paid, and VietQR remains available for paid payouts
    const paidRes = await o1.exec<HrContractorPayoutWriteResult>(o1.admin, 'hr.contractor.payout.mark_paid', {
      payoutId: pTenPct.payoutId,
      paidOn: '2026-03-26',
      paymentMethod: 'bank',
    });
    expect(paidRes.status).toBe('paid');
    const paidQr = await o1.query<HrContractorVietQrResult>(
      o1.admin,
      'hr.contractor.vietqr.get',
      { payoutId: pTenPct.payoutId },
      asMfa(o1.admin),
    );
    expect(paidQr).toMatchObject({ payoutId: pTenPct.payoutId, status: 'ready', memo: 'CTV202603' });
    await expect(
      o1.exec(o1.admin, 'hr.contractor.payout.void', { payoutId: pTenPct.payoutId }),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_PAYOUT_INVALID_STATE' });

    // Cross-org & role/le_scope isolation
    await expect(
      o1.query(o1.member, 'hr.contractor.payout.list', { payoutMonth: '2026-03' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o1.exec(o1.viewer, 'hr.contractor.payout.create', {
        contractorId: residentMst.contractorId,
        payoutDate: '2026-03-28',
        description: 'Unauthorized',
        grossAmount: '500000',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o2.query(o2.owner, 'hr.contractor.vietqr.get', { payoutId: pNonResident.payoutId }, asMfa(o2.owner)),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_PAYOUT_NOT_FOUND' });

    // Legal entity scope isolation (RLS + defense-in-depth ctx_le_scope check) and SQL DELETE refusal (42501)
    const extraEntityRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1, 'Chi nhanh Mien Bac', 'branch', $2)
       RETURNING id`,
      [o1.orgId, o1.owner],
    );
    const branchEntityId = extraEntityRes.rows[0]!.id;
    const adminDb = createDb(adminPool);
    const makeScopedCtx = (
      trx: Parameters<typeof contractorVietQrGet.handler>[0]['trx'],
    ): Parameters<typeof contractorVietQrGet.handler>[0] => ({
      trx,
      orgId: o1.orgId,
      actor: asMfa(o1.admin),
      role: 'admin' as const,
      query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
      reviserOf: () => null,
      agent: null,
      memberVy: null,
      installed: () => true,
      command: () => null,
      open: async () => ({ erased: true as const }),
      openMany: async () => [],
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o1.orgId}::uuid,
        'actor', 'user',
        'user', ${o1.admin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branchEntityId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      await expect(
        contractorVietQrGet.handler(makeScopedCtx(trx), { payoutId: pNonResident.payoutId }),
      ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_PAYOUT_NOT_FOUND', status: 404 });
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o1.orgId}::uuid,
        'actor', 'user',
        'user', ${o1.admin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branchEntityId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);

      await expect(
        contractorVietQrGet.handler(makeScopedCtx(trx), { payoutId: pNonResident.payoutId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    const appClient = await appPool.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, o1.owner, o1.orgId);
      await appClient.query('SAVEPOINT sp_del_payout');
      await expect(
        appClient.query(`DELETE FROM ludy_hr.contractor_payout WHERE org_id = $1 AND id = $2`, [
          o1.orgId,
          pNonResident.payoutId,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK TO SAVEPOINT sp_del_payout');
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    // 6. TT133 balanced proposal (zero-setup default Cr 3388, Dr 6422/6421/154, Cr 3335) & human approval
    const posting133 = await o1.exec<HrContractorPostingResult>(o1.admin, 'hr.contractor.posting.submit', {
      payoutMonth: '2026-03',
      payoutIds: [pTenPct.payoutId, pNoMst.payoutId, pNonResident.payoutId],
      payableAccount: '3388',
      postingDate: '2026-03-31',
    });
    expect(posting133.regime).toBe('tt133');
    expect(posting133.payableAccount).toBe('3388');
    expect(posting133.payoutCount).toBe(3);
    expect(posting133.grossTotal).toBe('9000000');
    expect(posting133.pitTotal).toBe('1000000');
    expect(posting133.netTotal).toBe('8000000');
    expect(posting133.regulatoryNote).toContain('#2535');
    expect(posting133.lines).toEqual([
      { account: '154', debit: '1000000', credit: '0' },
      { account: '6421', debit: '3000000', credit: '0' },
      { account: '6422', debit: '5000000', credit: '0' },
      { account: '3335', debit: '0', credit: '1000000' },
      { account: '3388', debit: '0', credit: '8000000' },
    ]);

    // Never auto-posts before Inbox approval
    const beforeApproveEntries = await adminPool.query(
      `SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1`,
      [o1.orgId],
    );
    expect(beforeApproveEntries.rows).toHaveLength(0);

    // Double-posting guard blocks duplicate submission
    await expect(
      o1.exec(o1.admin, 'hr.contractor.posting.submit', {
        payoutMonth: '2026-03',
        payoutIds: [pTenPct.payoutId],
        payableAccount: '3388',
      }),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_POSTING_ALREADY_PROPOSED' });

    // Owner approves the proposal (four-eyes + fresh MFA) -> balanced journal entry posted
    const approvedPosting133 = await o1.approveProposal(posting133.proposalId, o1.owner);
    const lines133 = await o1.journalLinesOf(approvedPosting133.journalEntryId);
    expect(lines133).toEqual([
      { account_code: '154', debit: '1000000', credit: '0' },
      { account_code: '3335', debit: '0', credit: '1000000' },
      { account_code: '3388', debit: '0', credit: '8000000' },
      { account_code: '6421', debit: '3000000', credit: '0' },
      { account_code: '6422', debit: '5000000', credit: '0' },
    ]);

    // Cannot create payout for ended contractor
    await o1.exec(o1.admin, 'hr.contractor.end', {
      contractorId: residentNoMst.contractorId,
      endedOn: '2026-03-31',
    });
    await expect(
      o1.exec(o1.admin, 'hr.contractor.payout.create', {
        contractorId: residentNoMst.contractorId,
        payoutDate: '2026-04-01',
        description: 'After end',
        grossAmount: '1000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_ENDED' });
  });

  it('generates and approves balanced TT99 journal proposals (6427/6417/622/6277, Cr 3335, Cr 3388 & direct 1121 -> 112)', async () => {
    const o99 = await setupOrg('tt99');

    const ctv = await o99.exec<HrContractorWriteResult>(o99.admin, 'hr.contractor.create', {
      displayName: 'Pham Minh Tuan',
      residencyStatus: 'resident',
      bankCode: 'VCB',
      bankAccount: '1112223339',
    });

    const pAdmin = await o99.exec<HrContractorPayoutWriteResult>(o99.admin, 'hr.contractor.payout.create', {
      contractorId: ctv.contractorId,
      payoutDate: '2026-04-05',
      description: 'Tu van phap ly',
      costFunction: 'admin',
      grossAmount: '4000000',
    });
    const pSales = await o99.exec<HrContractorPayoutWriteResult>(o99.admin, 'hr.contractor.payout.create', {
      contractorId: ctv.contractorId,
      payoutDate: '2026-04-10',
      description: 'Chup anh san pham',
      costFunction: 'sales',
      grossAmount: '3000000',
    });
    const pProd = await o99.exec<HrContractorPayoutWriteResult>(o99.admin, 'hr.contractor.payout.create', {
      contractorId: ctv.contractorId,
      payoutDate: '2026-04-12',
      description: 'Gia cong lap rap',
      costFunction: 'production',
      grossAmount: '2000000',
    });
    const pOverhead = await o99.exec<HrContractorPayoutWriteResult>(o99.admin, 'hr.contractor.payout.create', {
      contractorId: ctv.contractorId,
      payoutDate: '2026-04-15',
      description: 'Bao tri xuong',
      costFunction: 'overhead',
      grossAmount: '5000000',
    });

    for (const p of [pAdmin, pSales, pProd, pOverhead]) {
      await o99.exec(o99.admin, 'hr.contractor.payout.approve', { payoutId: p.payoutId }, asMfa(o99.admin));
    }

    const posting99 = await o99.exec<HrContractorPostingResult>(o99.admin, 'hr.contractor.posting.submit', {
      payoutMonth: '2026-04',
      payableAccount: '1121',
      postingDate: '2026-04-30',
    });
    expect(posting99.regime).toBe('tt99');
    expect(posting99.payableAccount).toBe('112');
    expect(posting99.grossTotal).toBe('14000000');
    expect(posting99.pitTotal).toBe('1400000');
    expect(posting99.netTotal).toBe('12600000');
    expect(posting99.lines).toEqual([
      { account: '622', debit: '2000000', credit: '0' },
      { account: '6277', debit: '5000000', credit: '0' },
      { account: '6417', debit: '3000000', credit: '0' },
      { account: '6427', debit: '4000000', credit: '0' },
      { account: '3335', debit: '0', credit: '1400000' },
      { account: '112', debit: '0', credit: '12600000' },
    ]);

    const approved99 = await o99.approveProposal(posting99.proposalId, o99.owner);
    const lines99 = await o99.journalLinesOf(approved99.journalEntryId);
    expect(lines99).toEqual([
      { account_code: '112', debit: '0', credit: '12600000' },
      { account_code: '3335', debit: '0', credit: '1400000' },
      { account_code: '622', debit: '2000000', credit: '0' },
      { account_code: '6277', debit: '5000000', credit: '0' },
      { account_code: '6417', debit: '3000000', credit: '0' },
      { account_code: '6427', debit: '4000000', credit: '0' },
    ]);
  });
});
