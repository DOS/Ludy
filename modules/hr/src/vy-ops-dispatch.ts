// SPDX-License-Identifier: AGPL-3.0-only
// Wave 40-4 Vy -> HR PDPL-safe operational dispatch v1 (#13968).
// Security & PDPL boundary:
// - Strictly human owner/admin callers (`member_vy_sealed_closed` and `mcp_sealed_closed` enforced in code + RLS).
// - Mirrors `hr_operations_pulse` cross-admin (403) and NULL-owner (409 ROUTINE_OWNER_INELIGIBLE) checks.
// - Zero migrations, zero shared-core edits, zero new tables.
// - All 4 monthly SME packs return strictly aggregate counts, closed enums, ephemeral aliases (E1..En),
//   and day buckets. Zero salaries, zero CCCDs, zero employee names, zero raw employee UUIDs,
//   zero hr_contract text, zero sensitive journey items (`is_sensitive = true`), and zero undisclosed
//   exit journey items (`journey_kind = 'exit' AND ended_on IS NULL`, #13735).
// - Optional `stageTasks: true` stages PDPL-safe internal review tasks via `ctx.run('kernel.task.create', ...)`.
// - Zero auto-approve, zero auto-terminate, zero outbound Email/Zalo/SMS sends.
import { sql } from 'kysely';
import {
  HR_VY_OPS_ALERTS_MAX,
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_DISPATCH_KINDS,
  HR_VY_OPS_READINESS_QUERY,
  vietnamToday,
  zHrVyOpsDispatchInput,
  zHrVyOpsDispatchResult,
  zHrVyOpsReadinessInput,
  zHrVyOpsReadinessResult,
  type HrContractLifecycleQueueView,
  type HrPayrollGuidedStateResult,
  type HrProbationDueQueueView,
  type HrVyOpsAlertKind,
  type HrVyOpsAttendanceTriagePack,
  type HrVyOpsDayBucket,
  type HrVyOpsDispatchInput,
  type HrVyOpsDispatchResult,
  type HrVyOpsDraftTaskSpec,
  type HrVyOpsJourneyGapsPack,
  type HrVyOpsLifecycleAlertItem,
  type HrVyOpsPackPayload,
  type HrVyOpsPayrollClosePack,
  type HrVyOpsProbationContractPack,
  type HrVyOpsReadinessInput,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql } from './employees.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';

const HR_READINESS_HINT_ACTIVE_VI =
  'Vy sẵn sàng tổng hợp 4 gói vận hành nhân sự an toàn PDPL; không gửi lương, CCCD, tên nhân viên hay nội dung hợp đồng cho AI.';
const HR_READINESS_HINT_ACTIVE_EN =
  'Vy is ready to prepare 4 PDPL-safe HR operations packs; zero salaries, ID numbers, names, or contract text are sent to AI.';
const HR_READINESS_HINT_OFF_VI =
  'Ứng dụng Nhân sự hiện đang tắt cho tổ chức này. Quản trị viên có thể bật lại trong Cài đặt -> Ứng dụng.';
const HR_READINESS_HINT_OFF_EN =
  'The HR app is currently disabled for this organization. An admin can re-enable it in Settings -> Apps.';

function assertHrVyOpsHumanManager(
  ctx: Pick<QueryContext | CommandContext, 'actor' | 'role'>,
  expectedOwnerUserId?: string | null,
): string {
  if (ctx.actor.type === 'agent') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đăng nhập trực tiếp mới được điều phối tác vụ nhân sự',
      { rule: 'member_vy_sealed_closed' },
    );
  }
  if (ctx.actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới được điều phối tác vụ nhân sự',
    );
  }
  if (ctx.actor.mcp) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Kết nối MCP không được phép điều phối tác vụ vận hành nhân sự',
      { rule: 'mcp_sealed_closed' },
    );
  }
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới xem và điều phối được gói vận hành nhân sự này',
    );
  }
  if (expectedOwnerUserId === null) {
    throw new DomainError(
      'ROUTINE_OWNER_INELIGIBLE',
      409,
      'Chủ sở hữu tác vụ nhân sự riêng tư không còn hợp lệ',
      { haltReason: 'owner_removed' },
    );
  }
  if (
    expectedOwnerUserId !== undefined &&
    expectedOwnerUserId.toLowerCase() !== ctx.actor.userId.toLowerCase()
  ) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ người phụ trách mới có thể chạy tác vụ nhân sự riêng tư này',
    );
  }
  return ctx.actor.userId;
}

