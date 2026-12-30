// SPDX-License-Identifier: AGPL-3.0-only
// Wave 40-4 Vy -> HR PDPL-safe operational dispatch v1 (#13968).
// Security & PDPL boundary:
// - Strictly human owner/admin callers (`member_vy_sealed_closed` and `mcp_sealed_closed` enforced).
// - Mirrors `hr_operations_pulse` cross-admin (403) and NULL-owner (409 ROUTINE_OWNER_INELIGIBLE) checks.
// - Zero migrations, zero shared-core edits, zero new tables.
// - All 4 monthly SME packs return strictly aggregate counts, closed enums, ephemeral aliases (E1..En),
//   and day buckets. Zero salaries, zero CCCDs, zero employee names, zero raw employee UUIDs,
//   zero hr_contract text, zero sensitive journey items (`is_sensitive = true`), and zero undisclosed
//   exit journey items (`journey_kind = 'exit' AND ended_on IS NULL`, #13735).
// - Reads `computePayrollGuidedStateCore` directly (never calls sensitive queries via ctx.query) and
//   runs aggregate-only SQL for probation/contract (full 1..90 day range), journey gaps (GROUP BY in DB),
//   and attendance approval triage (`erased_at IS NULL` across all 7 tables).
// - Optional `stageTasks: true` creates ONLY a generic, zero-count, zero-PII admin-only reminder via
//   `ctx.run('kernel.task.create', ...)` so org-visible tasks never leak HR counts to members/viewers.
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
  type HrPayrollGuidedStateResult,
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
import { computePayrollGuidedStateCore } from './payroll-guided.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';

const HR_READINESS_HINT_ACTIVE_VI =
  'Vy sẵn sàng tổng hợp 4 gói vận hành nhân sự an toàn PDPL; không gửi lương, CCCD, tên nhân viên hay nội dung hợp đồng cho AI.';
const HR_READINESS_HINT_ACTIVE_EN =
  'Vy is ready to prepare 4 PDPL-safe HR operations packs; zero salaries, ID numbers, names, or contract text are sent to AI.';
const HR_READINESS_HINT_OFF_VI =
  'Ứng dụng Nhân sự hiện đang tắt cho tổ chức này. Quản trị viên có thể bật lại trong Cài đặt -> Ứng dụng.';
const HR_READINESS_HINT_OFF_EN =
  'The HR app is currently disabled for this organization. An admin can re-enable it in Settings -> Apps.';

// Generic zero-count reminder for org-visible ludy_kernel.task rows so members/viewers/other branches
// never infer HR blockers, Art. 20 conversions, probation issues, or disclosed exits from shared tasks.
const SHARED_TASK_TITLE_VI = 'Kiểm tra gói vận hành Nhân sự (chỉ quản trị viên)';
const SHARED_TASK_TITLE_EN = 'Review HR operations pack (admin only)';
const SHARED_TASK_DESC_VI =
  'Có hạng mục vận hành Nhân sự cần chủ sở hữu hoặc quản trị viên rà soát trong màn hình Nhân sự. Chi tiết và số lượng được ẩn khỏi đầu việc dùng chung để bảo vệ dữ liệu PDPL.';
const SHARED_TASK_DESC_EN =
  'An HR operations pack is ready for owner or admin review inside the HR app. Counts and details are omitted from shared tasks to protect PDPL privacy.';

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

