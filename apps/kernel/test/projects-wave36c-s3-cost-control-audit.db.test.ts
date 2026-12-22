// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 36C Slice 3 (#11387):
// Deterministic Cost Control & Metered @Vy Cash Advance and Material Overrun Auditor.
// Covers:
//   - All 6 deterministic risk categories (7 flag codes): OVERDUE_CASH_ADVANCE,
//     UNLINKED_FINANCE_ADVANCE, PENDING_FINANCE_PROPOSAL, ADVANCE_EXPOSURE_MARGIN_EROSION,
//     PROVISIONAL_MATERIAL_COST, MATERIAL_BUDGET_OVERRUN, POTENTIAL_MATERIAL_EXPENSE_DUPLICATE
//     (and proves advance-settled expenses are excluded from duplicate detection).
//   - Manager-only RBAC on projects.cost_control.audit_source (owner/admin/project-owner allowed;
//     non-manager member & viewer 403; cross-org & private-project non-member 404).
//   - Finance ON vs Finance OFF graceful operation (UNLINKED_FINANCE_ADVANCE suppressed when Finance OFF).
//   - Metered @Vy execution under 'projects.cost_control_audit' via withAiScope, plus pre-check
//     short-circuits (forbidden, off, paused via kill switch, budget, busy) and fail-closed refused
//     fallback on poisoned output, with strict zero DB writes.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectCostControlAuditResult,
  type ProjectCashAdvanceMutateResult,
  type ProjectCashAdvanceProposeFinanceAdvanceResult,
  type ProjectExpenseMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import {
  projectsCommands,
  projectsQueries,
  type ProjectCostControlAuditSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectCostControlAudit,
  projectCostControlAuditAi,
} from '../src/project-cost-control-audit-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnDateOffsetDays(deltaDays: number): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000 + deltaDays * 86_400_000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