async function resolveOptionalLegalEntity(
  ctx: Pick<QueryContext | CommandContext, 'trx' | 'orgId'>,
  legalEntityId: string | undefined,
): Promise<string | null> {
  if (legalEntityId === undefined) return null;
  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entity) {
    throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
  }
  await assertLegalEntityAllowed(ctx, entity.id);
  return entity.id;
}

function dayBucketOf(daysRemaining: number): HrVyOpsDayBucket {
  if (daysRemaining < 0) return 'overdue';
  if (daysRemaining <= 7) return 'd0_7';
  if (daysRemaining <= 14) return 'd8_14';
  if (daysRemaining <= 30) return 'd15_30';
  return 'd31_90';
}

function buildPayrollClosePack(
  month: string,
  state: HrPayrollGuidedStateResult,
): HrVyOpsPayrollClosePack {
  return {
    kind: 'payroll_close_readiness_pack',
    month,
    runState: state.inputs.run.status,
    recommendedStep: state.recommendedStep,
    approvable: state.inputs.run.approvable,
    headcount: state.inputs.run.headcount,
    obstacles: [...state.inputs.run.obstacles],
    unsyncedSources: {
      timesheetStatus: state.inputs.sources.timesheetStatus,
      leavePending: state.inputs.sources.leavePending,
      overtimePending: state.inputs.sources.overtimePending,
      stage6bPendingSync: state.inputs.sources.stage6bPendingSync,
      unsyncedCommissions: state.inputs.sources.unsyncedCommissions,
      scheduledPayChangesDue: state.inputs.sources.scheduledPayChangesDue,
    },
    onboardingBlockersCount: state.inputs.onboardingBlockersTotal,
    variance: {
      hasRun: state.variance.hasRun,
      totalRowCount: state.variance.totalRowCount,
      flaggedCount: state.finalize.flaggedCount,
      staleCount: state.finalize.staleCount,
      refusedCount: state.finalize.refusedCount,
      blockingRulesCount: state.finalize.blockingRulesCount,
      checks: state.variance.checks.map((c) => ({
        code: c.code,
        severity: c.severity,
        count: c.count,
      })),
    },
    payslips: {
      eligibleCount: state.finalize.payslips.receipts.eligibleCount,
      publishedCount: state.finalize.payslips.receipts.publishedCount,
      confirmedCount: state.finalize.payslips.receipts.confirmedCount,
      disputedCount: state.finalize.payslips.receipts.disputedCount,
      emailReadyToSend: state.finalize.payslips.email.readyToSend,
      emailFailed: state.finalize.payslips.email.failed,
      skippedNoEmail: state.finalize.payslips.email.skippedNoEmail,
    },
    payout: {
      payableCount: state.finalize.payout.payableCount,
      bankReadyCount: state.finalize.payout.bankReadyCount,
      missingBankCount: state.finalize.payout.missingBankCount,
      financeInstalled: state.finalize.payout.financeInstalled,
      glPosted: state.finalize.payout.glPosted,
    },
  };
}

