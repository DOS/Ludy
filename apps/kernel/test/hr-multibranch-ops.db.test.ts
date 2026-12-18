// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38A S38A-2 DB integration tests (#9862) on real PostgreSQL 17:
// 1. Vietnam Labor Code 2019 Art. 107 OT Cap Engine wired into OT preview/submit/approve,
//    shift assignment upsert, roster copy_week, and open-shift claims (daily > 12h, monthly >= 32h / > 40h, annual 200h/300h).
// 2. Branch staffing gap detection (`hr.shift.coverage.branchGaps`) with critical/warn severity,
//    cross-branch floater candidate ranking, leave/short-rest filtering, and branch-manager scoping.
// 3. Cross-branch open-shift floater broadcast & claiming (`hr.shift.open_slot.create`, `hr.self.shift.open_slot.list`,
//    `hr.self.shift.open_claim.submit`, `hr.shift.open_claim.approve`) with PDPL content-free outbox/chat alerts
//    and `cross_branch_disallowed` enforcement.
// 4. Salary-safe branch attendance & labor cost summary (`hr.branch.summary.get`):
//    strict omission of `laborCost` / VND rates for branch managers and exact decimal.js VND + Art. 98 commentary tags for owner/admin.
// 5. AI Coworker Fit: Ly `hr.shift.schedule_ai` branch/floater/understaffed gap awareness (AI-off deterministic + zero-PII AI-on)
//    and deterministic `hr.action_feed` watches (`shift-understaffed`, `overtime-cap-risk`) for VyTasksRail.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered, runShiftScheduleCheck } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrActionFeedResult,
  HrAttendanceLogView,
  HrBranchSummaryResult,
  HrOvertimeActionResult,
  HrSelfOvertimePreviewResult,
  HrSelfOvertimeSubmitResult,
  HrSelfShiftOpenClaimResult,
  HrSelfShiftOpenSlotListResult,
  HrShiftAssignmentView,
  HrShiftCoverageBranchGapsResult,
  HrShiftOpenClaimDecisionResult,
  HrShiftOpenSlotView,
  HrShiftRosterCopyWeekResult,
  HrShiftScheduleAiResult,
  HrShiftTemplateSeedResult,
  HrWorkLocationView,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrShiftScheduleAiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { checkHrShiftScheduleWithLy, hrShiftScheduleAi, type HrShiftScheduleAiPorts } from '../src/hr-shift-schedule-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 38A S38A-2 Multi-Branch Ops, Floater Broadcast, Art. 107 OT Caps & Branch Summary (#9862)', () => {
  const dbName = `ludy_test_hr38a2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr38a2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr38a2.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const mgrQ1 = await person('mgrq1', 'Quan Ly Quan 1');
    const mgrQ7 = await person('mgrq7', 'Quan Ly Quan 7');
    const staffQ1 = await person('staffq1', 'Nguyen Van An');
    const floaterQ7 = await person('floaterq7', 'Tran Thi Binh');
    const nonFloaterQ7 = await person('nonfloaterq7', 'Le Van Cuong');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 38A-2 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'viewer')`,
      [orgId, admin, mgrQ1, mgrQ7, staffQ1, floaterQ7, nonFloaterQ7, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return {
      orgId,
      owner,
      admin,
      mgrQ1,
      mgrQ7,
      staffQ1,
      floaterQ7,
      nonFloaterQ7,
      viewer,
      exec,
      query,
    };
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces Art. 107 OT caps, branch staffing gaps, cross-branch floater broadcast, salary-safe branch summary, Ly AI & Vy action feed', async () => {
    const o = await setupOrg();

    // Seed default shift templates (CA_HC 08:00-17:00 8h, CA_SANG 06:00-14:00 8h, CA_CHIEU 14:00-22:00 8h, CA_DEM 22:00-06:00 8h)
    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const morningTpl = seeded.templates.find((t) => t.code === 'CA_SANG');
    const afternoonTpl = seeded.templates.find((t) => t.code === 'CA_CHIEU');
    const nightTpl = seeded.templates.find((t) => t.code === 'CA_DEM');
    expect(morningTpl).toBeTruthy();
    expect(afternoonTpl).toBeTruthy();
    expect(nightTpl).toBeTruthy();

    // Create two work locations with distinct branch managers
    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
      address: '123 Le Loi, Quan 1, TP.HCM',
      managerUserId: o.mgrQ1,
    });
    const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '456 Nguyen Van Linh, Quan 7, TP.HCM',
      managerUserId: o.mgrQ7,
    });

    // Configure an enabled Slack/group HR notification channel owned by owner so floater broadcasts enqueue chat_delivery rows
    await adminPool.query(
      `INSERT INTO ludy_hr.chat_channel (org_id, id, kind, label, enabled, saved_by)
       VALUES ($1, $2, 'slack', 'HR Shifts Broadcast', true, $3)`,
      [o.orgId, randomUUID(), o.owner],
    );

    const addEmp = async (
      displayName: string,
      userId: string,
      wage: string,
      homeLocationId: string,
      allowCrossBranchShifts: boolean,
    ) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          jobTitle: 'Nhan vien cua hang',
          homeLocationId,
          allowCrossBranchShifts,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: wage,
          },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId as string;
    };

    // Distinct wages so we can prove zero salary leakage to branch managers
    // 20,800,000 VND / (26 * 8 = 208h) = 100,000 VND/h exactly
    const empQ1 = await addEmp('Nguyen Van An', o.staffQ1, '20800000', locQ1.id, false);
    // 15,600,000 VND / 208h = 75,000 VND/h exactly
    const empFloaterQ7 = await addEmp('Tran Thi Binh', o.floaterQ7, '15600000', locQ7.id, true);
    const empNonFloaterQ7 = await addEmp('Le Van Cuong', o.nonFloaterQ7, '15600000', locQ7.id, false);

    // Week: 2027-06-07 (Mon, DOW 1) .. 2027-06-13 (Sun, DOW 0)
    const monDate = '2027-06-07';
    const tueDate = '2027-06-08';

    // Set staffing targets:
    // Q1 Monday morning: min=2, target=3 (with 1 assigned -> critical)
    // Q7 Monday morning: min=1, target=2 (with 1 assigned -> warn)
    await o.exec(o.admin, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl!.id,
      dayOfWeek: 1,
      minHeadcount: 2,
      targetHeadcount: 3,
    });
    await o.exec(o.admin, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ7.id,
      shiftTemplateId: morningTpl!.id,
      dayOfWeek: 1,
      minHeadcount: 1,
      targetHeadcount: 2,
    });

    // Assign empQ1 to Q1 Monday morning (8h) and empNonFloaterQ7 to Q7 Monday morning (8h)
    const assignQ1 = await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      employeeId: empQ1,
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl!.id,
      workDate: monDate,
      publishStatus: 'published',
    });
    expect(assignQ1.workLocationId).toBe(locQ1.id);
    expect(assignQ1.otCapWarnings ?? []).toEqual([]);

    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      employeeId: empNonFloaterQ7,
      workLocationId: locQ7.id,
      shiftTemplateId: morningTpl!.id,
      workDate: monDate,
      publishStatus: 'published',
    });

    // -----------------------------------------------------------------------
    // 1. Art. 107 OT Cap Engine wired into OT preview, submit, approve & shifts
    // -----------------------------------------------------------------------
    // empQ1 already has 8h shift on 2027-06-07. Requesting 5h OT on 2027-06-07 => 13h combined (> 12h daily cap!)
    const otPreviewDaily = await o.query<HrSelfOvertimePreviewResult>(o.staffQ1, 'hr.self.overtime.preview', {
      workDate: monDate,
      hours: '5',
    });
    expect(otPreviewDaily.otCapWarnings?.some((w) => w.code === 'daily_combined_12h_exceeded' && w.severity === 'critical')).toBe(true);

    // Submit 8 days x 4h = 32h OT in June 2027 (hits 80% monthly cap warn at 32h) + 5h on monDate (exceeds 12h daily & pushes > 32h)
    const otDates = ['2027-06-01', '2027-06-02', '2027-06-03', '2027-06-04', '2027-06-05', '2027-06-09', '2027-06-10', '2027-06-11'];
    for (const d of otDates) {
      const sub = await o.exec<HrSelfOvertimeSubmitResult>(o.staffQ1, 'hr.self.overtime.submit', {
        workDate: d,
        hours: '4',
        dayType: 'weekday',
        reason: 'Support peak traffic',
      });
      await o.exec<HrOvertimeActionResult>(o.admin, 'hr.overtime.approve_final', {
        requestId: sub.requestId,
      });
    }

    // Now empQ1 has 32h approved OT in 2027-06. Submitting 5h on 2027-06-07 hits BOTH daily > 12h (8+5=13h) AND monthly near cap (37h / 40h = 92.5%)
    const otSubmitCombined = await o.exec<HrSelfOvertimeSubmitResult>(o.staffQ1, 'hr.self.overtime.submit', {
      workDate: monDate,
      hours: '5',
      dayType: 'weekday',
      reason: 'Evening stocktake',
    });
    expect(otSubmitCombined.otCapWarnings?.some((w) => w.code === 'daily_combined_12h_exceeded')).toBe(true);
    expect(otSubmitCombined.otCapWarnings?.some((w) => w.code === 'monthly_ot_near_cap')).toBe(true);

    const otApproved = await o.exec<HrOvertimeActionResult>(o.admin, 'hr.overtime.approve_final', {
      requestId: otSubmitCombined.requestId,
    });
    expect(otApproved.otCapWarnings?.some((w) => w.code === 'daily_combined_12h_exceeded')).toBe(true);
    expect(otApproved.otCapWarnings?.some((w) => w.code === 'monthly_ot_near_cap')).toBe(true);

    // Upserting a shift on a day with existing OT that pushes combined > 12h surfaces otCapWarnings
    const assignOnOtDay = await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      employeeId: empQ1,
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl!.id,
      workDate: '2027-06-09',
      publishStatus: 'draft',
    });
    expect(assignOnOtDay.otCapWarnings?.some((w) => w.code === 'monthly_ot_near_cap')).toBe(true);

    // Copy week also surfaces batched Art. 107 otCapWarnings when copied employees are near/over cap
    const copyRes = await o.exec<HrShiftRosterCopyWeekResult>(o.admin, 'hr.shift.roster.copy_week', {
      sourceWeekStart: monDate,
      targetWeekStart: '2027-06-14',
      repeatWeeks: 1,
      publishStatus: 'draft',
    });
    expect(copyRes.createdCount).toBeGreaterThanOrEqual(1);
    expect(copyRes.otCapWarnings?.some((w) => w.code === 'monthly_ot_near_cap')).toBe(true);

    // -----------------------------------------------------------------------
    // 2. Branch staffing gap detection (`hr.shift.coverage.branchGaps`)
    // -----------------------------------------------------------------------
    const allGaps = await o.query<HrShiftCoverageBranchGapsResult>(o.admin, 'hr.shift.coverage.branchGaps', {
      dateFrom: monDate,
      dateTo: monDate,
      includeCandidates: true,
    });
    expect(allGaps.totalGaps).toBe(2);
    expect(allGaps.criticalCount).toBe(1);
    expect(allGaps.warnCount).toBe(1);

    const q1Gap = allGaps.gaps.find((g) => g.workLocationId === locQ1.id);
    const q7Gap = allGaps.gaps.find((g) => g.workLocationId === locQ7.id);
    expect(q1Gap).toBeTruthy();
    expect(q1Gap!.severity).toBe('critical');
    expect(q1Gap!.assignedCount).toBe(1);
    expect(q1Gap!.minHeadcount).toBe(2);
    expect(q1Gap!.targetHeadcount).toBe(3);
    expect(q1Gap!.shortfallMin).toBe(1);
    expect(q1Gap!.shortfallTarget).toBe(2);
    // Eligible cross-branch floater empFloaterQ7 is ranked; non-floater empNonFloaterQ7 is excluded
    expect(q1Gap!.candidates.some((c) => c.employeeId === empFloaterQ7 && c.isCrossBranch === true)).toBe(true);
    expect(q1Gap!.candidates.some((c) => c.employeeId === empNonFloaterQ7)).toBe(false);
    // Zero salary/wage fields exposed in branchGaps response
    expect(JSON.stringify(allGaps)).not.toContain('20800000');
    expect(JSON.stringify(allGaps)).not.toContain('15600000');

    expect(q7Gap).toBeTruthy();
    expect(q7Gap!.severity).toBe('warn');

    // Branch manager mgrQ1 sees ONLY Q1 gaps and gets 403 when querying Q7
    const mgrQ1Gaps = await o.query<HrShiftCoverageBranchGapsResult>(o.mgrQ1, 'hr.shift.coverage.branchGaps', {
      dateFrom: monDate,
      dateTo: monDate,
      includeCandidates: true,
    });
    expect(mgrQ1Gaps.gaps).toHaveLength(1);
    expect(mgrQ1Gaps.gaps[0]!.workLocationId).toBe(locQ1.id);
    expect(mgrQ1Gaps.manageableLocationIds).toEqual([locQ1.id]);

    await expect(
      o.query(o.mgrQ1, 'hr.shift.coverage.branchGaps', {
        workLocationId: locQ7.id,
        dateFrom: monDate,
        dateTo: monDate,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Art. 109 < 12h rest conflict excludes floater candidate from Monday morning (06:00-14:00)
    // when assigned Sunday night (22:00-06:00 ending at 06:00 Mon => 0h rest!)
    const sunNight = await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      employeeId: empFloaterQ7,
      workLocationId: locQ7.id,
      shiftTemplateId: nightTpl!.id,
      workDate: '2027-06-06',
      publishStatus: 'published',
    });
    const gapsWithShortRest = await o.query<HrShiftCoverageBranchGapsResult>(o.admin, 'hr.shift.coverage.branchGaps', {
      workLocationId: locQ1.id,
      dateFrom: monDate,
      dateTo: monDate,
      includeCandidates: true,
    });
    expect(gapsWithShortRest.gaps[0]!.candidates.some((c) => c.employeeId === empFloaterQ7)).toBe(false);
    // Remove Sunday night shift so empFloaterQ7 is eligible again for Tuesday/Monday cross-branch claiming
    await o.exec(o.admin, 'hr.shift.assignment.delete', { assignmentId: sunNight.id });

    // -----------------------------------------------------------------------
    // 3. Cross-branch open-shift floater broadcast & claiming
    // -----------------------------------------------------------------------
    // Branch manager mgrQ1 cannot create an open slot for another branch (Q7)
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.open_slot.create', {
        shiftTemplateId: afternoonTpl!.id,
        workLocationId: locQ7.id,
        workDate: monDate,
        slotsNeeded: 1,
        crossBranchAllowed: true,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Admin opens a cross-branch floater slot at Q1 for Monday afternoon (14:00-22:00) with broadcastToFloaters
    const openSlot = await o.exec<HrShiftOpenSlotView>(o.admin, 'hr.shift.open_slot.create', {
      shiftTemplateId: afternoonTpl!.id,
      workLocationId: locQ1.id,
      workDate: monDate,
      slotsNeeded: 1,
      crossBranchAllowed: true,
      broadcastToFloaters: true,
      note: 'Can ho tro ca chieu Q1',
    });
    expect(openSlot.workLocationId).toBe(locQ1.id);
    expect(openSlot.crossBranchAllowed).toBe(true);

    // Verify PDPL content-free outbox event & chat_delivery payload (zero employee names, zero salaries, zero PII)
    const outboxRes = await adminPool.query<{ event: string; payload: Record<string, unknown> }>(
      `SELECT event, payload FROM ludy_kernel.outbox
        WHERE org_id = $1 AND event = 'hr.shift.published'
        ORDER BY id DESC LIMIT 1`,
      [o.orgId],
    );
    expect(outboxRes.rows).toHaveLength(1);
    const outboxJson = JSON.stringify(outboxRes.rows[0]!.payload);
    expect(outboxJson).not.toContain('Nguyen Van An');
    expect(outboxJson).not.toContain('Tran Thi Binh');
    expect(outboxJson).not.toContain('20800000');

    const chatRes = await adminPool.query<{ kind: string; summary_meta: Record<string, unknown> }>(
      `SELECT kind, summary_meta FROM ludy_hr.chat_delivery
        WHERE org_id = $1 AND kind = 'open_shift_floater_broadcast'
        ORDER BY created_at DESC LIMIT 1`,
      [o.orgId],
    );
    expect(chatRes.rows).toHaveLength(1);
    const chatJson = JSON.stringify(chatRes.rows[0]!.summary_meta);
    expect(chatJson).not.toContain('Nguyen Van An');
    expect(chatJson).not.toContain('Tran Thi Binh');
    expect(chatJson).not.toContain('20800000');
    expect(chatJson).not.toContain('15600000');

    // Branch manager mgrQ1 creates a branch-scoped Tuesday open slot at Q1; non-floater from Q7 sees `cross_branch_disallowed`
    const tueSlot = await o.exec<HrShiftOpenSlotView>(o.mgrQ1, 'hr.shift.open_slot.create', {
      shiftTemplateId: morningTpl!.id,
      workLocationId: locQ1.id,
      workDate: tueDate,
      slotsNeeded: 1,
      crossBranchAllowed: true,
      broadcastToFloaters: false,
    });
    const nonFloaterList = await o.query<HrSelfShiftOpenSlotListResult>(o.nonFloaterQ7, 'hr.self.shift.open_slot.list', {
      weekStart: monDate,
    });
    const nonFloaterTueSlot = nonFloaterList.slots.find((s) => s.id === tueSlot.id);
    expect(nonFloaterTueSlot).toBeTruthy();
    expect(nonFloaterTueSlot!.eligible).toBe(false);
    expect(nonFloaterTueSlot!.ineligibleReason).toBe('cross_branch_disallowed');
    await expect(
      o.exec(o.nonFloaterQ7, 'hr.self.shift.open_claim.submit', { openSlotId: tueSlot.id }),
    ).rejects.toMatchObject({ status: 422 });

    // Floater from Q7 sees eligible cross-branch slot, submits claim, and mgrQ1 approves
    const floaterList = await o.query<HrSelfShiftOpenSlotListResult>(o.floaterQ7, 'hr.self.shift.open_slot.list', {
      weekStart: monDate,
    });
    const floaterMonSlot = floaterList.slots.find((s) => s.id === openSlot.id);
    expect(floaterMonSlot).toBeTruthy();
    expect(floaterMonSlot!.eligible).toBe(true);
    expect(floaterMonSlot!.isCrossBranch).toBe(true);

    const claimSubmit = await o.exec<HrSelfShiftOpenClaimResult>(o.floaterQ7, 'hr.self.shift.open_claim.submit', {
      openSlotId: openSlot.id,
      note: 'San sang ho tro Q1',
    });
    expect(claimSubmit.claim.status).toBe('pending');
    expect(claimSubmit.claim.isCrossBranch).toBe(true);

    // mgrQ7 cannot approve a claim belonging to branch Q1
    await expect(
      o.exec(o.mgrQ7, 'hr.shift.open_claim.approve', { claimId: claimSubmit.claim.id }),
    ).rejects.toMatchObject({ status: 403 });

    // mgrQ1 approves the cross-branch floater claim -> creates published shift_assignment at Q1
    const claimApprove = await o.exec<HrShiftOpenClaimDecisionResult>(o.mgrQ1, 'hr.shift.open_claim.approve', {
      claimId: claimSubmit.claim.id,
    });
    expect(claimApprove.claim.status).toBe('approved');
    expect(claimApprove.createdAssignmentId).toBeTruthy();
    expect(claimApprove.slot.status).toBe('filled');

    // -----------------------------------------------------------------------
    // 4. Salary-safe branch attendance & labor cost summary (`hr.branch.summary.get`)
    // -----------------------------------------------------------------------
    // Record attendance logs for Q1 (empQ1, 480 min = 8h, late) and Q7 (empNonFloaterQ7, 480 min = 8h, out_of_zone)
    const logQ1 = await o.exec<HrAttendanceLogView>(o.staffQ1, 'hr.self.attendance.check_in', {
      method: 'web',
      note: 'Check-in Q1',
    });
    const logQ7 = await o.exec<HrAttendanceLogView>(o.nonFloaterQ7, 'hr.self.attendance.check_in', {
      method: 'web',
      note: 'Check-in Q7',
    });
    // Set deterministic work_date (2027-06-07), work_location_id, worked_minutes, and status under authorized owner ctx
    const tagClient = await adminPool.connect();
    let tagBroken = false;
    try {
      await tagClient.query('BEGIN');
      await tagClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'owner',
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.owner],
      );
      await tagClient.query('SET LOCAL ROLE ludy_tenant');
      await tagClient.query(
        `UPDATE ludy_hr.attendance_log
            SET work_date = $2::date,
                work_location_id = $3::uuid,
                worked_minutes = 480,
                checked_in_at = '2027-06-07T06:30:00+07:00'::timestamptz,
                checked_out_at = '2027-06-07T14:30:00+07:00'::timestamptz,
                status = 'present'
          WHERE org_id = $1 AND id = $4`,
        [o.orgId, monDate, locQ1.id, logQ1.id],
      );
      await tagClient.query(
        `UPDATE ludy_hr.attendance_log
            SET work_date = $2::date,
                work_location_id = $3::uuid,
                worked_minutes = 480,
                checked_in_at = '2027-06-07T06:00:00+07:00'::timestamptz,
                checked_out_at = '2027-06-07T14:00:00+07:00'::timestamptz,
                status = 'present',
                geofence_status = 'out_of_zone'
          WHERE org_id = $1 AND id = $4`,
        [o.orgId, monDate, locQ7.id, logQ7.id],
      );
      await tagClient.query('COMMIT');
    } catch (err) {
      await tagClient.query('ROLLBACK').catch(() => {
        tagBroken = true;
      });
      throw err;
    } finally {
      tagClient.release(tagBroken);
    }

    // CRITICAL SECURITY BOUNDARY: Branch manager mgrQ1 sees ONLY Q1 and ZERO laborCost / VND fields
    const mgrSummary = await o.query<HrBranchSummaryResult>(o.mgrQ1, 'hr.branch.summary.get', {
      dateFrom: monDate,
      dateTo: monDate,
    });
    expect(mgrSummary.includesLaborCost).toBe(false);
    expect(mgrSummary.branches).toHaveLength(1);
    expect(mgrSummary.branches[0]!.workLocationId).toBe(locQ1.id);
    expect(mgrSummary.branches[0]!.scheduledShifts).toBe(2);
    expect(mgrSummary.branches[0]!.workedHours).toBe('8.00');
    expect(mgrSummary.branches[0]!.lateCount).toBe(1);
    expect('laborCost' in mgrSummary.branches[0]!).toBe(false);
    expect('laborCost' in mgrSummary.totals).toBe(false);
    const mgrSummaryJson = JSON.stringify(mgrSummary);
    expect(mgrSummaryJson).not.toContain('laborCost');
    expect(mgrSummaryJson).not.toContain('estimatedNormalCostVnd');
    expect(mgrSummaryJson).not.toContain('20800000');
    expect(mgrSummaryJson).not.toContain('15600000');

    // Branch manager cannot query another branch's summary
    await expect(
      o.query(o.mgrQ1, 'hr.branch.summary.get', {
        workLocationId: locQ7.id,
        dateFrom: monDate,
        dateTo: monDate,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Viewer gets 403
    await expect(
      o.query(o.viewer, 'hr.branch.summary.get', {
        dateFrom: monDate,
        dateTo: monDate,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner/admin receives all branches, floater lent/borrowed, and decimal.js VND labor cost with Art. 98 commentary tags
    const ownerSummary = await o.query<HrBranchSummaryResult>(o.owner, 'hr.branch.summary.get', {
      dateFrom: monDate,
      dateTo: monDate,
    });
    expect(ownerSummary.includesLaborCost).toBe(true);
    expect(ownerSummary.branches).toHaveLength(2);
    const sumQ1 = ownerSummary.branches.find((b) => b.workLocationId === locQ1.id)!;
    const sumQ7 = ownerSummary.branches.find((b) => b.workLocationId === locQ7.id)!;

    expect(sumQ1.workedHours).toBe('8.00');
    expect(sumQ1.overtimeHours).toBe('5.00');
    expect(sumQ1.otCapAlertCount).toBe(1);
    expect(sumQ1.floaterHoursBorrowed).toBe('8.00');
    expect(sumQ1.floaterHoursLent).toBe('0.00');
    // empQ1 hourly = 20,800,000 / 208 = 100,000 VND/h (8h worked = 800,000 VND).
    // empFloaterQ7 hourly = 15,600,000 / 208 = 75,000 VND/h (8h cross-branch scheduled = 600,000 VND).
    // Normal = 1,400,000 VND; Weekday OT 5h * 150% = 750,000 VND; Total = 2,150,000 VND.
    expect(sumQ1.laborCost).toBeTruthy();
    expect(sumQ1.laborCost!.estimatedNormalCostVnd).toBe('1400000');
    expect(sumQ1.laborCost!.estimatedOvertimeCostVnd).toBe('750000');
    expect(sumQ1.laborCost!.estimatedTotalLaborCostVnd).toBe('2150000');
    expect(sumQ1.laborCost!.overtimeMultiplierRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dayType: 'weekday', multiplierPercent: 150, status: 'commentary' }),
      ]),
    );

    expect(sumQ7.workedHours).toBe('8.00');
    expect(sumQ7.outOfZoneCount).toBe(1);
    expect(sumQ7.floaterHoursLent).toBe('8.00');
    expect(sumQ7.floaterHoursBorrowed).toBe('0.00');
    // empNonFloaterQ7 hourly = 15,600,000 / 208 = 75,000 VND/h => 8h = 600,000 VND
    expect(sumQ7.laborCost!.estimatedNormalCostVnd).toBe('600000');
    expect(sumQ7.laborCost!.estimatedOvertimeCostVnd).toBe('0');
    expect(sumQ7.laborCost!.estimatedTotalLaborCostVnd).toBe('600000');
    expect(ownerSummary.totals.laborCost!.estimatedTotalLaborCostVnd).toBe('2750000');

    // -----------------------------------------------------------------------
    // 5. AI Coworker Fit: Ly (`hr.shift.schedule_ai`) + VyTasksRail (`hr.action_feed`)
    // -----------------------------------------------------------------------
    const aiPorts: HrShiftScheduleAiPorts = {
      readSource: (ask) => o.query<HrShiftScheduleAiSource>(o.admin, 'hr.shift.schedule_ai_source', ask),
      recordAudit: (auditInput) => o.exec(o.admin, 'hr.shift.schedule_ai', auditInput),
      isAiStopped: async () => false,
    };

    const lyOff: HrShiftScheduleAiResult = await checkHrShiftScheduleWithLy(
      hrShiftScheduleAi(null, new DraftBudget()),
      aiPorts,
      rt,
      o.orgId,
      asUser(o.admin),
      { weekStart: monDate, language: 'en', withAi: false },
      { admit: async () => {}, record: async () => {} },
    );
    expect(lyOff.status).toBe('off');
    expect(lyOff.usedAi).toBe(false);
    expect(lyOff.tainted).toBe(true);
    expect(lyOff.counts.understaffedGapsCount).toBe(2);
    expect(lyOff.counts.criticalUnderstaffedGapsCount).toBe(1);
    expect(lyOff.counts.crossBranchFloaterCount).toBe(1);
    expect(lyOff.summary).toContain('2 understaffed gap(s)');
    expect(lyOff.summary).toContain('1 cross-branch floater(s)');

    // Metered AI-on check: verify zero PII and zero branch names/addresses leak into LLM prompt
    let capturedPrompt = '';
    const lyOn: HrShiftScheduleAiResult = await checkHrShiftScheduleWithLy(
      hrShiftScheduleAi(
        {
          hrShiftScheduleCheck: async (promptInput, opts) =>
            runShiftScheduleCheck(promptInput, {
              ...opts,
              generate: async ({ prompt }) =>
                metered('hr.shift_schedule_check', async () => {
                  capturedPrompt = prompt;
                  return {
                    output: {
                      summary: `Week ${monDate} has 2 understaffed gaps and 1 cross-branch floater.`,
                      highlights: ['E1 is scheduled across branches while 2 understaffed gaps remain open.'],
                      nextActions: ['Manager should review the 2 understaffed gaps and approve cross-branch floaters.'],
                    },
                    usage: { inputTokens: 120, outputTokens: 45 },
                  };
                }),
            }),
        },
        new DraftBudget(),
      ),
      aiPorts,
      rt,
      o.orgId,
      asUser(o.admin),
      { weekStart: monDate, language: 'en', withAi: true },
      { admit: async () => {}, record: async () => {} },
    );
    expect(lyOn.status).toBe('used');
    expect(lyOn.usedAi).toBe(true);
    expect(lyOn.tainted).toBe(true);
    expect(capturedPrompt).toContain('understaffedGaps=2');
    expect(capturedPrompt).toContain('crossBranchFloaters=1');
    expect(capturedPrompt).toContain('floater=true');
    expect(capturedPrompt).not.toContain('Nguyen Van An');
    expect(capturedPrompt).not.toContain('Tran Thi Binh');
    expect(capturedPrompt).not.toContain('Chi nhanh Quan 1');
    expect(capturedPrompt).not.toContain('123 Le Loi');

    // Deterministic `hr.action_feed` (`llmCost: 0`) surfaces `shift-understaffed` and `overtime-cap-risk`
    const adminFeed = await o.query<HrActionFeedResult>(o.admin, 'hr.action_feed', {
      now: '2027-06-07T02:00:00.000Z',
      windowDays: 30,
    });
    expect(adminFeed.llmCost).toBe(0);
    const understaffedWatch = adminFeed.items.find((i) => i.id === 'shift-understaffed');
    const otCapWatch = adminFeed.items.find((i) => i.id === 'overtime-cap-risk');
    expect(understaffedWatch).toMatchObject({
      category: 'shift_understaffed',
      bucket: 'within_7d',
      severity: 'critical',
      count: 2,
      href: '/hr/attendance',
    });
    expect(otCapWatch).toMatchObject({
      category: 'overtime_cap_risk',
      bucket: 'overdue',
      severity: 'critical',
      count: 1,
      href: '/hr/attendance',
    });

    // Branch manager mgrQ1 sees ONLY their managed branch's `shift-understaffed` watch (count=1) and zero OT/salary items
    const mgrFeed = await o.query<HrActionFeedResult>(o.mgrQ1, 'hr.action_feed', {
      now: '2027-06-07T02:00:00.000Z',
      windowDays: 30,
    });
    expect(mgrFeed.llmCost).toBe(0);
    expect(mgrFeed.isL1Manager).toBe(true);
    expect(mgrFeed.items.find((i) => i.id === 'shift-understaffed')).toMatchObject({
      category: 'shift_understaffed',
      bucket: 'within_7d',
      severity: 'critical',
      count: 1,
      href: '/hr/my',
    });
    expect(mgrFeed.items.some((i) => i.id === 'overtime-cap-risk')).toBe(false);
  }, 180_000);
});
