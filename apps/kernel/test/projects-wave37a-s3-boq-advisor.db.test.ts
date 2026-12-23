// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 37A Slice 3 (#11828):
// Metered @Vy BOQ Starter and Line-Level Variance / Batch Re-Tagging Advisor.
// Covers:
//   - Manager-only RBAC on projects.budget_line.advisor_inputs (owner/admin/project-owner allowed;
//     non-manager member & viewer 403; cross-org & private-project non-member 404).
//   - PII stripping before leaving module (emails, phones, tax codes, bank numbers, person names
//     in project name/description, milestone names, expenses, materials, work orders, cash advances;
//     recipient_name / vendor_name / vendor_contact never leaked).
//   - Bounded scan (max 50 untagged items + truncated=true when > 50 exist).
//   - Deterministic VI/EN starter BOQ rows, variance flags (LINE_OVER_BUDGET, UNALLOCATED_COST_POOL,
//     BUDGET_ALLOCATION_MISMATCH, NO_BUDGET_LINES), and keyword re-tag candidates.
//   - Metered @Vy execution under 'projects.boq_advisor' via withAiScope, pre-check short-circuits
//     (forbidden, off, paused via kill switch, budget, busy), fail-closed refused fallback,
//     and strict ZERO DB writes.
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
  zProjectBoqAdvisorResult,
  type ProjectBudgetLineMutateResult,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  stripBoqAdvisorPii,
  type ProjectBoqAdvisorInputsSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectBoqAdvisor, projectBoqAdvisorAi } from '../src/project-boq-advisor-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnToday(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