function buildProbationContractPack(
  horizonDays: number,
  probation: HrProbationDueQueueView,
  contracts: HrContractLifecycleQueueView,
): HrVyOpsProbationContractPack {
  interface RawAlert {
    sortKey: string;
    days: number;
    kind: HrVyOpsAlertKind;
    mustConvertToIndefinite: boolean;
  }
  const raw: RawAlert[] = [];

  for (const item of probation.items) {
    const kind: HrVyOpsAlertKind =
      item.milestone === 'day_30_checkin'
        ? 'probation_day_30_checkin'
        : item.milestone === 'end_7d_warning'
          ? 'probation_end_7d_warning'
          : 'probation_overdue';
    raw.push({
      sortKey: `p:${item.employeeId}`,
      days: item.daysRemaining,
      kind,
      mustConvertToIndefinite: false,
    });
  }

  for (const item of contracts.items) {
    const kind: HrVyOpsAlertKind =
      item.milestone === 'fixed_term_expired'
        ? 'contract_expired'
        : item.milestone === 'fixed_term_expiring'
          ? 'contract_expiring'
          : 'addendum_pending';
    raw.push({
      sortKey: `c:${item.employeeId}`,
      days: item.daysDelta,
      kind,
      mustConvertToIndefinite: item.mustConvertToIndefinite,
    });
  }

  raw.sort((a, b) => a.days - b.days || a.kind.localeCompare(b.kind) || a.sortKey.localeCompare(b.sortKey));
  const truncated = raw.length > HR_VY_OPS_ALERTS_MAX;
  const sliced = raw.slice(0, HR_VY_OPS_ALERTS_MAX);

  // Assign ephemeral aliases strictly per employee key within this response; never emit employee UUIDs or names.
  const aliasByKey = new Map<string, string>();
  let nextIdx = 1;
  const alerts: HrVyOpsLifecycleAlertItem[] = sliced.map((entry) => {
    const empKey = entry.sortKey.slice(2);
    let alias = aliasByKey.get(empKey);
    if (!alias) {
      alias = `E${nextIdx}`;
      nextIdx += 1;
      aliasByKey.set(empKey, alias);
    }
    return {
      alias,
      kind: entry.kind,
      dayBucket: dayBucketOf(entry.days),
      mustConvertToIndefinite: entry.mustConvertToIndefinite,
    };
  });

  return {
    kind: 'probation_contract_renewal_pack',
    horizonDays,
    counts: {
      probationDay30Count: probation.day30Count,
      probationEndWarningCount: probation.endWarningCount,
      probationOverdueCount: probation.overdueCount,
      contractExpiredCount: contracts.fixedTermExpiredCount,
      contractExpiringCount: contracts.fixedTermExpiringCount,
      addendumPendingCount: contracts.addendumPendingCount,
      art20MustConvertCount: contracts.mustConvertCount,
    },
    alerts,
    truncated,
  };
}

async function buildJourneyGapsPack(
  ctx: CommandContext,
  legalEntityId: string | null,
  asOf: string,
  journeyFilter: 'all' | 'onboarding' | 'exit',
): Promise<HrVyOpsJourneyGapsPack> {
  // Strictly mirrors #13735 and mcp_journey_gaps:
  // excludes is_sensitive = true, erased employees, and undisclosed exits (ended_on IS NULL).
  const { rows } = await sql<{
    journey_kind: 'onboarding' | 'exit';
    milestone: HrVyOpsJourneyGapsPack['byMilestone'][number]['milestone'];
    owner_role: HrVyOpsJourneyGapsPack['byOwnerRole'][number]['ownerRole'];
    is_overdue: boolean;
  }>`
    SELECT
      j.journey_kind,
      j.milestone,
      j.owner_role,
      (j.due_on IS NOT NULL AND j.due_on < ${asOf}::date) AS is_overdue
    FROM ludy_hr.employee_journey_item j
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = j.org_id AND e.id = j.employee_id
    WHERE j.org_id = ${ctx.orgId}::uuid
      AND e.org_id = ${ctx.orgId}::uuid
      AND j.status = 'pending'
      AND j.is_sensitive = false
      AND e.erased_at IS NULL
      AND (j.journey_kind <> 'exit' OR e.ended_on IS NOT NULL)
      AND ${legalEntityScopeSql('j.legal_entity_id')}
      AND ${legalEntityScopeSql('e.legal_entity_id')}
      ${legalEntityId !== null ? sql`AND j.legal_entity_id = ${legalEntityId}::uuid AND e.legal_entity_id = ${legalEntityId}::uuid` : sql``}
      ${journeyFilter !== 'all' ? sql`AND j.journey_kind = ${journeyFilter}::text` : sql``}
  `.execute(ctx.trx);

  let totalPending = 0;
  let totalOverdue = 0;
  let onboardingPending = 0;
  let onboardingOverdue = 0;
  let exitPending = 0;
  let exitOverdue = 0;

  const byMilestoneMap = new Map<HrVyOpsJourneyGapsPack['byMilestone'][number]['milestone'], { pending: number; overdue: number }>();
  const byOwnerMap = new Map<HrVyOpsJourneyGapsPack['byOwnerRole'][number]['ownerRole'], { pending: number; overdue: number }>();

  for (const row of rows) {
    totalPending += 1;
    const od = row.is_overdue === true ? 1 : 0;
    totalOverdue += od;
    if (row.journey_kind === 'onboarding') {
      onboardingPending += 1;
      onboardingOverdue += od;
    } else {
      exitPending += 1;
      exitOverdue += od;
    }

    const ms = byMilestoneMap.get(row.milestone) ?? { pending: 0, overdue: 0 };
    ms.pending += 1;
    ms.overdue += od;
    byMilestoneMap.set(row.milestone, ms);

    const ow = byOwnerMap.get(row.owner_role) ?? { pending: 0, overdue: 0 };
    ow.pending += 1;
    ow.overdue += od;
    byOwnerMap.set(row.owner_role, ow);
  }

  return {
    kind: 'onboarding_offboarding_gaps_pack',
    journeyFilter,
    counts: {
      totalPending,
      totalOverdue,
      onboardingPending,
      onboardingOverdue,
      exitPending,
      exitOverdue,
    },
    byMilestone: [...byMilestoneMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([milestone, v]) => ({ milestone, pending: v.pending, overdue: v.overdue })),
    byOwnerRole: [...byOwnerMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ownerRole, v]) => ({ ownerRole, pending: v.pending, overdue: v.overdue })),
  };
}