async function buildProbationContractPack(
  ctx: CommandContext,
  legalEntityId: string | null,
  asOf: string,
  horizonDays: number,
): Promise<HrVyOpsProbationContractPack> {
  // Direct aggregate-only SQL supporting the full 1..90 day horizon without ever selecting
  // display names, salaries, CCCDs, bank codes, or hr_contract text into Node.js.
  const { rows } = await sql<{
    probation_day_30_count: string;
    probation_end_warning_count: string;
    probation_overdue_count: string;
    contract_expired_count: string;
    contract_expiring_count: string;
    addendum_pending_count: string;
    art20_must_convert_count: string;
    alerts: Array<{
      alias: string;
      kind: HrVyOpsAlertKind;
      days_until: number;
      must_convert: boolean;
    }>;
    total_alerts: string;
  }>`
    WITH latest_probation_review AS (
      SELECT DISTINCT ON (pr.employee_id)
        pr.employee_id,
        pr.decision,
        pr.decided_at,
        pr.period_start,
        pr.period_end,
        pr.probation_end_on,
        pr.extended_until
      FROM ludy_hr.probation_review pr
      WHERE pr.org_id = ${ctx.orgId}::uuid
        AND ${legalEntityScopeSql('pr.legal_entity_id')}
        ${legalEntityId !== null ? sql`AND pr.legal_entity_id = ${legalEntityId}::uuid` : sql``}
      ORDER BY pr.employee_id ASC, pr.decided_at DESC, pr.created_at DESC, pr.id DESC
    ),
    latest_emp AS (
      SELECT DISTINCT ON (pe.employee_id)
        pe.employee_id,
        pe.effective_from,
        pe.contract_type,
        pe.term_months,
        pe.fixed_term_sequence,
        CASE
          WHEN pe.probation_end_on IS NULL THEN NULL
          WHEN lpr.decision IN ('pass', 'terminate') AND NOT EXISTS (
            SELECT 1 FROM ludy_hr.payroll_employment conv
            WHERE conv.org_id = ${ctx.orgId}::uuid
              AND conv.employee_id = pe.employee_id
              AND conv.probation_end_on IS NULL
              AND (
                conv.effective_from > coalesce(lpr.extended_until, lpr.probation_end_on, lpr.period_end)
                OR (lpr.decided_at IS NOT NULL AND conv.created_at > lpr.decided_at AND conv.effective_from > lpr.period_start)
              )
          ) THEN NULL
          WHEN lpr.decision = 'extend' AND NOT EXISTS (
            SELECT 1 FROM ludy_hr.payroll_employment conv
            WHERE conv.org_id = ${ctx.orgId}::uuid
              AND conv.employee_id = pe.employee_id
              AND conv.probation_end_on IS NULL
              AND (
                conv.effective_from > coalesce(lpr.extended_until, lpr.probation_end_on, lpr.period_end)
                OR (lpr.decided_at IS NOT NULL AND conv.created_at > lpr.decided_at AND conv.effective_from > lpr.period_start)
              )
          ) THEN coalesce(lpr.extended_until, pe.probation_end_on)
          ELSE pe.probation_end_on
        END AS effective_probation_end_on,
        pe.contract_end_on AS raw_contract_end_on,
        CASE
          WHEN pe.contract_type = 'fixed_term' THEN
            coalesce(
              pe.contract_end_on,
              CASE
                WHEN pe.term_months IS NOT NULL
                  THEN (pe.effective_from + pg_catalog.make_interval(months => pe.term_months) - interval '1 day')::date
                ELSE NULL
              END
            )
          WHEN pe.contract_type = 'none' AND pe.probation_end_on IS NULL AND pe.contract_end_on IS NOT NULL
            THEN pe.contract_end_on
          ELSE NULL
        END AS effective_contract_end_on
      FROM ludy_hr.payroll_employment pe
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = pe.org_id
       AND e.id = pe.employee_id
       AND e.legal_entity_id = pe.legal_entity_id
      LEFT JOIN latest_probation_review lpr
        ON lpr.employee_id = pe.employee_id
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND e.org_id = ${ctx.orgId}::uuid
        AND e.status = 'active'
        AND e.erased_at IS NULL
        AND pe.effective_from <= ${asOf}::date
        AND ${legalEntityScopeSql('e.legal_entity_id')}
        AND ${legalEntityScopeSql('pe.legal_entity_id')}
        ${legalEntityId !== null ? sql`AND e.legal_entity_id = ${legalEntityId}::uuid AND pe.legal_entity_id = ${legalEntityId}::uuid` : sql``}
      ORDER BY pe.employee_id ASC, pe.effective_from DESC, pe.created_at DESC, pe.id DESC
    ),
    fixed_term_counts AS (
      SELECT pe.employee_id, pg_catalog.count(*) AS ft_cnt
      FROM ludy_hr.payroll_employment pe
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = pe.org_id AND e.id = pe.employee_id
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND e.org_id = ${ctx.orgId}::uuid
        AND e.status = 'active'
        AND e.erased_at IS NULL
        AND pe.contract_type = 'fixed_term'
        AND ${legalEntityScopeSql('e.legal_entity_id')}
        AND ${legalEntityScopeSql('pe.legal_entity_id')}
        ${legalEntityId !== null ? sql`AND e.legal_entity_id = ${legalEntityId}::uuid AND pe.legal_entity_id = ${legalEntityId}::uuid` : sql``}
      GROUP BY pe.employee_id
    ),
    raw_alerts AS (
      SELECT
        le.employee_id,
        CASE
          WHEN (le.effective_probation_end_on - ${asOf}::date) < 0 THEN 'probation_overdue'::text
          WHEN (le.effective_probation_end_on - ${asOf}::date) <= 7 THEN 'probation_end_7d_warning'::text
          ELSE 'probation_day_30_checkin'::text
        END AS kind,
        (le.effective_probation_end_on - ${asOf}::date)::integer AS days_until,
        false AS must_convert
      FROM latest_emp le
      WHERE le.effective_probation_end_on IS NOT NULL
        AND le.effective_probation_end_on <= (${asOf}::date + ${horizonDays}::integer)
        AND NOT EXISTS (
          SELECT 1 FROM ludy_hr.payroll_employment fut
          WHERE fut.org_id = ${ctx.orgId}::uuid
            AND fut.employee_id = le.employee_id
            AND fut.effective_from > GREATEST(${asOf}::date, le.effective_probation_end_on)
            AND fut.probation_end_on IS NULL
        )
      UNION ALL
      SELECT
        le.employee_id,
        CASE
          WHEN (le.effective_contract_end_on - ${asOf}::date) < 0 THEN 'contract_expired'::text
          ELSE 'contract_expiring'::text
        END AS kind,
        (le.effective_contract_end_on - ${asOf}::date)::integer AS days_until,
        (le.contract_type = 'fixed_term' AND (coalesce(le.fixed_term_sequence, 0) >= 2 OR coalesce(ftc.ft_cnt, 0) >= 2)) AS must_convert
      FROM latest_emp le
      LEFT JOIN fixed_term_counts ftc ON ftc.employee_id = le.employee_id
      WHERE le.effective_contract_end_on IS NOT NULL
        AND le.effective_contract_end_on <= (${asOf}::date + ${horizonDays}::integer)
        AND NOT EXISTS (
          SELECT 1 FROM ludy_hr.payroll_employment fut
          WHERE fut.org_id = ${ctx.orgId}::uuid
            AND fut.employee_id = le.employee_id
            AND fut.effective_from > le.effective_from
            AND (
              fut.contract_end_on IS DISTINCT FROM le.raw_contract_end_on
              OR (le.raw_contract_end_on IS NOT NULL AND fut.effective_from > le.raw_contract_end_on)
            )
        )
      UNION ALL
      SELECT
        a.employee_id,
        'addendum_pending'::text AS kind,
        (a.effective_on - ${asOf}::date)::integer AS days_until,
        false AS must_convert
      FROM ludy_hr.contract_addendum a
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = a.org_id AND e.id = a.employee_id
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND e.org_id = ${ctx.orgId}::uuid
        AND e.status = 'active'
        AND e.erased_at IS NULL
        AND a.status = 'draft'
        AND ${legalEntityScopeSql('a.legal_entity_id')}
        AND ${legalEntityScopeSql('e.legal_entity_id')}
        ${legalEntityId !== null ? sql`AND a.legal_entity_id = ${legalEntityId}::uuid AND e.legal_entity_id = ${legalEntityId}::uuid` : sql``}
    ),
    ordered AS (
      SELECT
        employee_id,
        kind,
        days_until,
        must_convert,
        pg_catalog.row_number() OVER (ORDER BY days_until ASC, kind ASC, employee_id ASC) AS rn
      FROM raw_alerts
    ),
    top_rows AS (
      SELECT employee_id, kind, days_until, must_convert, rn
      FROM ordered
      WHERE rn <= ${HR_VY_OPS_ALERTS_MAX}::integer
    ),
    emp_first AS (
      SELECT employee_id, pg_catalog.min(rn) AS first_rn
      FROM top_rows
      GROUP BY employee_id
    ),
    emp_alias AS (
      SELECT employee_id, 'E' || (pg_catalog.row_number() OVER (ORDER BY first_rn ASC))::text AS alias
      FROM emp_first
    )
    SELECT
      (SELECT pg_catalog.count(*)::text FROM raw_alerts WHERE kind = 'probation_day_30_checkin') AS probation_day_30_count,
      (SELECT pg_catalog.count(*)::text FROM raw_alerts WHERE kind = 'probation_end_7d_warning') AS probation_end_warning_count,
      (SELECT pg_catalog.count(*)::text FROM raw_alerts WHERE kind = 'probation_overdue') AS probation_overdue_count,
      (SELECT pg_catalog.count(*)::text FROM raw_alerts WHERE kind = 'contract_expired') AS contract_expired_count,
      (SELECT pg_catalog.count(*)::text FROM raw_alerts WHERE kind = 'contract_expiring') AS contract_expiring_count,
      (SELECT pg_catalog.count(*)::text FROM raw_alerts WHERE kind = 'addendum_pending') AS addendum_pending_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::text FROM raw_alerts WHERE must_convert = true) AS art20_must_convert_count,
      (SELECT pg_catalog.count(*)::text FROM raw_alerts) AS total_alerts,
      (SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'alias', ea.alias,
          'kind', tr.kind,
          'days_until', tr.days_until,
          'must_convert', tr.must_convert
        ) ORDER BY tr.rn ASC
      ), '[]'::jsonb)
       FROM top_rows tr
       INNER JOIN emp_alias ea ON ea.employee_id = tr.employee_id) AS alerts
  `.execute(ctx.trx);

  const row = rows[0];
  const rawAlerts = Array.isArray(row?.alerts) ? row.alerts : [];
  const alerts: HrVyOpsLifecycleAlertItem[] = rawAlerts.map((item) => ({
    alias: item.alias,
    kind: item.kind,
    dayBucket: dayBucketOf(Number(item.days_until ?? 0)),
    mustConvertToIndefinite: item.must_convert === true,
  }));

  return {
    kind: 'probation_contract_renewal_pack',
    horizonDays,
    counts: {
      probationDay30Count: Number(row?.probation_day_30_count ?? 0),
      probationEndWarningCount: Number(row?.probation_end_warning_count ?? 0),
      probationOverdueCount: Number(row?.probation_overdue_count ?? 0),
      contractExpiredCount: Number(row?.contract_expired_count ?? 0),
      contractExpiringCount: Number(row?.contract_expiring_count ?? 0),
      addendumPendingCount: Number(row?.addendum_pending_count ?? 0),
      art20MustConvertCount: Number(row?.art20_must_convert_count ?? 0),
    },
    alerts,
    truncated: Number(row?.total_alerts ?? 0) > HR_VY_OPS_ALERTS_MAX,
  };
}

