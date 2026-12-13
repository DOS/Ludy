// SPDX-License-Identifier: AGPL-3.0-only
// Stage 25 S25-1 PostgreSQL 17 DB integration tests (#8575):
// Annual PIT-to-GL 3335 Reconciliation (05-1 employee + 05-2 contractor),
// pit_finalization_item checklist readiness (08/UQ & 03/TNCN), RBAC/le_scope, Finance-off fallback,
// and metered zero-PII Ly annual settlement audit (`hr.payroll.pit_annual.reconcile`,
// `hr.payroll.pit_annual.ai_audit`, `explainHrPayrollPitAnnualWithLy`).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { metered } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrContractorPayoutWriteResult,
  HrContractorPostingResult,
  HrContractorWriteResult,
  HrPayrollPitAnnualExplainResult,
  HrPayrollPitAnnualReconcileResult,
  HrPitFinalizationListResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { PAYROLL_POSTING_MAPS, PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries, pitAnnualReconcileQuery } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  explainHrPayrollPitAnnualWithLy,
  hrPayrollPitAnnualAi,
  type HrPayrollPitAnnualAiPorts,
} from '../src/hr-pit-annual-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })),
    PAYROLL_POSTING_MAPS: Object.fromEntries(
      Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
        regime,
        { ...map, adjustments: { ...map.adjustments } },
      ]),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const setMapStatus = (status: 'confirmed' | 'commentary') => {
  for (const map of Object.values(PAYROLL_POSTING_MAPS)) {
    (map as { status: string }).status = status;
    (map.adjustments as { status: string }).status = status;
  }
};