async function buildAttendanceTriagePack(
  ctx: CommandContext,
  legalEntityId: string | null,
): Promise<HrVyOpsAttendanceTriagePack> {
  const leCond = (col: string) =>
    legalEntityId !== null ? sql`AND ${sql.ref(col)} = ${legalEntityId}::uuid` : sql``;

  const { rows } = await sql<{
    leave_cnt: string;
    ot_cnt: string;
    corr_cnt: string;
    swap_cnt: string;
    trip_cnt: string;
    profile_cnt: string;
    letter_cnt: string;
  }>`
    SELECT
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.leave_request r
        WHERE r.org_id = ${ctx.orgId}::uuid AND r.status IN ('pending_l1', 'pending_final')
          AND ${legalEntityScopeSql('r.legal_entity_id')} ${leCond('r.legal_entity_id')}) AS leave_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.overtime_request ot
        WHERE ot.org_id = ${ctx.orgId}::uuid AND ot.status IN ('pending_l1', 'pending_final')
          AND ${legalEntityScopeSql('ot.legal_entity_id')} ${leCond('ot.legal_entity_id')}) AS ot_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.attendance_correction_request c
        WHERE c.org_id = ${ctx.orgId}::uuid AND c.status IN ('pending', 'pending_l1', 'pending_final')
          AND ${legalEntityScopeSql('c.legal_entity_id')} ${leCond('c.legal_entity_id')}) AS corr_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.shift_swap_request s
        WHERE s.org_id = ${ctx.orgId}::uuid AND s.status = 'pending'
          AND ${legalEntityScopeSql('s.legal_entity_id')} ${leCond('s.legal_entity_id')}) AS swap_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.business_trip_request t
        WHERE t.org_id = ${ctx.orgId}::uuid AND t.status IN ('pending_l1', 'pending_final')
          AND ${legalEntityScopeSql('t.legal_entity_id')} ${leCond('t.legal_entity_id')}) AS trip_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.employee_profile_change_request p
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = p.org_id AND e.id = p.employee_id
        WHERE p.org_id = ${ctx.orgId}::uuid AND p.status = 'pending' AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('p.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('p.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS profile_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.employment_letter_request l
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = l.org_id AND e.id = l.employee_id
        WHERE l.org_id = ${ctx.orgId}::uuid AND l.status = 'pending' AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('l.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('l.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS letter_cnt
  `.execute(ctx.trx);

  const row = rows[0];
  const counts = {
    leave: Number(row?.leave_cnt ?? 0),
    overtime: Number(row?.ot_cnt ?? 0),
    attendanceCorrection: Number(row?.corr_cnt ?? 0),
    shiftSwap: Number(row?.swap_cnt ?? 0),
    businessTrip: Number(row?.trip_cnt ?? 0),
    profileChange: Number(row?.profile_cnt ?? 0),
    employmentLetter: Number(row?.letter_cnt ?? 0),
  };
  const totalPending =
    counts.leave +
    counts.overtime +
    counts.attendanceCorrection +
    counts.shiftSwap +
    counts.businessTrip +
    counts.profileChange +
    counts.employmentLetter;

  return {
    kind: 'attendance_approval_triage_pack',
    totalPending,
    counts,
  };
}

