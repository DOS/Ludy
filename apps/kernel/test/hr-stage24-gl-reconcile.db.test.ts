// SPDX-License-Identifier: AGPL-3.0-only
// Stage 24 S24-1 PostgreSQL 17 DB integration tests (#8527):
// Payroll-to-GL Reconciliation (334/338x/3335/141), 05/KK-TNCN <-> 3335 PIT tie-out,
// and metered zero-PII Ly variance explanation (`hr.payroll.gl_reconcile.read`,
// `hr.payroll.gl_reconcile.ai_audit`, `explainHrPayrollGlReconcileWithLy`).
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
  HrPayrollGlReconcileExplainResult,
  HrPayrollGlReconcileResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { PAYROLL_POSTING_MAPS, PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries, readPayrollGlReconcile } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  explainHrPayrollGlReconcileWithLy,
  hrPayrollGlReconcileAi,
  type HrPayrollGlReconcileAiPorts,
} from '../src/hr-payroll-gl-reconcile-ai.ts';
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

suite('HR Stage 24 S24-1 Payroll-to-GL reconciliation & Ly explainer (#8527)', () => {
  const dbName = `ludy_test_hr24a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(regime: 'tt133' | 'tt99' = 'tt133') {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr24a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr24a.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 24A');
    const admin = await person('admin', 'Quản Trị Nhân Sự 24A');
    const member = await person('member', 'Nhân Viên 24A');
    const viewer = await person('viewer', 'Người Xem 24A');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty S24A Bi Mat ${tag}`);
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

  async function addSeedTeam(o: Awaited<ReturnType<typeof setupOrg>>) {
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Văn Bí Mật 24A',
      identityNumber: '079091000777',
      accountNumber: '19007777666655',
      bankCode: 'VCB',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '30000000',
        payFunction: 'admin',
      },
    });
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Thị Riêng Tư 24A',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
        payFunction: 'sales',
      },
    });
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

  async function approveProposal(o: Awaited<ReturnType<typeof setupOrg>>, proposalId: string, user = o.owner) {
    const detail = await o.query<{ revision: number }>(user, 'kernel.inbox.get', { id: proposalId });
    return o.exec<{ voucherId: string; journalEntryId: string; code: string }>(
      user,
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      asMfa(user),
    );
  }

  it('supports TT133 commentary read without 409, reconciles posting + net_pay payment + Q1 05/KK-TNCN, enforces RBAC/org/le_scope, and runs zero-PII Ly AI', async () => {
    const o = await setupOrg('tt133');
    const otherOrg = await setupOrg('tt133');
    await addSeedTeam(o);

    const feb = await approveMonthRun(o, '2026-02');
    const mar = await approveMonthRun(o, '2026-03');

    // 1. Works cleanly out of the box even while TT133 #2535 account map is `commentary` (never throws 409!)
    setMapStatus('commentary');
    const initial = await o.exec<HrPayrollGlReconcileResult>(
      o.admin,
      'hr.payroll.gl_reconcile.read',
      { month: '2026-03' },
    );
    expect(initial.regime).toBe('tt133');
    expect(initial.mapStatus).toBe('commentary');
    expect(initial.glAvailable).toBe(true);
    expect(initial.frozenRunCount).toBe(1);
    expect(initial.accounts.map((a) => a.accountCode)).toEqual([
      '334',
      '3383',
      '3384',
      '3385',
      '3382',
      '3335',
      '141',
    ]);
    const row334Initial = initial.accounts.find((a) => a.accountCode === '334')!;
    expect(money(row334Initial.expectedAccrued).equals(money(mar.totals.net))).toBe(true);
    expect(row334Initial.glPeriodCredit).toBe('0');
    expect(row334Initial.status).toBe('unposted');
    expect(initial.pitTieOut.quarter).toBe('2026-Q1');
    expect(
      money(initial.pitTieOut.quarterExpectedPit).equals(
        money(feb.totals.pit).plus(money(mar.totals.pit)),
      ),
    ).toBe(true);
    expect(initial.pitTieOut.frozenMonthsInQuarter).toEqual(['2026-02', '2026-03']);
    expect(initial.pitTieOut.status).toBe('unposted');

    // 2. RBAC: member and viewer get 403 FORBIDDEN; cross-org entity gets 404; narrow le_scope gets 403
    await expect(
      o.exec(o.member, 'hr.payroll.gl_reconcile.read', { month: '2026-03' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.payroll.gl_reconcile.read', { month: '2026-03' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.member, 'hr.payroll.gl_reconcile.ai_audit', {
        month: '2026-03',
        legalEntityId: initial.legalEntityId,
        regime: 'tt133',
        outcome: 'off',
        language: 'vi',
        mismatchCount: 0,
        unpostedCount: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const otherEntities = await otherOrg.query<Array<{ id: string }>>(
      otherOrg.owner,
      'kernel.legal_entity.list',
      {},
    );
    await expect(
      o.exec(o.admin, 'hr.payroll.gl_reconcile.read', {
        month: '2026-03',
        legalEntityId: otherEntities[0]!.id,
      }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    // Narrow le_scope check via ludy_tenant RLS/ctx_le_scope
    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh S24A',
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
        readPayrollGlReconcile.handler(
          {
            trx,
            orgId: o.orgId,
            actor: asUser(o.admin),
            role: 'admin',
            commandId: randomUUID(),
            proposalId: null,
            now: new Date(),
            build: 'test',
            emit: async () => randomUUID(),
            activity: async () => {},
            audit: () => {},
            permissionEntity: () => {},
            seal: async () => '',
            subjectHash: async () => '',
            purposeHash: async () => '',
            query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
            run: async () => ({}),
            tryRun: async () => ({ status: 'refused' as const, refusal: {} as never }),
            reviserOf: () => null,
            agent: null,
            memberVy: null,
            installed: () => false,
            command: () => null,
            open: async () => ({ erased: true as const }),
            openMany: async () => [],
            numbering: {
              allocate: async () => ({ periodKey: '2026', number: 1, allocationId: randomUUID() }),
              void: async () => ({ voidId: randomUUID() }),
            },
          } as unknown as Parameters<typeof readPayrollGlReconcile.handler>[0],
          { month: '2026-03', legalEntityId: initial.legalEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    // 3. Pending posting proposal shows up in `proposals.pendingPostingCount`, then approving transitions GL to `partial_payment`
    setMapStatus('confirmed');
    const postFebReq = await o.exec<{ proposalId: string }>(
      o.admin,
      'kernel.proposal.request',
      { command: 'finance.payroll_posting.record', input: { runId: feb.runId } },
    );
    await approveProposal(o, postFebReq.proposalId);

    const postMarReq = await o.exec<{ proposalId: string }>(
      o.admin,
      'kernel.proposal.request',
      { command: 'finance.payroll_posting.record', input: { runId: mar.runId } },
    );

    const withPending = await o.exec<HrPayrollGlReconcileResult>(
      o.admin,
      'hr.payroll.gl_reconcile.read',
      { month: '2026-03' },
    );
    expect(withPending.proposals.pendingPostingCount).toBe(1);
    expect(withPending.proposals.latestPendingPostingProposalId).toBe(postMarReq.proposalId);

    await approveProposal(o, postMarReq.proposalId);

    const postedMar = await o.exec<HrPayrollGlReconcileResult>(
      o.admin,
      'hr.payroll.gl_reconcile.read',
      { month: '2026-03' },
    );
    expect(postedMar.proposals.pendingPostingCount).toBe(0);
    expect(postedMar.proposals.approvedPostingCount).toBe(1);
    expect(postedMar.totals.accrualDelta).toBe('0');
    const row334Posted = postedMar.accounts.find((a) => a.accountCode === '334')!;
    expect(row334Posted.accrualDelta).toBe('0');
    expect(row334Posted.status).toBe('partial_payment');
    expect(money(row334Posted.unpaidRemaining).equals(money(mar.totals.net))).toBe(true);
    // Both Feb + Mar posted -> Q1 05/KK-TNCN <-> 3335 ties out cleanly!
    expect(postedMar.pitTieOut.quarterDelta).toBe('0');
    expect(postedMar.pitTieOut.status).toBe('matched');

    // 4. Record `net_pay` payment voucher for March -> account 334 becomes `matched` with 0 unpaid!
    const payNetReq = await o.exec<{ proposalId: string }>(
      o.admin,
      'kernel.proposal.request',
      {
        command: 'finance.payroll_payment.record',
        input: {
          runId: mar.runId,
          kind: 'net_pay',
          type: 'bank_debit',
          date: '2026-03-31',
          cashAccount: '1121',
        },
      },
    );
    await approveProposal(o, payNetReq.proposalId);

    const paidNetMar = await o.exec<HrPayrollGlReconcileResult>(
      o.admin,
      'hr.payroll.gl_reconcile.read',
      { month: '2026-03' },
    );
    const row334Paid = paidNetMar.accounts.find((a) => a.accountCode === '334')!;
    expect(row334Paid.status).toBe('matched');
    expect(row334Paid.unpaidRemaining).toBe('0');

    // 5. Ly AI variance explainer: AI-off fallback + metered zero-PII AI-on + clean audit row
    const ports: HrPayrollGlReconcileAiPorts = {
      readSource: (inp) => o.exec<HrPayrollGlReconcileResult>(o.admin, 'hr.payroll.gl_reconcile.read', inp),
      recordAudit: (inp) => o.exec(o.admin, 'hr.payroll.gl_reconcile.ai_audit', inp),
      isAiStopped: async () => false,
    };

    const offExplain: HrPayrollGlReconcileExplainResult = await explainHrPayrollGlReconcileWithLy(
      hrPayrollGlReconcileAi(null, new DraftBudget({ perUserPerMinute: 20 })),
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
    const onExplain = await explainHrPayrollGlReconcileWithLy(
      hrPayrollGlReconcileAi(
        {
          hrPayrollGlReconcileExplain: async (promptIn) => {
            const res = await metered('hr.payroll_gl_reconcile_explain', async () => {
              capturedPrompt = JSON.stringify(promptIn);
              return {
                status: 'used' as const,
                summary: `Tháng 2026-03 (TT133): TK 334 đã khớp với tổng phát sinh ${money(paidNetMar.totals.expectedAccrued).toFixed(0)} đồng.`,
                highlights: [
                  `Đối chiếu 05/KK-TNCN quý 2026-Q1 với TK 3335 đạt chênh lệch 0 đồng.`,
                ],
                nextActions: ['Kế toán rà soát các khoản bảo hiểm còn phải nộp.'],
                deterministic: {
                  summary: offExplain.deterministicSummary,
                  highlights: [],
                  nextActions: [],
                  usedAi: false as const,
                },
                usedAi: true,
                ai: { ok: true, reason: 'ok' as const },
                usage: { inputTokens: 80, outputTokens: 20 },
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
    // Zero employee PII and zero legal entity / org name ever enter the prompt
    expect(capturedPrompt).not.toContain('Nguyễn Văn Bí Mật');
    expect(capturedPrompt).not.toContain('079091000777');
    expect(capturedPrompt).not.toContain('19007777666655');
    expect(capturedPrompt).not.toContain('Bi Mat 24A');
    expect(capturedPrompt).not.toContain(paidNetMar.legalEntityId);

    const auditRows = await adminPool.query<{ command: string; outcome: string; detail: Record<string, unknown> }>(
      `SELECT command, outcome, detail
       FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.payroll.gl_reconcile.ai_audit' AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(auditRows.rows)).not.toContain('Nguyễn Văn Bí Mật');
  });

  it('uses account 3386 (not 3385) for TT99 entities', async () => {
    const o = await setupOrg('tt99');
    await addSeedTeam(o);
    await approveMonthRun(o, '2026-03');

    const res = await o.exec<HrPayrollGlReconcileResult>(
      o.owner,
      'hr.payroll.gl_reconcile.read',
      { month: '2026-03' },
    );
    expect(res.regime).toBe('tt99');
    expect(res.mapStatus).toBe('confirmed');
    expect(res.accounts.map((a) => a.accountCode)).toEqual([
      '334',
      '3383',
      '3384',
      '3386',
      '3382',
      '3335',
      '141',
    ]);
  });
});
