// SPDX-License-Identifier: AGPL-3.0-only
// Stage 26 S26-1 PostgreSQL 17 DB integration tests (#8608):
// BHXH C12-TS fund-by-fund reconciliation (3383/3384/3385-3386/3382) for TT99 vs TT133,
// GL posting + insurance & union remittance, C12 variance tie-out, D02-LT + TK1-TS readiness,
// RBAC/org/le_scope isolation, Finance-off fallback, zero-PII metered Ly AI, and >15-digit degradation.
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
  HrC12SaveResult,
  HrPayrollBhxhReconcileExplainResult,
  HrPayrollBhxhReconcileResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { PAYROLL_POSTING_MAPS, PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { bhxhReconcileReadQuery, hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  explainHrPayrollBhxhReconcileWithLy,
  hrPayrollBhxhReconcileAi,
  type HrPayrollBhxhReconcileAiPorts,
} from '../src/hr-bhxh-reconcile-ai.ts';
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

suite('HR Stage 26 S26-1 BHXH C12-TS fund-by-fund reconciliation & Ly explainer (#8608)', () => {
  const dbName = `ludy_test_hr26a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(regime: 'tt133' | 'tt99' = 'tt99') {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr26a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr26a.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 26A');
    const admin = await person('admin', 'Quản Trị Nhân Sự 26A');
    const member = await person('member', 'Nhân Viên 26A');
    const viewer = await person('viewer', 'Người Xem 26A');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty S26A Bi Mat ${tag}`);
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
    return { runId: run.runId, totals: sheet.totals, lines: sheet.lines };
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

  it('reconciles TT99 3383/3384/3386/3382, C12 variance, D02-LT & TK1-TS readiness, enforces RBAC/le_scope, and runs zero-PII Ly AI', async () => {
    const o = await setupOrg('tt99');
    const otherOrg = await setupOrg('tt99');

    // Employee 1: active since 2026-02 with sealed BHXH number
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Văn Bí Mật 26A',
      identityNumber: '079091000888',
      insuranceNumber: '8899001122',
      accountNumber: '19008888777766',
      bankCode: 'VCB',
      employment: {
        effectiveFrom: '2026-02-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
        payFunction: 'admin',
      },
    });
    await approveMonthRun(o, '2026-02');

    // Employee 2: new hire in 2026-03 WITHOUT BHXH number -> D02-LT increase + TK1-TS missingInsuranceCount=1
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Thị Thiếu Sổ 26A',
      employment: {
        effectiveFrom: '2026-03-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '15000000',
        payFunction: 'sales',
      },
    });
    const mar = await approveMonthRun(o, '2026-03');

    // Empty month (2026-01) works gracefully without 500
    const emptyJan = await o.query<HrPayrollBhxhReconcileResult>(
      o.admin,
      'hr.payroll.bhxh_reconcile.read',
      { month: '2026-01' },
    );
    expect(emptyJan.approvedRunCount).toBe(0);
    expect(emptyJan.funds.every((f) => f.status === 'not_due')).toBe(true);

    // 1. Initial read in 2026-03 before GL posting & C12 upload
    const initial = await o.query<HrPayrollBhxhReconcileResult>(
      o.admin,
      'hr.payroll.bhxh_reconcile.read',
      { month: '2026-03' },
    );
    expect(initial.regime).toBe('tt99');
    expect(initial.glAvailable).toBe(true);
    expect(initial.glWarning).toBeNull();
    expect(initial.approvedRunCount).toBe(1);
    expect(initial.funds.map((f) => f.accountCode)).toEqual(['3383', '3384', '3386', '3382']);
    expect(initial.funds.every((f) => f.status === 'unposted')).toBe(true);
    expect(
      money(initial.payrollEmployeeTotal)
        .plus(initial.payrollEmployerTotal)
        .equals(money(initial.c12.payrollBhxhTotal)),
    ).toBe(true);
    expect(
      money(initial.c12.payrollBhxhTotal)
        .plus(initial.payrollUnionFeeTotal)
        .equals(money(initial.payrollTotalInsurance)),
    ).toBe(true);
    expect(initial.c12.imported).toBe(false);
    expect(initial.c12.diffTotal).toBe('0');
    expect(initial.movements.d02Increase).toBe(1);
    expect(initial.movements.d02Total).toBeGreaterThanOrEqual(1);
    expect(initial.tk1ts).toEqual({
      activeEmployeeCount: 2,
      withInsuranceCount: 1,
      missingInsuranceCount: 1,
      erasedCount: 0,
    });

    // 2. RBAC, cross-org 404, and narrow le_scope 403
    await expect(
      o.query(o.member, 'hr.payroll.bhxh_reconcile.read', { month: '2026-03' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.viewer, 'hr.payroll.bhxh_reconcile.read', { month: '2026-03' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.member, 'hr.payroll.bhxh_reconcile.ai_audit', {
        month: '2026-03',
        legalEntityId: initial.legalEntityId,
        regime: 'tt99',
        outcome: 'off',
        language: 'vi',
        mismatchCount: 0,
        unpostedCount: 0,
        c12Imported: false,
        missingInsuranceCount: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const otherEntities = await otherOrg.query<Array<{ id: string }>>(
      otherOrg.owner,
      'kernel.legal_entity.list',
      {},
    );
    await expect(
      o.query(o.admin, 'hr.payroll.bhxh_reconcile.read', {
        month: '2026-03',
        legalEntityId: otherEntities[0]!.id,
      }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh S26A',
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
        bhxhReconcileReadQuery.handler(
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
          } as unknown as Parameters<typeof bhxhReconcileReadQuery.handler>[0],
          { month: '2026-03', legalEntityId: initial.legalEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    // 3. Post payroll to GL -> all 4 funds become `partial_payment` with delta = '0'
    setMapStatus('confirmed');
    const postMar = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_posting.record',
      input: { runId: mar.runId },
    });
    await approveProposal(o, postMar.proposalId);

    const posted = await o.query<HrPayrollBhxhReconcileResult>(
      o.admin,
      'hr.payroll.bhxh_reconcile.read',
      { month: '2026-03' },
    );
    expect(posted.funds.every((f) => f.delta === '0' && f.status === 'partial_payment')).toBe(true);

    // 4. Remit insurance (3383/3384/3386) -> matched, while 3382 stays partial_payment; then remit union (3382) -> all matched
    const payIns = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_payment.record',
      input: {
        runId: mar.runId,
        kind: 'insurance',
        type: 'bank_debit',
        date: '2026-03-31',
        cashAccount: '112',
      },
    });
    await approveProposal(o, payIns.proposalId);

    const afterInsPay = await o.query<HrPayrollBhxhReconcileResult>(
      o.admin,
      'hr.payroll.bhxh_reconcile.read',
      { month: '2026-03' },
    );
    expect(afterInsPay.funds.find((f) => f.accountCode === '3383')?.status).toBe('matched');
    expect(afterInsPay.funds.find((f) => f.accountCode === '3384')?.status).toBe('matched');
    expect(afterInsPay.funds.find((f) => f.accountCode === '3386')?.status).toBe('matched');
    expect(afterInsPay.funds.find((f) => f.accountCode === '3382')?.status).toBe('partial_payment');

    const payUnion = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_payment.record',
      input: {
        runId: mar.runId,
        kind: 'union',
        type: 'bank_debit',
        date: '2026-03-31',
        cashAccount: '112',
      },
    });
    await approveProposal(o, payUnion.proposalId);

    // 5. Upload & confirm C12 CSV with 1 matched row + 1 mismatched row (100k diff) -> c12 variance tie-out
    const line1 = mar.lines.find((l) => l.employeeName.includes('Bí Mật'))!;
    const line2 = mar.lines.find((l) => l.employeeName.includes('Thiếu Sổ'))!;
    const line2ErPlus100k = money(line2.figures!.employerInsurance).plus('100000').toFixed(0);
    const csvText = [
      'Họ và tên,Mức đóng,NLĐ đóng,Đơn vị đóng',
      `${line1.employeeName},20000000,${money(line1.figures!.employeeInsurance).toFixed(0)},${money(line1.figures!.employerInsurance).toFixed(0)}`,
      `${line2.employeeName},15000000,${money(line2.figures!.employeeInsurance).toFixed(0)},${line2ErPlus100k}`,
    ].join('\n');

    const c12Saved = await o.exec<HrC12SaveResult>(o.admin, 'hr.declaration.c12.save', {
      periodMonth: '2026-03',
      fileType: 'csv',
      fileName: 'c12-2026-03.csv',
      csvText,
    });
    await o.exec(o.admin, 'hr.declaration.c12.confirm', { reconcileId: c12Saved.reconcile.id });

    const fullMatched = await o.query<HrPayrollBhxhReconcileResult>(
      o.admin,
      'hr.payroll.bhxh_reconcile.read',
      { month: '2026-03' },
    );
    expect(fullMatched.funds.every((f) => f.status === 'matched' && f.unpaidRemaining === '0')).toBe(
      true,
    );
    expect(fullMatched.c12.imported).toBe(true);
    expect(fullMatched.c12.reconcileId).toBe(c12Saved.reconcile.id);
    expect(fullMatched.c12.status).toBe('confirmed');
    expect(money(fullMatched.c12.diffTotal).equals(money('100000'))).toBe(true);
    expect(fullMatched.c12.diffCount).toBe(1);
    expect(fullMatched.c12.missingCount).toBe(0);
    expect(fullMatched.c12.extraCount).toBe(0);

    // 6. Ly AI explainer: AI-off fallback + metered zero-PII AI-on + clean audit row
    const ports: HrPayrollBhxhReconcileAiPorts = {
      readSource: (inp) =>
        o.query<HrPayrollBhxhReconcileResult>(o.admin, 'hr.payroll.bhxh_reconcile.read', inp),
      recordAudit: (inp) => o.exec(o.admin, 'hr.payroll.bhxh_reconcile.ai_audit', inp),
      isAiStopped: async () => false,
    };

    const offExplain: HrPayrollBhxhReconcileExplainResult = await explainHrPayrollBhxhReconcileWithLy(
      hrPayrollBhxhReconcileAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-03', lang: 'vi', withAi: false },
    );
    expect(offExplain.ai).toBe('off');
    expect(offExplain.tainted).toBe(true);
    expect(offExplain.summary).not.toMatch(/[\u2013\u2014]/);

    let capturedPrompt = '';
    const onExplain = await explainHrPayrollBhxhReconcileWithLy(
      hrPayrollBhxhReconcileAi(
        {
          hrPayrollBhxhReconcileExplain: async (promptIn) => {
            const res = await metered('hr.payroll_bhxh_reconcile_explain', async () => {
              capturedPrompt = JSON.stringify(promptIn);
              return {
                status: 'used' as const,
                summary: `Tháng 2026-03 (TT99): tổng nghĩa vụ bảo hiểm và KPCĐ: ${money(fullMatched.payrollTotalInsurance).toFixed(0)} đồng đã khớp sổ cái.`,
                highlights: [
                  `C12: ${money(fullMatched.c12.c12Total).toFixed(0)} đồng, chênh lệch: +${money(fullMatched.c12.diffTotal).toFixed(0)} đồng.`,
                ],
                nextActions: ['TK1-TS: bổ sung mã số BHXH cho 1 nhân sự còn thiếu.'],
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
      { month: '2026-03', lang: 'vi', withAi: true },
      { admit: async () => {}, record: async () => {} },
    );
    expect(onExplain.ai).toBe('used');
    expect(capturedPrompt).not.toContain('Nguyễn Văn Bí Mật');
    expect(capturedPrompt).not.toContain('Trần Thị Thiếu Sổ');
    expect(capturedPrompt).not.toContain('079091000888');
    expect(capturedPrompt).not.toContain('8899001122');
    expect(capturedPrompt).not.toContain('Bi Mat 26A');
    expect(capturedPrompt).not.toContain(fullMatched.legalEntityId);
    expect(capturedPrompt).not.toContain(c12Saved.reconcile.id);

    const auditRows = await adminPool.query<{
      command: string;
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT command, outcome, detail
       FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command IN ('hr.payroll.bhxh_reconcile.ai_audit', 'hr.payroll.bhxh_reconcile.read') AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(auditRows.rows)).not.toContain('Nguyễn Văn Bí Mật');
    expect(JSON.stringify(auditRows.rows)).not.toContain('8899001122');

    // 7. Finance module disabled fallback -> glAvailable=false, glWarning non-null, never 500
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1`,
      [o.orgId],
    );
    const finOff = await o.query<HrPayrollBhxhReconcileResult>(
      o.admin,
      'hr.payroll.bhxh_reconcile.read',
      { month: '2026-03' },
    );
    expect(finOff.glAvailable).toBe(false);
    expect(finOff.glWarning).toBeTruthy();
    expect(finOff.funds.every((f) => f.glCredit === '0' && f.status === 'unposted')).toBe(true);

    // 8. Large (>15 digit) amounts triggering PayrollPromptLeakError degrade cleanly to ai='error' without TDZ/500
    const largeRes = await explainHrPayrollBhxhReconcileWithLy(
      hrPayrollBhxhReconcileAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      {
        readSource: async () => ({
          ...fullMatched,
          payrollTotalInsurance: '1000000000000000',
        }),
        recordAudit: (inp) => o.exec(o.admin, 'hr.payroll.bhxh_reconcile.ai_audit', inp),
        isAiStopped: async () => false,
      },
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-03', lang: 'vi', withAi: false },
    );
    expect(largeRes.ai).toBe('error');
    expect(largeRes.summary).toContain('2026-03');
  });

  it('uses account 3385 (not 3386) for TT133 entities', async () => {
    const o = await setupOrg('tt133');
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Lê Văn TT133 26A',
      employment: {
        effectiveFrom: '2026-03-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
        payFunction: 'admin',
      },
    });
    await approveMonthRun(o, '2026-03');

    const res = await o.query<HrPayrollBhxhReconcileResult>(
      o.admin,
      'hr.payroll.bhxh_reconcile.read',
      { month: '2026-03' },
    );
    expect(res.regime).toBe('tt133');
    expect(res.funds.map((f) => f.accountCode)).toEqual(['3383', '3384', '3385', '3382']);
  });
});