function draftTasksForPack(pack: HrVyOpsPackPayload): HrVyOpsDraftTaskSpec[] {
  switch (pack.kind) {
    case 'payroll_close_readiness_pack': {
      const blockers =
        pack.obstacles.length +
        pack.onboardingBlockersCount +
        pack.variance.flaggedCount +
        pack.variance.refusedCount +
        pack.variance.blockingRulesCount;
      if (blockers === 0 && pack.unsyncedSources.leavePending + pack.unsyncedSources.overtimePending === 0) {
        return [];
      }
      return [
        {
          key: 'payroll.close_review',
          titleVi: `Rà soát điểm chặn chốt lương tháng ${pack.month} (${blockers} mục)`,
          titleEn: `Review payroll close blockers for ${pack.month} (${blockers} items)`,
          priority: pack.variance.blockingRulesCount > 0 || pack.variance.refusedCount > 0 ? 'high' : 'medium',
          count: blockers,
        },
      ];
    }
    case 'probation_contract_renewal_pack': {
      const tasks: HrVyOpsDraftTaskSpec[] = [];
      const probCount = pack.counts.probationOverdueCount + pack.counts.probationEndWarningCount;
      if (probCount > 0) {
        tasks.push({
          key: 'probation.review_due',
          titleVi: `Đánh giá thử việc sắp/quá hạn (${probCount} hồ sơ ẩn danh)`,
          titleEn: `Review due/overdue probation cases (${probCount} anonymized)`,
          priority: pack.counts.probationOverdueCount > 0 ? 'high' : 'medium',
          count: probCount,
        });
      }
      const contractCount =
        pack.counts.contractExpiredCount + pack.counts.contractExpiringCount + pack.counts.addendumPendingCount;
      if (contractCount > 0) {
        tasks.push({
          key: 'contract.art20_review',
          titleVi: `Rà soát gia hạn/chuyển HĐ Điều 20 (${contractCount} cảnh báo, ${pack.counts.art20MustConvertCount} cần chuyển KXDTH)`,
          titleEn: `Review Art. 20 contract renewals (${contractCount} alerts, ${pack.counts.art20MustConvertCount} must convert)`,
          priority: pack.counts.contractExpiredCount > 0 || pack.counts.art20MustConvertCount > 0 ? 'high' : 'medium',
          count: contractCount,
        });
      }
      return tasks;
    }
    case 'onboarding_offboarding_gaps_pack': {
      if (pack.counts.totalPending === 0) return [];
      return [
        {
          key: 'journey.gaps_review',
          titleVi: `Hoàn thiện ${pack.counts.totalPending} bước hành trình (${pack.counts.totalOverdue} quá hạn)`,
          titleEn: `Complete ${pack.counts.totalPending} journey steps (${pack.counts.totalOverdue} overdue)`,
          priority: pack.counts.totalOverdue > 0 ? 'high' : 'medium',
          count: pack.counts.totalPending,
        },
      ];
    }
    case 'attendance_approval_triage_pack': {
      if (pack.totalPending === 0) return [];
      return [
        {
          key: 'attendance.approvals_review',
          titleVi: `Rà soát ${pack.totalPending} đơn nhân sự/chấm công đang chờ duyệt`,
          titleEn: `Review ${pack.totalPending} pending HR and attendance approvals`,
          priority: pack.totalPending >= 10 ? 'high' : 'medium',
          count: pack.totalPending,
        },
      ];
    }
  }
}