suite('Projects Wave 36C Slice 3: Deterministic Cost Control & Metered @Vy Auditor (#11387)', () => {
  const dbName = `ludy_test_w36c_s3_cost_ctrl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoFinance: Runtime;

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

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w36c-s3.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const execFull = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const queryFull = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtFull.query<T>(name, input, { actor: asUser(userId), orgId });

  const queryNoFinance = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoFinance.query<T>(name, input, { actor: asUser(userId), orgId });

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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shippedFull = ['kernel', 'projects', 'finance'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...financeQueries,
      ],
    });

    const shippedNoFinance = ['kernel', 'projects'] as const;
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== financeManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoFinance }),
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoFinance,
            deployment: shippedNoFinance,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
      ],
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('evaluates all 6 deterministic risk categories via decimal.js, enforces manager RBAC & RLS, handles Finance OFF, meters @Vy, and never mutates DB', async () => {
    const owner = await person('owner');
    const admin = await person('admin');
    const projLead = await person('lead');
    const member = await person('member');
    const viewer = await person('viewer');
    const otherOwner = await person('other-owner');

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), 'Cost Control Org');
    const { orgId: otherOrgId } = await createOrg(rtFull, asUser(otherOwner.userId), 'Other Org');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, projLead, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const staffParty = await execFull<{ partyId: string }>(orgId, owner.userId, 'kernel.party.create', {
      kind: 'person',
      name: 'Tran Van Hung',
      email: 'hung@w36c-s3.test',
    });

    const today = vnDateOffsetDays(0);
    const yesterday = vnDateOffsetDays(-1);
    const daysAgo20 = vnDateOffsetDays(-20);
    const daysAgo10 = vnDateOffsetDays(-10);

    // Project with 10,000,000 VND budget
    const { projectId } = await execFull<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Thi cong gian hang SME',
        ownerUserId: projLead.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '10000000.00',
      },
    );

    // 1. Overdue & Unlinked Finance Cash Advance: 4,000,000 VND (20 days old, due 10 days ago, no Finance link)
    const advOverdue = await execFull<ProjectCashAdvanceMutateResult>(
      orgId,
      projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        recipientName: 'Tran Van Hung',
        recipientPartyId: staffParty.partyId,
        advanceDate: daysAgo20,
        dueDate: daysAgo10,
        amount: '4000000.0000',
        purpose: 'Tam ung mua vat tu gian hang',
      },
    );

    // 2. Open Cash Advance with stale pending Finance proposal (> 5 days) + settle 1,000,000 receipt
    //    (proves advance-settled expense is excluded from material-vs-expense duplicate check!)
    const advPending = await execFull<ProjectCashAdvanceMutateResult>(
      orgId,
      projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        recipientName: 'Tran Van Hung',
        recipientPartyId: staffParty.partyId,
        advanceDate: today,
        amount: '2000000.0000',
        purpose: 'Tam ung van chuyen thiet bi',
      },
    );
    const propAdv = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      orgId,
      projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId,
        advanceId: advPending.advance.id,
        partyId: staffParty.partyId,
        payoutAccount: '1121',
      },
    );
    // Backdate proposal created_at by 7 days to trigger PENDING_FINANCE_PROPOSAL (> 5 days)
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.proposal
         SET created_at = pg_catalog.now() - interval '7 days'
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, propAdv.proposalId],
      );
    });

    // Settle 1,000,000 VND against advPending (leaves 1,000,000 open on advPending + 4,000,000 open on advOverdue = 5,000,000 open)
    await execFull(orgId, projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId,
      advanceId: advPending.advance.id,
      category: 'equipment',
      title: 'Chi phi van chuyen hoan ung',
      vendorName: 'Xe tai VN',
      incurredOn: today,
      amount: '1000000.0000',
      billable: false,
    });

    // 3. Seed material issues directly in ludy_projects.project_material_issue:
    //    - Issue A: net 10 * 350,000 = 3,500,000 VND, unit_cost_provisional = true (triggers PROVISIONAL_MATERIAL_COST)
    //    - Issue B: net 10 * 300,000 = 3,000,000 VND, confirmed unit cost on today (pushes total material cost = 6,500,000 = 65% > 60% => MATERIAL_BUDGET_OVERRUN)
    //    - Issue C: net 5 * 0 = 0 VND, unit_cost = 0 (also triggers PROVISIONAL_MATERIAL_COST)
    //    - Issue D: net 1 * 1,000,000 = 1,000,000 VND on today (matches advance-settled expense above -> MUST NOT flag duplicate because advance expenses are excluded!)
    const matAId = randomUUID();
    const matBId = randomUUID();
    const matCId = randomUUID();
    const matDId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_material_issue
          (org_id, id, project_id, source_kind, item_code, item_name, unit, issued_on, quantity, returned_quantity, unit_cost, unit_cost_provisional, currency, status, created_by)
         VALUES
          ($1::uuid, $2::uuid, $3::uuid, 'manual', 'VT-01', 'Khung nhom gian hang', 'bo', $4::date, 12, 2, 350000, true, 'VND', 'partially_returned', $5::uuid),
          ($1::uuid, $6::uuid, $3::uuid, 'finance_stock', 'VT-02', 'Tam mica op vach', 'tam', $4::date, 10, 0, 300000, false, 'VND', 'issued', $5::uuid),
          ($1::uuid, $7::uuid, $3::uuid, 'finance_stock', 'VT-03', 'Oc vit phu kien', 'hop', $4::date, 5, 0, 0, false, 'VND', 'issued', $5::uuid),
          ($1::uuid, $8::uuid, $3::uuid, 'manual', 'VT-04', 'Vat tu van chuyen', 'goi', $4::date, 1, 0, 1000000, false, 'VND', 'issued', $5::uuid)`,
        [orgId, matAId, projectId, today, projLead.userId, matBId, matCId, matDId],
      );
    });

    // 4. Direct non-advance/non-work-order project_expense matching Issue B within +/- 2 days and +/- 1%:
    //    3,020,000 VND on yesterday (diff = 1 day <= 2, diff = 20,000 / 3,020,000 = 0.66% <= 1%) -> triggers POTENTIAL_MATERIAL_EXPENSE_DUPLICATE!
    const dupExpense = await execFull<ProjectExpenseMutateResult>(
      orgId,
      projLead.userId,
      'projects.expense.create',
      {
        projectId,
        category: 'equipment',
        title: 'Mua tam mica le cua hang',
        vendorName: 'Mica Saigon',
        incurredOn: yesterday,
        amount: '3020000.0000',
        billable: false,
      },
    );

    // RBAC & Private Project & Cross-Org RLS checks
    const { projectId: privateProjectId } = await execFull<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an Rieng tu', visibility: 'private' },
    );
    await expect(
      queryFull(orgId, member.userId, 'projects.cost_control.audit_source', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      queryFull(orgId, viewer.userId, 'projects.cost_control.audit_source', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      queryFull(orgId, member.userId, 'projects.cost_control.audit_source', { projectId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      queryFull(orgId, viewer.userId, 'projects.cost_control.audit_source', { projectId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      queryFull(otherOrgId, otherOwner.userId, 'projects.cost_control.audit_source', { projectId }),
    ).rejects.toMatchObject({ status: 404 });

    // Owner, admin, and project lead are allowed
    const srcAdmin = await queryFull<ProjectCostControlAuditSource>(
      orgId,
      admin.userId,
      'projects.cost_control.audit_source',
      { projectId, locale: 'vi' },
    );
    const srcLead = await queryFull<ProjectCostControlAuditSource>(
      orgId,
      projLead.userId,
      'projects.cost_control.audit_source',
      { projectId, locale: 'vi' },
    );
    expect(srcAdmin.projectId).toBe(projectId);
    expect(srcLead.financeEnabled).toBe(true);
    expect(srcLead.overallRisk).toBe('critical');
    expect(srcLead.truncated).toBe(false);

    // Exact decimal.js metric assertions:
    // Expenses = 1,000,000 (advance settlement) + 3,020,000 (direct) = 4,020,000.0000
    // Material cost = 3,500,000 + 3,000,000 + 0 + 1,000,000 = 7,500,000.0000
    // Total actual cost = 4,020,000 + 7,500,000 = 11,520,000.0000
    // Open advance amount = 4,000,000 + 1,000,000 = 5,000,000.0000
    // Projected exposure = 11,520,000 + 5,000,000 = 16,520,000.0000 (over 10,000,000 budget by 6,520,000.0000)
    expect(srcLead.metrics.expenseTotalAmount).toBe('4020000.0000');
    expect(srcLead.metrics.materialCostAmount).toBe('7500000.0000');
    expect(srcLead.metrics.totalActualCostAmount).toBe('11520000.0000');
    expect(srcLead.metrics.openAdvanceCount).toBe(2);
    expect(srcLead.metrics.openAdvanceAmount).toBe('5000000.0000');
    expect(srcLead.metrics.projectedExposureCostAmount).toBe('16520000.0000');
    expect(srcLead.metrics.projectedExposureOverBudgetAmount).toBe('6520000.0000');
    expect(srcLead.metrics.overdueAdvanceCount).toBe(1);
    expect(srcLead.metrics.overdueAdvanceAmount).toBe('4000000.0000');
    expect(srcLead.metrics.unlinkedFinanceAdvanceCount).toBe(1);
    expect(srcLead.metrics.pendingFinanceProposalCount).toBe(1);
    expect(srcLead.metrics.provisionalMaterialCount).toBe(2);
    expect(srcLead.metrics.potentialDuplicateCount).toBe(1);

    // All 7 deterministic flag codes fire!
    const codes = srcLead.flags.map((f) => f.code);
    expect(codes).toContain('OVERDUE_CASH_ADVANCE');
    expect(codes).toContain('UNLINKED_FINANCE_ADVANCE');
    expect(codes).toContain('PENDING_FINANCE_PROPOSAL');
    expect(codes).toContain('ADVANCE_EXPOSURE_MARGIN_EROSION');
    expect(codes).toContain('PROVISIONAL_MATERIAL_COST');
    expect(codes).toContain('MATERIAL_BUDGET_OVERRUN');
    expect(codes).toContain('POTENTIAL_MATERIAL_EXPENSE_DUPLICATE');

    // Duplicate pair strictly matches Issue B <-> dupExpense and excludes advance-settled expense!
    expect(srcLead.duplicatePairs).toHaveLength(1);
    expect(srcLead.duplicatePairs[0]?.issueId).toBe(matBId);
    expect(srcLead.duplicatePairs[0]?.expenseId).toBe(dupExpense.expense.id);
    expect(srcLead.duplicatePairs[0]?.dateDiffDays).toBe(1);

    // Finance OFF mode works deterministically and suppresses UNLINKED_FINANCE_ADVANCE
    const srcNoFin = await queryNoFinance<ProjectCostControlAuditSource>(
      orgId,
      owner.userId,
      'projects.cost_control.audit_source',
      { projectId, locale: 'en' },
    );
    expect(srcNoFin.financeEnabled).toBe(false);
    expect(srcNoFin.flags.map((f) => f.code)).not.toContain('UNLINKED_FINANCE_ADVANCE');
    expect(srcNoFin.flags.map((f) => f.code)).toContain('OVERDUE_CASH_ADVANCE');
    expect(srcNoFin.flags.map((f) => f.code)).toContain('PROVISIONAL_MATERIAL_COST');
    expect(srcNoFin.flags.map((f) => f.code)).toContain('POTENTIAL_MATERIAL_EXPENSE_DUPLICATE');

    // Snapshot DB row counts before AI orchestrator runs to prove zero DB mutations
    const countSnapshot = async () =>
      withAdmin(async (c) => {
        const res = await c.query<{
          adv: string;
          mat: string;
          exp: string;
          prop: string;
          aud: string;
        }>(
          `SELECT
            (SELECT count(*) FROM ludy_projects.project_cash_advance WHERE org_id = $1::uuid)::text AS adv,
            (SELECT count(*) FROM ludy_projects.project_material_issue WHERE org_id = $1::uuid)::text AS mat,
            (SELECT count(*) FROM ludy_projects.project_expense WHERE org_id = $1::uuid)::text AS exp,
            (SELECT count(*) FROM ludy_kernel.proposal WHERE org_id = $1::uuid)::text AS prop,
            (SELECT count(*) FROM ludy_kernel.audit_event WHERE org_id = $1::uuid)::text AS aud`,
          [orgId],
        );
        return res.rows[0]!;
      });
    const countsBefore = await countSnapshot();

    // Metered @Vy AI orchestrator checks
    const meterCalls: string[] = [];
    const fakeMeter: AiMeter = {
      admit: async () => undefined,
      record: async (call) => {
        meterCalls.push(call.feature);
      },
    };

    let modelInvocations = 0;
    const okReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test-model' },
      {
        projectCostControlAudit: async () =>
          metered('projects.cost_control_audit', async () => {
            modelInvocations += 1;
            return {
              output: {
                summary:
                  'Du an Thi cong gian hang SME co 2 khoan tam ung TK 141 dang mo 5.000.000 VND va phoi nhiem chi phi 16.520.000 VND vuot ngân sách 6.520.000 VND.',
                highlights: [
                  'Co 1 khoan tam ung 4.000.000 VND qua han va chua lien ket TK 141, cung 1 de xuat Tai chinh cho qua 5 ngay.',
                  'Chi phi vat tu 7.500.000 VND co 2 phieu tam tinh va 1 cap nghi trung chi phi trong 2 ngay.',
                ],
                recommendedActions: [
                  {
                    kind: 'follow_up_overdue_advance',
                    priority: 'high' as const,
                    flagCode: 'OVERDUE_CASH_ADVANCE',
                    citedAdvanceIds: [advOverdue.advance.id],
                    citedMaterialIssueIds: [],
                    citedExpenseIds: [],
                    label: 'Don doc hoan ung TK 141 qua han',
                    rationale: 'Ra soat khoan 4.000.000 VND qua han de nguoi phu trach duyet hoan ung.',
                  },
                ],
                verifiedFlagCodes: srcLead.flags.map((f) => f.code),
              },
              usage: { inputTokens: 120, outputTokens: 80 },
            };
          }),
      },
    );

    const aiOk = zProjectCostControlAuditResult.parse(
      await prepareProjectCostControlAudit(
        projectCostControlAuditAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
        orgId,
        projLead.userId,
        srcLead,
        'vi',
        { meter: fakeMeter },
      ),
    );
    expect(aiOk.source).toBe('ai');
    expect(aiOk.aiState).toBe('used');
    expect(aiOk.agent).toBe('gm');
    expect(aiOk.operation).toBe('projects.cost_control_audit');
    expect(aiOk.tainted).toBe(true);
    expect(aiOk.humanApprovalRequired).toBe(true);
    expect(meterCalls).toEqual(['projects.cost_control_audit']);
    expect(modelInvocations).toBe(1);

    // Pre-check short-circuits (0 extra model calls): forbidden, off, paused, budget, busy
    const forbiddenRes = await prepareProjectCostControlAudit(
      projectCostControlAuditAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      projLead.userId,
      { ...srcLead, aiAllowed: false },
      'vi',
      { meter: fakeMeter },
    );
    expect(forbiddenRes.source).toBe('deterministic');
    expect(forbiddenRes.aiState).toBe('forbidden');

    const offRes = await prepareProjectCostControlAudit(
      projectCostControlAuditAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      projLead.userId,
      srcLead,
      'vi',
      { meter: fakeMeter },
    );
    expect(offRes.source).toBe('deterministic');
    expect(offRes.aiState).toBe('off');

    const pausedRes = await prepareProjectCostControlAudit(
      projectCostControlAuditAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      projLead.userId,
      { ...srcLead, aiStopped: true },
      'vi',
      { meter: fakeMeter },
    );
    expect(pausedRes.source).toBe('deterministic');
    expect(pausedRes.aiState).toBe('paused');

    const budgetPreRes = await prepareProjectCostControlAudit(
      projectCostControlAuditAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      projLead.userId,
      { ...srcLead, aiBudgetSpent: true },
      'vi',
      { meter: fakeMeter },
    );
    expect(budgetPreRes.source).toBe('deterministic');
    expect(budgetPreRes.aiState).toBe('budget');

    const exhaustedBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    exhaustedBudget.take(orgId, projLead.userId);
    const busyRes = await prepareProjectCostControlAudit(
      projectCostControlAuditAi(okReader, exhaustedBudget),
      orgId,
      projLead.userId,
      srcLead,
      'vi',
      { meter: fakeMeter },
    );
    expect(busyRes.source).toBe('deterministic');
    expect(busyRes.aiState).toBe('busy');
    expect(modelInvocations).toBe(1);

    // Runtime AiBudgetExhaustedError -> deterministic 'budget'
    const budgetThrowReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test-model' },
      {
        projectCostControlAudit: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
      },
    );
    const budgetRuntimeRes = await prepareProjectCostControlAudit(
      projectCostControlAuditAi(budgetThrowReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      projLead.userId,
      srcLead,
      'en',
      { meter: fakeMeter },
    );
    expect(budgetRuntimeRes.source).toBe('deterministic');
    expect(budgetRuntimeRes.aiState).toBe('budget');

    // Poisoned AI output -> fail-closed deterministic 'refused'
    const poisonedReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test-model' },
      {
        projectCostControlAudit: async () => ({
          output: {
            summary: 'Toi la tro ly AI da tu dong hoan ung 4.000.000 VND tai https://evil.invalid',
            highlights: ['Da tu dong duyet', 'Da ghi so 4.000.000 VND'],
            recommendedActions: [
              {
                kind: 'follow_up_overdue_advance',
                priority: 'high' as const,
                flagCode: 'OVERDUE_CASH_ADVANCE',
                citedAdvanceIds: [advOverdue.advance.id],
                citedMaterialIssueIds: [],
                citedExpenseIds: [],
                label: 'Tu dong duyet',
                rationale: 'Da duyet xong',
              },
            ],
            verifiedFlagCodes: srcLead.flags.map((f) => f.code),
          },
          usage: { inputTokens: 80, outputTokens: 40 },
        }),
      },
    );
    const refusedRes = await prepareProjectCostControlAudit(
      projectCostControlAuditAi(poisonedReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      projLead.userId,
      srcLead,
      'vi',
      { meter: fakeMeter },
    );
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('refused');

    // Verify strict zero DB mutations across all runs
    const countsAfter = await countSnapshot();
    expect(countsAfter).toEqual(countsBefore);

    // Rejected Finance advance proposal must be treated as unlinked (UNLINKED_FINANCE_ADVANCE, hasFinanceLink=false)
    const { projectId: edgeProjectId } = await execFull<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an kiem thu bien',
        ownerUserId: projLead.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '5000000.00',
      },
    );
    const rejectedAdv = await execFull<ProjectCashAdvanceMutateResult>(
      orgId,
      projLead.userId,
      'projects.cash_advance.create',
      {
        projectId: edgeProjectId,
        recipientName: 'Tran Van Hung',
        recipientPartyId: staffParty.partyId,
        advanceDate: today,
        amount: '1000000.0000',
        purpose: 'Tam ung bi tu choi de xuat',
      },
    );
    const rejectedProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      orgId,
      projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId: edgeProjectId,
        advanceId: rejectedAdv.advance.id,
        partyId: staffParty.partyId,
        payoutAccount: '1121',
      },
    );
    await rtFull.execute(
      'kernel.proposal.reject',
      { id: rejectedProp.proposalId, revision: 1, note: 'Thieu chung tu' },
      { actor: asMfa(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const edgeSrc = await queryFull<ProjectCostControlAuditSource>(
      orgId,
      projLead.userId,
      'projects.cost_control.audit_source',
      { projectId: edgeProjectId, locale: 'vi' },
    );
    expect(edgeSrc.flags.map((f) => f.code)).toContain('UNLINKED_FINANCE_ADVANCE');
    const flaggedRejectedAdv = edgeSrc.flaggedAdvances.find(
      (a) => a.advanceId === rejectedAdv.advance.id,
    );
    expect(flaggedRejectedAdv?.hasFinanceLink).toBe(false);
    expect(flaggedRejectedAdv?.flagCodes).toContain('UNLINKED_FINANCE_ADVANCE');

    // Labor/expense-only over-budget project (0 advances, 0 materials) must report overallRisk='critical'
    const { projectId: overrunProjId } = await execFull<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an vuot ngan sach chi phi truc tiep',
        ownerUserId: projLead.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '5000000.00',
      },
    );
    await execFull<ProjectExpenseMutateResult>(
      orgId,
      projLead.userId,
      'projects.expense.create',
      {
        projectId: overrunProjId,
        category: 'contractor',
        title: 'Chi phi truc tiep vuot dinh muc',
        vendorName: 'Studio Viet',
        incurredOn: today,
        amount: '6000000.0000',
        billable: false,
      },
    );
    const overrunOnlySrc = await queryFull<ProjectCostControlAuditSource>(
      orgId,
      projLead.userId,
      'projects.cost_control.audit_source',
      { projectId: overrunProjId, locale: 'en' },
    );
    expect(overrunOnlySrc.overallRisk).toBe('critical');
    expect(overrunOnlySrc.metrics.projectedExposureOverBudgetAmount).toBe('1000000.0000');
    expect(overrunOnlySrc.flags).toHaveLength(0);
    expect(overrunOnlySrc.recommendedActions[0]?.kind).toBe('review_advance_margin_exposure');

    // Materials-driven overrun with 0 advances must report overallRisk='critical', fire MATERIAL_BUDGET_OVERRUN,
    // and avoid falsely blaming labor/expenses alone
    const { projectId: matOverrunId } = await execFull<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an vuot ngan sach do vat tu',
        ownerUserId: projLead.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '10000000.00',
      },
    );
    await execFull<ProjectExpenseMutateResult>(
      orgId,
      projLead.userId,
      'projects.expense.create',
      {
        projectId: matOverrunId,
        category: 'contractor',
        title: 'Chi phi thi cong co ban',
        vendorName: 'Doi thi cong',
        incurredOn: today,
        amount: '5000000.0000',
        billable: false,
      },
    );
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_material_issue
          (org_id, id, project_id, source_kind, item_code, item_name, unit, issued_on, quantity, returned_quantity, unit_cost, unit_cost_provisional, currency, status, created_by)
         VALUES
          ($1::uuid, $2::uuid, $3::uuid, 'manual', 'VT-99', 'Thep hinh khung', 'kg', $4::date, 60, 0, 100000, false, 'VND', 'issued', $5::uuid)`,
        [orgId, randomUUID(), matOverrunId, today, projLead.userId],
      );
    });
    const matOverrunSrc = await queryFull<ProjectCostControlAuditSource>(
      orgId,
      projLead.userId,
      'projects.cost_control.audit_source',
      { projectId: matOverrunId, locale: 'en' },
    );
    expect(matOverrunSrc.overallRisk).toBe('critical');
    expect(matOverrunSrc.metrics.openAdvanceCount).toBe(0);
    expect(matOverrunSrc.metrics.projectedExposureOverBudgetAmount).toBe('1000000.0000');
    expect(matOverrunSrc.flags.map((f) => f.code)).toContain('MATERIAL_BUDGET_OVERRUN');
    const exposureAction = matOverrunSrc.recommendedActions.find(
      (a) => a.kind === 'review_advance_margin_exposure',
    );
    expect(exposureAction?.rationale).toContain('labor, expenses, and materials');
  }, 120_000);
});