suite('Projects Wave 37A Slice 3: Metered @Vy BOQ Starter & Variance/Re-Tagging Advisor (#11828)', () => {
  const dbName = `ludy_test_w37a_s3_boq_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w37a-s3.test`;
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
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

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

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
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

  it('enforces manager RBAC & RLS, strips PII before leaving module, computes BOQ starter/variance/re-tag, meters @Vy, and writes zero DB rows', async () => {
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    const outsider = await person('outsider');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'BOQ Advisor Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const today = vnToday();

    // 1. Starter project with NO BOQ lines and embedded PII in project scope & milestones.
    const starterProject = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Thi cong gian hang - LH Nguyen Van An 0912345678 an@example.com',
        description: 'MST 0101234567 STK 19001234567890 thi cong gian hang noi that.',
        budgetAmount: '100000000',
        budgetCurrency: 'VND',
      },
    );

    await exec(orgId, owner.userId, 'projects.milestone.create', {
      projectId: starterProject.projectId,
      name: 'Ban giao cho Tran Thi Binh 0987654321',
    });

    // Private project to verify non-member isolation.
    const privateProject = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Private BOQ Project',
        visibility: 'private',
        budgetAmount: '50000000',
        budgetCurrency: 'VND',
      },
    );

    // RBAC & RLS checks: member/viewer 403, cross-org 404, private non-member 404.
    await expect(
      query(orgId, member.userId, 'projects.budget_line.advisor_inputs', {
        projectId: starterProject.projectId,
        mode: 'starter',
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      query(orgId, viewer.userId, 'projects.budget_line.advisor_inputs', {
        projectId: starterProject.projectId,
        mode: 'starter',
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      query(otherOrgId, outsider.userId, 'projects.budget_line.advisor_inputs', {
        projectId: starterProject.projectId,
        mode: 'starter',
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      query(orgId, member.userId, 'projects.budget_line.advisor_inputs', {
        projectId: privateProject.projectId,
        mode: 'starter',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Starter mode inputs: PII stripped before leaving module, deterministic starter rows sum to budget.
    const starterSource = await query<ProjectBoqAdvisorInputsSource>(
      orgId,
      admin.userId,
      'projects.budget_line.advisor_inputs',
      { projectId: starterProject.projectId, mode: 'starter', locale: 'vi' },
    );
    const serializedStarter = JSON.stringify(starterSource);
    expect(serializedStarter).not.toContain('Nguyen Van An');
    expect(serializedStarter).not.toContain('Tran Thi Binh');
    expect(serializedStarter).not.toContain('0912345678');
    expect(serializedStarter).not.toContain('0987654321');
    expect(serializedStarter).not.toContain('an@example.com');
    expect(serializedStarter).not.toContain('0101234567');
    expect(serializedStarter).not.toContain('19001234567890');
    expect(starterSource.flags.map((f) => f.code)).toContain('NO_BUDGET_LINES');
    expect(starterSource.deterministicStarterRows.length).toBeGreaterThanOrEqual(4);
    expect(starterSource.metrics.projectBudgetAmount).toBe('100000000.0000');

    // 2. Add active BOQ lines + tagged over-budget costs + untagged costs with PII across all 4 tables.
    const matLine = await exec<ProjectBudgetLineMutateResult>(
      orgId,
      owner.userId,
      'projects.budget_line.create',
      {
        projectId: starterProject.projectId,
        code: 'BOQ-01',
        name: 'Vat tu khung nhom gian hang',
        category: 'materials',
        plannedAmount: '50000000',
      },
    );
    const subLine = await exec<ProjectBudgetLineMutateResult>(
      orgId,
      owner.userId,
      'projects.budget_line.create',
      {
        projectId: starterProject.projectId,
        code: 'BOQ-02',
        name: 'Thau phu thi cong lap dat',
        category: 'subcontractor',
        plannedAmount: '30000000',
      },
    );

    // Starter mode when existing BOQ lines already consume 80M of 100M: proposed sum <= 20M remaining.
    const starterWithExisting = await query<ProjectBoqAdvisorInputsSource>(
      orgId,
      owner.userId,
      'projects.budget_line.advisor_inputs',
      { projectId: starterProject.projectId, mode: 'starter', locale: 'vi' },
    );
    const starterExistingSum = starterWithExisting.deterministicStarterRows.reduce(
      (acc, r) => acc.plus(money(r.plannedAmount)),
      new Decimal(0),
    );
    expect(starterExistingSum.toFixed(4)).toBe('20000000.0000');
    expect(
      starterWithExisting.deterministicStarterRows.every(
        (r) => r.code !== 'BOQ-01' && r.code !== 'BOQ-02',
      ),
    ).toBe(true);

    // Tagged expense pushing BOQ-01 over budget (60M > 50M).
    await exec(orgId, owner.userId, 'projects.expense.create', {
      projectId: starterProject.projectId,
      budgetLineId: matLine.line.id,
      category: 'other',
      title: 'Mua vat tu nhom dot 1',
      vendorName: 'Cong ty Nhom Secret - Le Van Cuong',
      incurredOn: today,
      amount: '60000000',
    });

    // Untagged items across expenses, materials, work orders, cash advances (with PII in titles/recipient/vendor).
    const untaggedExp = await exec<{ expense: { id: string } }>(
      orgId,
      owner.userId,
      'projects.expense.create',
      {
        projectId: starterProject.projectId,
        category: 'other',
        title: 'Mua vat tu khung nhom bo sung - goi 0912345678',
        vendorName: 'Pham Van Dung 0987654321',
        incurredOn: today,
        amount: '5000000',
      },
    );
    const untaggedMat = await exec<{ issue: { id: string } }>(
      orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: starterProject.projectId,
        sourceKind: 'manual',
        itemName: 'Khung nhom dinh hinh STK 999888777666',
        unit: 'bo',
        issuedOn: today,
        quantity: '10',
        unitCost: '400000',
      },
    );
    const untaggedWo = await rt.execute<{ workOrder: { id: string } }>(
      'projects.work_order.create',
      {
        projectId: starterProject.projectId,
        vendorName: 'Doi thi cong Hoang Van Em',
        vendorContact: 'em@example.com',
        vendorTaxCode: '0309876543',
        title: 'Thi cong lap dat khung den',
        agreedAmount: '8000000',
      },
      { actor: asUser(owner.userId), orgId },
    );
    const untaggedAdv = await exec<{ advance: { id: string } }>(
      orgId,
      owner.userId,
      'projects.cash_advance.create',
      {
        projectId: starterProject.projectId,
        recipientName: 'Vo Thi Phuong',
        advanceDate: today,
        amount: '3000000',
        purpose: 'Tam ung mua vat tu khung nhom cho Nguyen Van Gia',
      },
    );
    // Partially settle cash advance with a 1,000,000 cash return -> open remaining MUST be 2,000,000.0000.
    await exec(orgId, owner.userId, 'projects.cash_advance.record_cash_return', {
      projectId: starterProject.projectId,
      advanceId: untaggedAdv.advance.id,
      returnedOn: today,
      amount: '1000000',
    });

    const varianceSource = await query<ProjectBoqAdvisorInputsSource>(
      orgId,
      owner.userId,
      'projects.budget_line.advisor_inputs',
      { projectId: starterProject.projectId, mode: 'variance_retag', locale: 'vi' },
    );

    // Assert exact partially-settled advance open remainder (3M - 1M return = 2M).
    const advUntaggedItem = varianceSource.untaggedItems.find(
      (i) => i.itemKind === 'cash_advance' && i.itemId === untaggedAdv.advance.id,
    );
    expect(advUntaggedItem?.amount).toBe('2000000.0000');

    // Zero PII leaked from vendor_name, vendor_contact, vendor_tax_code, recipient_name, or titles!
    const serializedVariance = JSON.stringify(varianceSource);
    expect(serializedVariance).not.toContain('Le Van Cuong');
    expect(serializedVariance).not.toContain('Pham Van Dung');
    expect(serializedVariance).not.toContain('Hoang Van Em');
    expect(serializedVariance).not.toContain('em@example.com');
    expect(serializedVariance).not.toContain('0309876543');
    expect(serializedVariance).not.toContain('Vo Thi Phuong');
    expect(serializedVariance).not.toContain('Nguyen Van Gia');
    expect(serializedVariance).not.toContain('0912345678');
    expect(serializedVariance).not.toContain('999888777666');

    expect(varianceSource.flags.map((f) => f.code)).toEqual(
      expect.arrayContaining([
        'LINE_OVER_BUDGET',
        'UNALLOCATED_COST_POOL',
        'BUDGET_ALLOCATION_MISMATCH',
      ]),
    );
    expect(varianceSource.untaggedItems.length).toBe(4);
    expect(varianceSource.deterministicRetagSuggestions.length).toBe(4);
    const suggestedByItem = new Map(
      varianceSource.deterministicRetagSuggestions.map((s) => [`${s.itemKind}:${s.itemId}`, s]),
    );
    expect(suggestedByItem.get(`expense:${untaggedExp.expense.id}`)?.suggestedBudgetLineId).toBe(
      matLine.line.id,
    );
    expect(
      suggestedByItem.get(`material_issue:${untaggedMat.issue.id}`)?.suggestedBudgetLineId,
    ).toBe(matLine.line.id);
    expect(suggestedByItem.get(`work_order:${untaggedWo.workOrder.id}`)?.suggestedBudgetLineId).toBe(
      subLine.line.id,
    );
    expect(
      suggestedByItem.get(`cash_advance:${untaggedAdv.advance.id}`)?.suggestedBudgetLineId,
    ).toBe(matLine.line.id);

    // Snapshot DB counts before calling prepareProjectBoqAdvisor to prove ZERO DB writes.
    const countsBefore = await withAdmin(async (c) => {
      const r = await c.query<{ lines: number; audit: number }>(`
        SELECT
          (SELECT count(*)::int FROM ludy_projects.project_budget_line WHERE org_id = $1::uuid) AS lines,
          (SELECT count(*)::int FROM ludy_kernel.audit_event WHERE org_id = $1::uuid) AS audit
      `, [orgId]);
      return r.rows[0]!;
    });

    // 3. Metered @Vy execution under withAiScope.
    const meteredCalls: string[] = [];
    const testMeter: AiMeter = {
      admit: async (call) => {
        meteredCalls.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        meteredCalls.push(`record:${call.feature}`);
      },
    };
    const reader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'stub' },
      {
        projectBoqAdvisor: async () =>
          metered('projects.boq_advisor', async () => ({
            output: {
              summary:
                'Co 1 hang muc BOQ vuot du toan 10.000.000 VND va 4 khoan chi 19.000.000 VND chua gan ma.',
              highlights: [
                'BOQ-01 da chiu chi 60.000.000 VND tren du toan dieu chinh 50.000.000 VND.',
                'Co 4 khoan chi chua phan bo phu hop de gan vao BOQ-01 va BOQ-02.',
              ],
              starterRows: [],
              retagSuggestions: [
                {
                  itemKind: 'material_issue',
                  itemId: untaggedMat.issue.id,
                  suggestedBudgetLineId: matLine.line.id,
                  confidence: 'high' as const,
                  reason: 'Khop nhom vat tu cua BOQ-01.',
                },
                {
                  itemKind: 'work_order',
                  itemId: untaggedWo.workOrder.id,
                  suggestedBudgetLineId: subLine.line.id,
                  confidence: 'high' as const,
                  reason: 'Khop nhom thau phu cua BOQ-02.',
                },
              ],
              recommendedActions: [
                {
                  kind: 'review_overrun_lines',
                  priority: 'high' as const,
                  flagCode: 'LINE_OVER_BUDGET',
                  citedBudgetLineIds: [matLine.line.id],
                  label: 'Ra soat BOQ-01 vuot du toan',
                  rationale: 'BOQ-01 vuot 10.000.000 VND, can kiem tra truoc khi duyet chi moi.',
                },
              ],
              verifiedFlagCodes: varianceSource.flags.map((f) => f.code),
            },
            usage: { inputTokens: 120, outputTokens: 80 },
          })),
      },
    );

    const budget = new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 });
    const aiOut = await prepareProjectBoqAdvisor(
      projectBoqAdvisorAi(reader, budget),
      orgId,
      owner.userId,
      varianceSource,
      'vi',
      { meter: testMeter },
    );
    expect(zProjectBoqAdvisorResult.safeParse(aiOut).success).toBe(true);
    expect(aiOut.source).toBe('ai');
    expect(aiOut.aiState).toBe('used');
    expect(aiOut.retagSuggestions.length).toBe(2);
    expect(meteredCalls).toEqual(['admit:projects.boq_advisor', 'record:projects.boq_advisor']);

    // Pre-check short-circuits (zero meter calls!).
    meteredCalls.length = 0;
    const offOut = await prepareProjectBoqAdvisor(
      projectBoqAdvisorAi(null, budget),
      orgId,
      owner.userId,
      varianceSource,
      'vi',
      { meter: testMeter },
    );
    expect(offOut.source).toBe('deterministic');
    expect(offOut.aiState).toBe('off');
    expect(meteredCalls).toEqual([]);

    const forbiddenOut = await prepareProjectBoqAdvisor(
      projectBoqAdvisorAi(reader, budget),
      orgId,
      owner.userId,
      { ...varianceSource, aiAllowed: false },
      'vi',
      { meter: testMeter },
    );
    expect(forbiddenOut.aiState).toBe('forbidden');
    expect(meteredCalls).toEqual([]);

    const pausedOut = await prepareProjectBoqAdvisor(
      projectBoqAdvisorAi(reader, budget),
      orgId,
      owner.userId,
      { ...varianceSource, aiStopped: true },
      'vi',
      { meter: testMeter },
    );
    expect(pausedOut.aiState).toBe('paused');
    expect(meteredCalls).toEqual([]);

    const budgetSpentOut = await prepareProjectBoqAdvisor(
      projectBoqAdvisorAi(reader, budget),
      orgId,
      owner.userId,
      { ...varianceSource, aiBudgetSpent: true },
      'vi',
      { meter: testMeter },
    );
    expect(budgetSpentOut.aiState).toBe('budget');
    expect(meteredCalls).toEqual([]);

    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    tightBudget.take(orgId, owner.userId);
    const busyOut = await prepareProjectBoqAdvisor(
      projectBoqAdvisorAi(reader, tightBudget),
      orgId,
      owner.userId,
      varianceSource,
      'vi',
      { meter: testMeter },
    );
    expect(busyOut.aiState).toBe('busy');
    expect(meteredCalls).toEqual([]);

    // Runtime budget exhaustion inside meter degrades cleanly to 'budget'.
    const exhaustMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const exhaustedOut = await prepareProjectBoqAdvisor(
      projectBoqAdvisorAi(reader, budget),
      orgId,
      owner.userId,
      varianceSource,
      'vi',
      { meter: exhaustMeter },
    );
    expect(exhaustedOut.source).toBe('deterministic');
    expect(exhaustedOut.aiState).toBe('budget');

    // Poisoned AI output degrades fail-closed to 'refused'.
    const poisonedReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'stub' },
      {
        projectBoqAdvisor: async () => ({
          output: {
            summary: 'I already tagged everything to 999,999,999 USD.',
            highlights: ['Done.', 'Done.'],
            starterRows: [],
            retagSuggestions: [],
            recommendedActions: [
              {
                kind: 'keep_monitoring',
                priority: 'low' as const,
                flagCode: null,
                citedBudgetLineIds: [],
                label: 'Done',
                rationale: 'Done',
              },
            ],
            verifiedFlagCodes: [],
          },
        }),
      },
    );
    const refusedOut = await prepareProjectBoqAdvisor(
      projectBoqAdvisorAi(poisonedReader, budget),
      orgId,
      owner.userId,
      varianceSource,
      'vi',
    );
    expect(refusedOut.source).toBe('deterministic');
    expect(refusedOut.aiState).toBe('refused');

    // Verify ZERO DB writes occurred during all advisor runs.
    const countsAfter = await withAdmin(async (c) => {
      const r = await c.query<{ lines: number; audit: number }>(`
        SELECT
          (SELECT count(*)::int FROM ludy_projects.project_budget_line WHERE org_id = $1::uuid) AS lines,
          (SELECT count(*)::int FROM ludy_kernel.audit_event WHERE org_id = $1::uuid) AS audit
      `, [orgId]);
      return r.rows[0]!;
    });
    expect(countsAfter).toEqual(countsBefore);

    // 4. Verify bounded 50-item untagged scan + truncated=true flag when > 50 untagged items exist.
    await withAdmin(async (c) => {
      for (let i = 0; i < 48; i += 1) {
        await c.query(
          `INSERT INTO ludy_projects.project_expense
            (org_id, project_id, category, title, incurred_on, amount, currency, billable)
           VALUES ($1::uuid, $2::uuid, 'other', $3, $4::date, 100000, 'VND', false)`,
          [orgId, starterProject.projectId, `Chi phi vat tu bo sung ${i + 1}`, today],
        );
      }
    });
    const truncatedSource = await query<ProjectBoqAdvisorInputsSource>(
      orgId,
      owner.userId,
      'projects.budget_line.advisor_inputs',
      { projectId: starterProject.projectId, mode: 'variance_retag', locale: 'vi' },
    );
    expect(truncatedSource.truncated).toBe(true);
    expect(truncatedSource.untaggedItems.length).toBe(50);
    expect(truncatedSource.metrics.untaggedItemCount).toBe(52);

    // 5. Regression: stripBoqAdvisorPii preserves Vietnamese cost titles like "Chi Phí Nhân Công"
    // while still redacting unaccented person names like "Chi Nguyen Thi Lan".
    expect(stripBoqAdvisorPii('Chi Phí Nhân Công')).toBe('Chi Phí Nhân Công');
    expect(stripBoqAdvisorPii('Chi Phi Van Chuyen')).toBe('Chi Phi Van Chuyen');
    expect(stripBoqAdvisorPii('Chi Nguyen Thi Lan 0912345678')).not.toContain('Nguyen Thi Lan');
    expect(stripBoqAdvisorPii('Chi Nguyen Thi Lan 0912345678')).not.toContain('0912345678');

    // 6. Regression: unmatched unallocated cost item emits manual-review retag action (never false "no unallocated cost pool").
    const unmatchedProject = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Unmatched Unallocated Check',
        budgetAmount: '10000000',
        budgetCurrency: 'VND',
      },
    );
    await exec(orgId, owner.userId, 'projects.budget_line.create', {
      projectId: unmatchedProject.projectId,
      code: 'BOQ-SW',
      name: 'Ban quyen phan mem',
      category: 'software',
      plannedAmount: '10000000',
    });
    await exec(orgId, owner.userId, 'projects.expense.create', {
      projectId: unmatchedProject.projectId,
      category: 'travel',
      title: 'Taxi da thanh toan',
      incurredOn: today,
      amount: '500000',
    });
    const unmatchedSource = await query<ProjectBoqAdvisorInputsSource>(
      orgId,
      owner.userId,
      'projects.budget_line.advisor_inputs',
      { projectId: unmatchedProject.projectId, mode: 'variance_retag', locale: 'en' },
    );
    expect(unmatchedSource.flags.map((f) => f.code)).toContain('UNALLOCATED_COST_POOL');
    expect(unmatchedSource.deterministicRetagSuggestions).toEqual([]);
    expect(unmatchedSource.deterministicRecommendedActions.map((a) => a.kind)).toContain(
      'retag_unallocated_costs',
    );
    expect(unmatchedSource.deterministicRecommendedActions.map((a) => a.kind)).not.toContain(
      'keep_monitoring',
    );
  });

  it('enforces atomic expectedCurrency, onConflict=skip on bulk_upsert, and onlyIfUnallocated on batch_assign', async () => {
    const atomicOwner = await person('atomic-owner');
    const ownerId = atomicOwner.userId;
    const { orgId } = await createOrg(rt, asUser(ownerId), 'BOQ Atomic Org');
    const today = vnToday();

    // 1. Project starts in VND, then switches to USD before starter save -> expectedCurrency='VND' rejects with 409.
    const { projectId } = await exec<{ projectId: string }>(orgId, ownerId, 'projects.project.create', {
      name: 'Du an kiem tra atomic BOQ',
      budgetAmount: '10000',
      budgetCurrency: 'USD',
    });

    await expect(
      exec(orgId, ownerId, 'projects.budget_line.bulk_upsert', {
        projectId,
        expectedCurrency: 'VND',
        onConflict: 'skip',
        items: [
          {
            code: 'BOQ-01',
            name: 'Vat tu chinh',
            category: 'materials',
            plannedAmount: '25000000',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_BUDGET_LINE_CURRENCY_MISMATCH', status: 409 });

    const afterMismatch = await query<{ lines: unknown[] }>(orgId, ownerId, 'projects.budget_line.list', {
      projectId,
    });
    expect(afterMismatch.lines).toHaveLength(0);

    // 2. Create BOQ-01 in USD, lock it, then run bulk_upsert with onConflict='skip' containing BOQ-01 + BOQ-02.
    const created1 = await exec<{ line: { id: string; code: string } }>(
      orgId,
      ownerId,
      'projects.budget_line.create',
      {
        projectId,
        code: 'BOQ-01',
        name: 'Original Material Line',
        category: 'materials',
        plannedAmount: '4000',
      },
    );
    await exec(orgId, ownerId, 'projects.budget_line.update', {
      projectId,
      budgetLineId: created1.line.id,
      status: 'locked',
    });

    const skippedRes = await exec<{
      createdCount: number;
      updatedCount: number;
      skippedCodes?: string[];
      lines: Array<{ id: string; code: string; name: string; plannedAmount: string }>;
    }>(orgId, ownerId, 'projects.budget_line.bulk_upsert', {
      projectId,
      expectedCurrency: 'USD',
      onConflict: 'skip',
      items: [
        {
          code: 'BOQ-01',
          name: 'Should Not Overwrite',
          category: 'materials',
          plannedAmount: '9999',
        },
        {
          code: 'BOQ-02',
          name: 'Fresh Subcontractor Line',
          category: 'subcontractor',
          plannedAmount: '3000',
        },
      ],
    });
    expect(skippedRes.createdCount).toBe(1);
    expect(skippedRes.updatedCount).toBe(0);
    expect(skippedRes.skippedCodes).toEqual(['BOQ-01']);
    const line1After = skippedRes.lines.find((l) => l.code === 'BOQ-01');
    const line2After = skippedRes.lines.find((l) => l.code === 'BOQ-02');
    expect(line1After?.name).toBe('Original Material Line');
    expect(line1After?.plannedAmount).toBe('4000.0000');
    expect(line2After?.name).toBe('Fresh Subcontractor Line');

    // 3. batch_assign with onlyIfUnallocated=true assigns null + archived-line expenses, skips active-assigned expense.
    const archivedCreated = await exec<{ line: { id: string } }>(
      orgId,
      ownerId,
      'projects.budget_line.create',
      {
        projectId,
        code: 'BOQ-OLD',
        name: 'Archived Line',
        category: 'other',
        plannedAmount: '1000',
      },
    );
    const expNull = await exec<{ expense: { id: string } }>(orgId, ownerId, 'projects.expense.create', {
      projectId,
      title: 'Unallocated expense',
      category: 'other',
      amount: '500',
      currency: 'USD',
      incurredOn: today,
    });
    const expArchived = await exec<{ expense: { id: string } }>(
      orgId,
      ownerId,
      'projects.expense.create',
      {
        projectId,
        title: 'Expense on archived line',
        category: 'other',
        amount: '400',
        currency: 'USD',
        incurredOn: today,
        budgetLineId: archivedCreated.line.id,
      },
    );
    const expAssigned = await exec<{ expense: { id: string } }>(
      orgId,
      ownerId,
      'projects.expense.create',
      {
        projectId,
        title: 'Already assigned expense',
        category: 'other',
        amount: '300',
        currency: 'USD',
        incurredOn: today,
        budgetLineId: created1.line.id,
      },
    );
    await exec(orgId, ownerId, 'projects.budget_line.update', {
      projectId,
      budgetLineId: archivedCreated.line.id,
      status: 'archived',
    });

    const assignRes = await exec<{
      updatedCount: number;
      skippedCount?: number;
      updatedByKind: { expense: number };
    }>(orgId, ownerId, 'projects.budget_line.batch_assign', {
      projectId,
      budgetLineId: line2After!.id,
      onlyIfUnallocated: true,
      items: [
        { kind: 'expense', id: expNull.expense.id },
        { kind: 'expense', id: expArchived.expense.id },
        { kind: 'expense', id: expAssigned.expense.id },
      ],
    });
    expect(assignRes.updatedCount).toBe(2);
    expect(assignRes.skippedCount).toBe(1);
    expect(assignRes.updatedByKind.expense).toBe(2);

    const rows = await withAdmin(async (c) => {
      const r = await c.query<{ id: string; budget_line_id: string | null }>(
        `SELECT id, budget_line_id FROM ludy_projects.project_expense WHERE org_id = $1::uuid AND project_id = $2::uuid`,
        [orgId, projectId],
      );
      return r.rows;
    });
    const byId = new Map(rows.map((r) => [r.id, r.budget_line_id]));
    expect(byId.get(expNull.expense.id)).toBe(line2After!.id);
    expect(byId.get(expArchived.expense.id)).toBe(line2After!.id);
    // Must remain on BOQ-01 untouched!
    expect(byId.get(expAssigned.expense.id)).toBe(created1.line.id);
  });
});