async function buildJourneyGapsPack(
  ctx: CommandContext,
  legalEntityId: string | null,
  asOf: string,
  journeyFilter: 'all' | 'onboarding' | 'exit',
): Promise<HrVyOpsJourneyGapsPack> {
  // Strictly aggregates inside PostgreSQL (GROUP BY + conditional COUNT) and mirrors #13735:
  // excludes is_sensitive = true, erased employees, and undisclosed exits (ended_on IS NULL).
  const { rows } = await sql<{
    counts: {
      totalPending: number;
      totalOverdue: number;
      onboardingPending: number;
      onboardingOverdue: number;
      exitPending: number;
      exitOverdue: number;
    };
    byMilestone: HrVyOpsJourneyGapsPack['byMilestone'];
    byOwnerRole: HrVyOpsJourneyGapsPack['byOwnerRole'];
  }>`
    WITH visible_gaps AS (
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
    )
    SELECT
      (SELECT pg_catalog.jsonb_build_object(
        'totalPending', pg_catalog.count(*),
        'totalOverdue', pg_catalog.count(*) FILTER (WHERE is_overdue),
        'onboardingPending', pg_catalog.count(*) FILTER (WHERE journey_kind = 'onboarding'),
        'onboardingOverdue', pg_catalog.count(*) FILTER (WHERE journey_kind = 'onboarding' AND is_overdue),
        'exitPending', pg_catalog.count(*) FILTER (WHERE journey_kind = 'exit'),
        'exitOverdue', pg_catalog.count(*) FILTER (WHERE journey_kind = 'exit' AND is_overdue)
      ) FROM visible_gaps) AS counts,
      (SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'milestone', m.milestone,
          'pending', m.pending,
          'overdue', m.overdue
        ) ORDER BY m.milestone ASC
      ), '[]'::jsonb)
       FROM (
         SELECT milestone, pg_catalog.count(*) AS pending, pg_catalog.count(*) FILTER (WHERE is_overdue) AS overdue
         FROM visible_gaps
         GROUP BY milestone
       ) m) AS "byMilestone",
      (SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'ownerRole', o.owner_role,
          'pending', o.pending,
          'overdue', o.overdue
        ) ORDER BY o.owner_role ASC
      ), '[]'::jsonb)
       FROM (
         SELECT owner_role, pg_catalog.count(*) AS pending, pg_catalog.count(*) FILTER (WHERE is_overdue) AS overdue
         FROM visible_gaps
         GROUP BY owner_role
       ) o) AS "byOwnerRole"
  `.execute(ctx.trx);

  const row = rows[0];
  return {
    kind: 'onboarding_offboarding_gaps_pack',
    journeyFilter,
    counts: {
      totalPending: Number(row?.counts?.totalPending ?? 0),
      totalOverdue: Number(row?.counts?.totalOverdue ?? 0),
      onboardingPending: Number(row?.counts?.onboardingPending ?? 0),
      onboardingOverdue: Number(row?.counts?.onboardingOverdue ?? 0),
      exitPending: Number(row?.counts?.exitPending ?? 0),
      exitOverdue: Number(row?.counts?.exitOverdue ?? 0),
    },
    byMilestone: Array.isArray(row?.byMilestone)
      ? row.byMilestone.map((m) => ({
          milestone: m.milestone,
          pending: Number(m.pending ?? 0),
          overdue: Number(m.overdue ?? 0),
        }))
      : [],
    byOwnerRole: Array.isArray(row?.byOwnerRole)
      ? row.byOwnerRole.map((o) => ({
          ownerRole: o.ownerRole,
          pending: Number(o.pending ?? 0),
          overdue: Number(o.overdue ?? 0),
        }))
      : [],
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
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = r.org_id AND e.id = r.employee_id
        WHERE r.org_id = ${ctx.orgId}::uuid AND r.status IN ('pending_l1', 'pending_final') AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('r.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('r.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS leave_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.overtime_request ot
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = ot.org_id AND e.id = ot.employee_id
        WHERE ot.org_id = ${ctx.orgId}::uuid AND ot.status IN ('pending_l1', 'pending_final') AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('ot.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('ot.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS ot_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.attendance_correction_request c
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = c.org_id AND e.id = c.employee_id
        WHERE c.org_id = ${ctx.orgId}::uuid AND c.status IN ('pending', 'pending_l1', 'pending_final') AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('c.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('c.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS corr_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.shift_swap_request s
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = s.org_id AND e.id = s.requester_employee_id
        WHERE s.org_id = ${ctx.orgId}::uuid AND s.status = 'pending' AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('s.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('s.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS swap_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.business_trip_request t
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = t.org_id AND e.id = t.employee_id
        WHERE t.org_id = ${ctx.orgId}::uuid AND t.status IN ('pending_l1', 'pending_final') AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('t.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('t.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS trip_cnt,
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
      // Avoid double-counting refused_lines / rules_commentary already included in obstacles[].
      const uncountedObstacles = pack.obstacles.filter(
        (o) => o !== 'refused_lines' && o !== 'rules_commentary',
      ).length;
      const blockers =
        uncountedObstacles +
        pack.onboardingBlockersCount +
        pack.variance.flaggedCount +
        pack.variance.refusedCount +
        pack.variance.blockingRulesCount +
        pack.unsyncedSources.leavePending +
        pack.unsyncedSources.overtimePending +
        pack.unsyncedSources.stage6bPendingSync +
        pack.unsyncedSources.unsyncedCommissions +
        pack.unsyncedSources.scheduledPayChangesDue;
      if (blockers === 0) return [];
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
  // Delegates optional generic admin-only reminder creation via ctx.run('kernel.task.create', ...), so omits `writes`.
  handler: async (ctx, rawInput: HrVyOpsDispatchInput): Promise<HrVyOpsDispatchResult> => {
    const input = zHrVyOpsDispatchInput.parse(rawInput);
    assertHrVyOpsHumanManager(ctx, input.expectedOwnerUserId);
    const legalEntityId = await resolveOptionalLegalEntity(ctx, input.legalEntityId);
    const asOf = vietnamToday(new Date());
    const month = input.month ?? asOf.slice(0, 7);

    let pack: HrVyOpsPackPayload;
    switch (input.kind) {
      case 'payroll_close_readiness_pack': {
        // Call core helper directly on ctx (never ctx.query on sensitive queries, which fails with SENSITIVE_ONLY).
        const state = await computePayrollGuidedStateCore(ctx, {
          month,
          ...(legalEntityId !== null ? { legalEntityId } : {}),
        });
        pack = buildPayrollClosePack(month, state);
        break;
      }
      case 'probation_contract_renewal_pack': {
        pack = await buildProbationContractPack(ctx, legalEntityId, asOf, input.horizonDays);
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
      // Stage strictly ONE generic zero-count reminder so org-visible ludy_kernel.task never leaks
      // HR counts, blocker breakdowns, Art. 20 conversions, or disclosed exits to members/viewers.
      const created = await ctx.run<{ taskId: string }>('kernel.task.create', {
        title: input.language === 'en' ? SHARED_TASK_TITLE_EN : SHARED_TASK_TITLE_VI,
        description: input.language === 'en' ? SHARED_TASK_DESC_EN : SHARED_TASK_DESC_VI,
        assigneePositionId: null,
      });
      stagedTaskIds.push(created.taskId);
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