function summarizePack(pack: HrVyOpsPackPayload): { summaryVi: string; summaryEn: string } {
  switch (pack.kind) {
    case 'payroll_close_readiness_pack':
      return {
        summaryVi: `Chốt lương ${pack.month}: trạng thái ${pack.runState}, ${pack.onboardingBlockersCount} thiếu hồ sơ, ${pack.variance.flaggedCount} dòng cảnh báo, ${pack.variance.blockingRulesCount} lỗi chặn, ${pack.unsyncedSources.leavePending} đơn phép và ${pack.unsyncedSources.overtimePending} đơn tăng ca chờ đồng bộ.`,
        summaryEn: `Payroll close ${pack.month}: state ${pack.runState}, ${pack.onboardingBlockersCount} onboarding blockers, ${pack.variance.flaggedCount} flagged lines, ${pack.variance.blockingRulesCount} blocking rules, ${pack.unsyncedSources.leavePending} pending leave and ${pack.unsyncedSources.overtimePending} pending OT.`,
      };
    case 'probation_contract_renewal_pack':
      return {
        summaryVi: `Thử việc & HĐ (${pack.horizonDays} ngày): ${pack.counts.probationOverdueCount} thử việc quá hạn, ${pack.counts.probationEndWarningCount} sắp hết hạn, ${pack.counts.contractExpiredCount} HĐ hết hạn, ${pack.counts.contractExpiringCount} sắp hết hạn, ${pack.counts.art20MustConvertCount} trường hợp cần rà soát chuyển KXDTH (Điều 20).`,
        summaryEn: `Probation & contracts (${pack.horizonDays}d): ${pack.counts.probationOverdueCount} overdue probation, ${pack.counts.probationEndWarningCount} ending soon, ${pack.counts.contractExpiredCount} expired contracts, ${pack.counts.contractExpiringCount} expiring, ${pack.counts.art20MustConvertCount} Art. 20 conversion reviews.`,
      };
    case 'onboarding_offboarding_gaps_pack':
      return {
        summaryVi: `Hành trình nhân sự (chỉ mục không nhạy cảm và nghỉ việc đã công bố): ${pack.counts.totalPending} bước chưa xong (${pack.counts.totalOverdue} quá hạn); nhận việc ${pack.counts.onboardingPending}, nghỉ việc ${pack.counts.exitPending}.`,
        summaryEn: `HR journeys (non-sensitive & disclosed exits only): ${pack.counts.totalPending} pending steps (${pack.counts.totalOverdue} overdue); onboarding ${pack.counts.onboardingPending}, exit ${pack.counts.exitPending}.`,
      };
    case 'attendance_approval_triage_pack':
      return {
        summaryVi: `Phân loại đơn chờ duyệt: tổng ${pack.totalPending} (nghỉ phép ${pack.counts.leave}, tăng ca ${pack.counts.overtime}, điều chỉnh công ${pack.counts.attendanceCorrection}, đổi ca ${pack.counts.shiftSwap}, công tác ${pack.counts.businessTrip}, hồ sơ ${pack.counts.profileChange}, xác nhận ${pack.counts.employmentLetter}).`,
        summaryEn: `Approval triage: ${pack.totalPending} pending (leave ${pack.counts.leave}, OT ${pack.counts.overtime}, corrections ${pack.counts.attendanceCorrection}, shift swap ${pack.counts.shiftSwap}, trips ${pack.counts.businessTrip}, profile ${pack.counts.profileChange}, letters ${pack.counts.employmentLetter}).`,
      };
  }
}

export const hrVyOpsReadiness = defineQuery({
  name: HR_VY_OPS_READINESS_QUERY,
  input: zHrVyOpsReadinessInput,
  access: MANAGERS,
  handler: async (ctx, input: HrVyOpsReadinessInput): Promise<HrVyOpsReadinessResult> => {
    assertHrVyOpsHumanManager(ctx, input.expectedOwnerUserId);
    await resolveOptionalLegalEntity(ctx, input.legalEntityId);

    const appEnabled = ctx.appEnabled
      ? await ctx.appEnabled('hr')
      : ctx.installed('hr');
    const meta = await readHrSelfAiMeta(ctx, false);

    return zHrVyOpsReadinessResult.parse({
      coworkerKey: 'finance',
      appEnabled,
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      supportedPacks: [...HR_VY_OPS_DISPATCH_KINDS],
      actionHintVi: appEnabled ? HR_READINESS_HINT_ACTIVE_VI : HR_READINESS_HINT_OFF_VI,
      actionHintEn: appEnabled ? HR_READINESS_HINT_ACTIVE_EN : HR_READINESS_HINT_OFF_EN,
    });
  },
});