const restoreShippedMaps = () => {
  (PAYROLL_POSTING_MAPS.tt133 as { status: string }).status = 'commentary';
  (PAYROLL_POSTING_MAPS.tt99 as { status: string }).status = 'confirmed';
  for (const map of Object.values(PAYROLL_POSTING_MAPS)) {
    (map.adjustments as { status: string }).status = 'commentary';
  }
  for (const row of PAYROLL_RULES) {
    (row as { status: string }).status = 'commentary';
  }
};

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 25 S25-1 Annual PIT-to-GL 3335 reconciliation & Ly audit (#8575)', () => {
  const dbName = `ludy_test_hr25a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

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

  afterEach(() => {
    restoreShippedMaps();
  });

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });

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

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr25a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr25a.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 25A');
    const admin = await person('admin', 'Quản Trị Nhân Sự 25A');
    const member = await person('member', 'Nhân Viên 25A');
    const viewer = await person('viewer', 'Người Xem 25A');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty S25A Bi Mat ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<T>(command, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, member, viewer, exec, query };
  }

  async function approveMonthRun(o: Awaited<ReturnType<typeof setupOrg>>, month: string) {
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month });
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: run.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'commentary';
    return { runId: run.runId, totals: sheet.totals };
  }

  async function approveProposal(
    o: Awaited<ReturnType<typeof setupOrg>>,
    proposalId: string,
    user = o.owner,
  ) {
    const detail = await o.query<{ revision: number }>(user, 'kernel.inbox.get', { id: proposalId });
    return o.exec<{ voucherId: string; journalEntryId: string; code: string }>(
      user,
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      asMfa(user),
    );
  }

  it('reconciles annual 05-1 + 05-2 PIT against GL 3335, summarizes 08/UQ & 03/TNCN readiness, enforces RBAC/le_scope, and runs zero-PII Ly AI', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();

    // Seed 3 employees: 1 continuous-12m eligible, 1 mid-year hire (ineligible -> needs 03/TNCN), 1 erased later
    const emp1 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Văn Bí Mật 25A',
      identityNumber: '079091000888',
      accountNumber: '19008888777766',
      bankCode: 'VCB',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '30000000',
        payFunction: 'admin',
      },
    });
    const emp2 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Thị Riêng Tư 25A',
      employment: {
        effectiveFrom: '2026-03-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '22000000',
        payFunction: 'sales',
      },
    });

    // Seed external contractor & approved 10% payout in 2026-03 (05-2)
    const contractor = await o.exec<HrContractorWriteResult>(o.admin, 'hr.contractor.create', {
      displayName: 'Phạm Cộng Tác Viên 25A',
      residencyStatus: 'resident',
      bankCode: 'VCB',
      taxCode: '8123456999',
      bankAccount: '1020304099',
    });
    const payout = await o.exec<HrContractorPayoutWriteResult>(
      o.admin,
      'hr.contractor.payout.create',
      {
        contractorId: contractor.contractorId,
        payoutDate: '2026-03-20',
        description: 'Thù lao tư vấn tháng 3',
        costFunction: 'admin',
        grossAmount: '5000000',
      },
    );
    expect(payout.pitAmount).toBe('500000');
    await o.exec(
      o.admin,
      'hr.contractor.payout.approve',
      { payoutId: payout.payoutId },
      asMfa(o.admin),
    );

    const feb = await approveMonthRun(o, '2026-02');
    const mar = await approveMonthRun(o, '2026-03');

    // Sync & update PIT finalization checklist
    await o.exec(o.admin, 'hr.declarations.pit_finalization.sync', { taxYear: 2026 });
    const checklistRes = await o.query<HrPitFinalizationListResult>(
      o.admin,
      'hr.declarations.pit_finalization.list',
      { taxYear: 2026 },
    );
    expect(checklistRes.items).toHaveLength(2);
    const item1 = checklistRes.items.find((i) => i.employeeId === emp1.employeeId!)!;
    const item2 = checklistRes.items.find((i) => i.employeeId === emp2.employeeId!)!;
    await o.exec(o.admin, 'hr.declarations.pit_finalization.update', {
      itemId: item1.id,
      eligibilityStatus: 'eligible',
      authorizationStatus: 'authorized',
    });
    // item2 is mid-year -> not_applicable & certificate03Issued=false -> missing03Tncn=1
    expect(item2.authorizationStatus).toBe('not_applicable');

    // 1. Initial read before GL postings: unposted status, 12 monthly rows, exact 05-1 + 05-2 + checklist totals
    const initial = await o.query<HrPayrollPitAnnualReconcileResult>(
      o.admin,
      'hr.payroll.pit_annual.reconcile',
      { taxYear: 2026 },
    );
    const expectedEmployeePit = money(feb.totals.pit).plus(money(mar.totals.pit));
    expect(initial.taxYear).toBe(2026);
    expect(initial.glAvailable).toBe(true);
    expect(initial.glWarning).toBeNull();
    expect(initial.months).toHaveLength(12);
    expect(money(initial.employeePitTotal).equals(expectedEmployeePit)).toBe(true);
    expect(initial.contractorPitTotal).toBe('500000');
    expect(
      money(initial.expectedTotalPit).equals(expectedEmployeePit.plus(money('500000'))),
    ).toBe(true);
    expect(initial.gl3335AnnualCredit).toBe('0');
    expect(initial.status).toBe('unposted');
    expect(initial.checklist).toEqual({
      total: 2,
      eligible: 1,
      authorized: 1,
      pendingAuth: 0,
      declined: 0,
      missing03Tncn: 1,
      erasedCount: 0,
    });

    const febRow = initial.months.find((m) => m.month === '2026-02')!;
    const marRow = initial.months.find((m) => m.month === '2026-03')!;
    expect(febRow.frozenRunCount).toBe(1);
    expect(febRow.contractorPit).toBe('0');
    expect(febRow.status).toBe('unposted');
    expect(marRow.frozenRunCount).toBe(1);
    expect(marRow.contractorPit).toBe('500000');
    expect(money(marRow.expectedPit).equals(money(mar.totals.pit).plus('500000'))).toBe(true);
    expect(marRow.status).toBe('unposted');

    // 2. RBAC & isolation checks
    await expect(
      o.query(o.member, 'hr.payroll.pit_annual.reconcile', { taxYear: 2026 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.viewer, 'hr.payroll.pit_annual.reconcile', { taxYear: 2026 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.member, 'hr.payroll.pit_annual.ai_audit', {
        taxYear: 2026,
        legalEntityId: initial.legalEntityId,
        outcome: 'off',
        language: 'vi',
        mismatchMonths: 0,
        unpostedMonths: 0,
        missing03Tncn: 0,
        pendingAuth: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const otherEntities = await otherOrg.query<Array<{ id: string }>>(
      otherOrg.owner,
      'kernel.legal_entity.list',
      {},
    );
    await expect(
      o.query(o.admin, 'hr.payroll.pit_annual.reconcile', {
        taxYear: 2026,
        legalEntityId: otherEntities[0]!.id,
      }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    // Narrow le_scope check via ludy_tenant RLS/ctx_le_scope
    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh S25A',
      kind: 'branch',
      taxCode: null,
      parentId: initial.legalEntityId,
    });
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branch.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(
        pitAnnualReconcileQuery.handler(
          {
            trx,
            orgId: o.orgId,
            actor: asUser(o.admin),
            role: 'admin',
            query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
            reviserOf: () => null,
            agent: null,
            memberVy: null,
            installed: () => false,
          } as unknown as Parameters<typeof pitAnnualReconcileQuery.handler>[0],
          { taxYear: 2026, legalEntityId: initial.legalEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    // 3. Post payroll runs + contractor payouts to GL 3335 -> annualDelta === '0', status === 'partial_payment'
    setMapStatus('confirmed');
    const postFeb = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_posting.record',
      input: { runId: feb.runId },
    });
    await approveProposal(o, postFeb.proposalId);
    const postMar = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_posting.record',
      input: { runId: mar.runId },
    });
    await approveProposal(o, postMar.proposalId);
    const postContractor = await o.exec<HrContractorPostingResult>(
      o.admin,
      'hr.contractor.posting.submit',
      {
        payoutMonth: '2026-03',
        payableAccount: '1121',
        postingDate: '2026-03-31',
      },
    );
    await approveProposal(o, postContractor.proposalId);

    const posted = await o.query<HrPayrollPitAnnualReconcileResult>(
      o.admin,
      'hr.payroll.pit_annual.reconcile',
      { taxYear: 2026 },
    );
    expect(posted.annualDelta).toBe('0');
    expect(posted.status).toBe('partial_payment');
    expect(money(posted.gl3335AnnualCredit).equals(money(posted.expectedTotalPit))).toBe(true);
    expect(money(posted.unpaidRemaining).equals(money(posted.expectedTotalPit))).toBe(true);
    expect(posted.months.find((m) => m.month === '2026-02')?.delta).toBe('0');
    expect(posted.months.find((m) => m.month === '2026-03')?.delta).toBe('0');

    // 4. Remit PIT for Feb + Mar payroll runs + contractor 500k via manual payment entry -> status === 'matched'
    const payFebPit = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_payment.record',
      input: {
        runId: feb.runId,
        kind: 'tax',
        type: 'bank_debit',
        date: '2026-03-10',
        cashAccount: '1121',
      },
    });
    await approveProposal(o, payFebPit.proposalId);
    const payMarPit = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_payment.record',
      input: {
        runId: mar.runId,
        kind: 'tax',
        type: 'bank_debit',
        date: '2026-03-31',
        cashAccount: '1121',
      },
    });
    await approveProposal(o, payMarPit.proposalId);
    const payContractorPitReq = await o.exec<{ proposalId: string }>(
      o.admin,
      'kernel.proposal.request',
      {
        command: 'finance.journal_voucher.record',
        input: {
          date: '2026-03-31',
          description: 'Nộp thuế TNCN CTV tháng 3/2026',
          lines: [
            { account: '3335', debit: '500000', credit: '0' },
            { account: '1121', debit: '0', credit: '500000' },
          ],
        },
      },
    );
    await approveProposal(o, payContractorPitReq.proposalId);

    const matched = await o.query<HrPayrollPitAnnualReconcileResult>(
      o.admin,
      'hr.payroll.pit_annual.reconcile',
      { taxYear: 2026 },
    );
    expect(matched.annualDelta).toBe('0');
    expect(matched.unpaidRemaining).toBe('0');
    expect(matched.status).toBe('matched');
    expect(matched.months.find((m) => m.month === '2026-03')?.status).toBe('matched');

    // 5. Ly AI annual settlement audit: AI-off fallback + metered zero-PII AI-on + clean audit row
    const ports: HrPayrollPitAnnualAiPorts = {
      readSource: (inp) =>
        o.query<HrPayrollPitAnnualReconcileResult>(
          o.admin,
          'hr.payroll.pit_annual.reconcile',
          inp,
        ),
      recordAudit: (inp) => o.exec(o.admin, 'hr.payroll.pit_annual.ai_audit', inp),
      isAiStopped: async () => false,
    };

    const offExplain: HrPayrollPitAnnualExplainResult = await explainHrPayrollPitAnnualWithLy(
      hrPayrollPitAnnualAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { taxYear: 2026, lang: 'vi', withAi: false },
    );
    expect(offExplain.ai).toBe('off');
    expect(offExplain.tainted).toBe(true);
    expect(offExplain.summary).not.toMatch(/[\u2013\u2014]/);

    let capturedPrompt = '';
    const onExplain = await explainHrPayrollPitAnnualWithLy(
      hrPayrollPitAnnualAi(
        {
          hrPayrollPitAnnualExplain: async (promptIn) => {
            const res = await metered('hr.payroll_pit_annual_explain', async () => {
              capturedPrompt = JSON.stringify(promptIn);
              return {
                status: 'used' as const,
                summary: `Năm 2026: tổng thuế TNCN dự kiến ${money(matched.expectedTotalPit).toFixed(0)} đồng đã khớp và nộp đủ trên TK 3335.`,
                highlights: ['Còn 1 hồ sơ thiếu chứng từ 03/TNCN.'],
                nextActions: ['Cấp 1 chứng từ 03/TNCN còn thiếu cho nhân sự chưa ủy quyền.'],
                deterministic: {
                  summary: offExplain.deterministicSummary,
                  highlights: [],
                  nextActions: [],
                  usedAi: false as const,
                },
                usedAi: true,
                ai: { ok: true, reason: 'ok' as const },
                usage: { inputTokens: 90, outputTokens: 25 },
              };
            });
            const { usage: _usage, ...outcome } = res;
            return outcome;
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { taxYear: 2026, lang: 'vi', withAi: true },
      { admit: async () => {}, record: async () => {} },
    );
    expect(onExplain.ai).toBe('used');
    expect(capturedPrompt).not.toContain('Nguyễn Văn Bí Mật');
    expect(capturedPrompt).not.toContain('Trần Thị Riêng Tư');
    expect(capturedPrompt).not.toContain('Phạm Cộng Tác Viên');
    expect(capturedPrompt).not.toContain('079091000888');
    expect(capturedPrompt).not.toContain('8123456999');
    expect(capturedPrompt).not.toContain('Bi Mat 25A');
    expect(capturedPrompt).not.toContain(matched.legalEntityId);

    const auditRows = await adminPool.query<{
      command: string;
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT command, outcome, detail
       FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command IN ('hr.payroll.pit_annual.ai_audit', 'hr.payroll.pit_annual.reconcile') AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(auditRows.rows)).not.toContain('Nguyễn Văn Bí Mật');
    expect(JSON.stringify(auditRows.rows)).not.toContain('Phạm Cộng Tác Viên');

    // 6. Finance module disabled fallback -> glAvailable=false, glWarning non-null, never 500
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1`,
      [o.orgId],
    );
    const finOff = await o.query<HrPayrollPitAnnualReconcileResult>(
      o.admin,
      'hr.payroll.pit_annual.reconcile',
      { taxYear: 2026 },
    );
    expect(finOff.glAvailable).toBe(false);
    expect(finOff.glWarning).toBeTruthy();
    expect(finOff.gl3335AnnualCredit).toBe('0');
    expect(finOff.status).toBe('unposted');

    // 7. Annual period NOT_FOUND falls back cleanly to 12 monthly GL ledgers with glAvailable=true, glWarning=null
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      const fallbackRes = await pitAnnualReconcileQuery.handler(
        {
          trx,
          orgId: o.orgId,
          actor: asUser(o.admin),
          role: 'admin',
          installed: (mod: string) => mod === 'finance',
          query: async (_name: string, qInput: { period: string }) => {
            if (qInput.period === '2026') {
              throw new DomainError('NOT_FOUND', 404, 'Năm tài chính chưa thiết lập');
            }
            const credit = qInput.period === '2026-03' ? '500000' : '0';
            return {
              status: 'ok' as const,
              value: {
                trialBalance: {
                  rows: [
                    {
                      accountCode: '3335',
                      accountName: 'Thuế TNCN',
                      parentCode: '333',
                      level: 2,
                      openingDebit: '0',
                      openingCredit: '0',
                      debit: credit,
                      credit,
                      closingDebit: '0',
                      closingCredit: '0',
                    },
                  ],
                },
              },
            };
          },
          reviserOf: () => null,
          agent: null,
          memberVy: null,
        } as unknown as Parameters<typeof pitAnnualReconcileQuery.handler>[0],
        { taxYear: 2026, legalEntityId: matched.legalEntityId },
      );
      expect(fallbackRes.glAvailable).toBe(true);
      expect(fallbackRes.glWarning).toBeNull();
      expect(fallbackRes.gl3335AnnualCredit).toBe('500000');
      expect(fallbackRes.gl3335AnnualDebit).toBe('500000');
    });

    // 8. Large (>15 digit) amounts that trigger PayrollPromptLeakError degrade gracefully to ai='error' without 500
    const largeRes = await explainHrPayrollPitAnnualWithLy(
      hrPayrollPitAnnualAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      {
        readSource: async () => ({
          ...matched,
          expectedTotalPit: '1000000000000000',
        }),
        recordAudit: (inp) => o.exec(o.admin, 'hr.payroll.pit_annual.ai_audit', inp),
        isAiStopped: async () => false,
      },
      rt,
      o.orgId,
      asUser(o.admin),
      { taxYear: 2026, lang: 'vi', withAi: false },
    );
    expect(largeRes.ai).toBe('error');
    expect(largeRes.summary).toContain('2026');
  });
});