export const hrVyOpsDispatch = defineCommand({
  name: HR_VY_OPS_DISPATCH_COMMAND,
  input: zHrVyOpsDispatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  // Delegates optional internal review task creation via ctx.run('kernel.task.create', ...), so omits `writes`.
  handler: async (ctx, rawInput: HrVyOpsDispatchInput): Promise<HrVyOpsDispatchResult> => {
    const input = zHrVyOpsDispatchInput.parse(rawInput);
    assertHrVyOpsHumanManager(ctx, input.expectedOwnerUserId);
    const legalEntityId = await resolveOptionalLegalEntity(ctx, input.legalEntityId);
    const asOf = vietnamToday(new Date());
    const month = input.month ?? asOf.slice(0, 7);

    let pack: HrVyOpsPackPayload;
    switch (input.kind) {
      case 'payroll_close_readiness_pack': {
        const res = await ctx.query<HrPayrollGuidedStateResult>('hr.payroll.guided.state', {
          month,
          ...(legalEntityId !== null ? { legalEntityId } : {}),
        });
        if (res.status !== 'ok') {
          throw new DomainError('MODULE_OFF', 404, HR_READINESS_HINT_OFF_VI);
        }
        pack = buildPayrollClosePack(month, res.value);
        break;
      }
      case 'probation_contract_renewal_pack': {
        const [probRes, contractRes] = await Promise.all([
          ctx.query<HrProbationDueQueueView>('hr.probation.due_queue', {
            horizonDays: Math.min(input.horizonDays, 60),
            ...(legalEntityId !== null ? { legalEntityId } : {}),
          }),
          ctx.query<HrContractLifecycleQueueView>('hr.contract.lifecycle_queue', {
            horizonDays: input.horizonDays,
            ...(legalEntityId !== null ? { legalEntityId } : {}),
          }),
        ]);
        if (probRes.status !== 'ok' || contractRes.status !== 'ok') {
          throw new DomainError('MODULE_OFF', 404, HR_READINESS_HINT_OFF_VI);
        }
        pack = buildProbationContractPack(input.horizonDays, probRes.value, contractRes.value);
        break;
      }
      case 'onboarding_offboarding_gaps_pack': {
        pack = await buildJourneyGapsPack(ctx, legalEntityId, asOf, input.journeyFilter);
        break;
      }
      case 'attendance_approval_triage_pack': {
        pack = await buildAttendanceTriagePack(ctx, legalEntityId);
        break;
      }
    }

    const draftTasks = draftTasksForPack(pack);
    const { summaryVi, summaryEn } = summarizePack(pack);
    const stagedTaskIds: string[] = [];

    if (input.stageTasks && draftTasks.length > 0) {
      for (const task of draftTasks) {
        const created = await ctx.run<{ taskId: string }>('kernel.task.create', {
          title: input.language === 'en' ? task.titleEn : task.titleVi,
          description: input.language === 'en' ? summaryEn : summaryVi,
          assigneePositionId: null,
        });
        stagedTaskIds.push(created.taskId);
      }
    }

    ctx.audit({
      dispatch_kind: input.kind,
      legal_entity_id: legalEntityId,
      as_of: asOf,
      draft_task_count: draftTasks.length,
      staged_task_count: stagedTaskIds.length,
      auto_approved: 0,
      auto_terminated: 0,
      outbound_sends_created: 0,
      tainted: Boolean(input.taintedAiInput),
    });

    return zHrVyOpsDispatchResult.parse({
      kind: input.kind,
      asOf,
      legalEntityId,
      pack,
      draftTasks,
      stagedTaskIds,
      summaryVi,
      summaryEn,
      rationale: null,
      ai: 'off',
      fallback: false,
      tainted: Boolean(input.taintedAiInput),
      requiresHumanApproval: true,
      autoApproved: 0,
      autoTerminated: 0,
      outboundSendsCreated: 0,
    });
  },
});

export const hrVyOpsDispatchCommands: CommandDef<any, any>[] = [hrVyOpsDispatch];
export const hrVyOpsDispatchQueries: QueryDef<any, any>[] = [hrVyOpsReadiness];
