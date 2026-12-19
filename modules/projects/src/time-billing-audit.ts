// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 3 (#10494): Deterministic read-only Project Unbilled Time & Timesheet Auditor source query.
// Strict module boundaries: NEVER imports modules/finance or modules/hr and NEVER queries Finance or HR schema tables.
// Uses 100% decimal.js (money()) arithmetic, manager-only RBAC via assertCanManage, LIMIT 500 + exact SQL totals,
// VN statutory holiday awareness for prior-workweek missing-day detection, and live cross-module status checks via ctx.query.
import { sql } from 'kysely';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_TIME_BILLING_AUDIT_FLAGGED_MAX,
  PROJECT_TIME_BILLING_AUDIT_MAX_ROWS,
  PROJECT_TIME_HR_PAYOUT_BOTTLENECK_DAYS,
  PROJECT_TIME_PENDING_APPROVAL_STALE_DAYS,
  PROJECT_TIME_UNBILLED_STALE_DAYS,
  zProjectTimeBillingAuditInput,
  zonedInstant,
  type HrContractorPayoutStatusItem,
  type ProjectBudgetCurrency,
  type ProjectTimeApprovalStatus,
  type ProjectTimeBillingAuditFlag,
  type ProjectTimeBillingAuditFlagCode,
  type ProjectTimeBillingAuditFlaggedItem,
  type ProjectTimeBillingAuditMetrics,
  type ProjectTimeBillingAuditRecommendedAction,
  type ProjectTimeBillingAuditRiskLevel,
  type ProjectTimeHrPayoutLiveStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { addLocalDays } from './recurring.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  assertCanManage,
  loadProject,
  memberProfilesMap,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';
import { computeTimeBillableAmount, computeTimeHoursString } from './time.ts';
import { isoWeekStart, listVietnamHolidaysInWindow } from './workload.ts';

const FINANCE_DRAFT_LIVE_LOOKUP_MAX = 50;
const HR_PAYOUT_LIVE_LOOKUP_MAX = 100;
const ACTIVE_CONTRIBUTORS_LIMIT = 200;
const DAY_MS = 86_400_000;

export interface ProjectTimeBillingAuditSource {
  projectId: string;
  projectName: string;
  asOfDate: string;
  locale: 'vi' | 'en';
  financeEnabled: boolean;
  hrEnabled: boolean;
  truncated: boolean;
  overallRisk: ProjectTimeBillingAuditRiskLevel;
  metrics: ProjectTimeBillingAuditMetrics;
  flags: ProjectTimeBillingAuditFlag[];
  flaggedItems: ProjectTimeBillingAuditFlaggedItem[];
  recommendedActions: ProjectTimeBillingAuditRecommendedAction[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawTimeAuditTotalsRow {
  total_count: number;
  total_minutes: number;
  now_ts: Date | string;
}

interface RawTimeAuditEntryRow {
  id: string;
  user_id: string | null;
  task_id: string | null;
  task_title: string | null;
  started_at: Date | string;
  ended_at: Date | string;
  duration_minutes: number;
  billable: boolean;
  hourly_rate: string | null;
  billed_at: Date | string | null;
  approval_status: ProjectTimeApprovalStatus;
  submitted_at: Date | string | null;
  approved_at: Date | string | null;
  finance_draft_id: string | null;
  finance_handoff_at: Date | string | null;
  hr_contractor_payout_id: string | null;
  hr_payout_handoff_at: Date | string | null;
}

interface FinanceDraftLookupResult {
  id: string;
  state: string;
  total: string;
  issuedNumber?: string | null;
}

type MoneyValue = ReturnType<typeof money>;

function canonicalUuid(id: string): string {
  return id.toLowerCase();
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toMs(value: Date | string | null): number | null {
  if (value === null) return null;
  const ms = toDate(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function formatDateInVn(value: Date | string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: DEFAULT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(toDate(value));
}

function formatMoney2(value: MoneyValue): string {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function elapsedDays(fromMs: number | null, nowMs: number): number {
  if (fromMs === null) return 0;
  const diff = Math.floor((nowMs - fromMs) / DAY_MS);
  return diff > 0 ? diff : 0;
}

async function isModuleActive(
  ctx: Pick<QueryContext, 'installed' | 'appEnabled'>,
  moduleId: 'finance' | 'hr',
): Promise<boolean> {
  if (!ctx.installed(moduleId)) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled(moduleId))) return false;
  return true;
}

async function callerSeesEveryEntity(trx: Trx): Promise<boolean> {
  const { rows } = await sql<{ sees_all: boolean }>`
    SELECT coalesce('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]), false) AS sees_all`.execute(
    trx,
  );
  return rows[0]?.sees_all === true;
}

async function loadNonTemplateProject(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<ProjectRow> {
  try {
    return await loadProject(trx, orgId, projectId, false);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PROJECT_NOT_FOUND') {
      const tmpl = await trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .where('is_template', '=', true)
        .executeTakeFirst();
      if (tmpl) {
        throw new DomainError(
          'PROJECT_TEMPLATE_FORBIDDEN',
          409,
          'Không thể kiểm toán giờ công trên mẫu dự án',
        );
      }
    }
    throw err;
  }
}

function isOrphanedFinanceDraftState(state: string | null): boolean {
  return state === 'deleted' || state === 'void' || state === 'cancelled';
}

function buildDeterministicRecommendedActions(
  locale: 'vi' | 'en',
  flags: readonly ProjectTimeBillingAuditFlag[],
  flaggedItems: readonly ProjectTimeBillingAuditFlaggedItem[],
  metrics: ProjectTimeBillingAuditMetrics,
  financeEnabled: boolean,
): ProjectTimeBillingAuditRecommendedAction[] {
  const actions: ProjectTimeBillingAuditRecommendedAction[] = [];
  const citedFor = (code: ProjectTimeBillingAuditFlagCode): string[] =>
    flaggedItems
      .filter((item) => item.flagCodes.includes(code))
      .slice(0, 5)
      .map((item) => item.entryId);

  for (const flag of flags) {
    if (actions.length >= 6) break;
    switch (flag.code) {
      case 'ORPHANED_FINANCE_DRAFT': {
        actions.push({
          kind: 'unmark_orphaned_finance_draft',
          priority: 'high',
          flagCode: flag.code,
          citedEntryIds: citedFor(flag.code),
          label:
            locale === 'vi'
              ? 'Gỡ liên kết nháp hóa đơn đã hủy hoặc bị xóa'
              : 'Unmark orphaned Finance invoice drafts',
          rationale:
            locale === 'vi'
              ? `${flag.count} lượt ghi giờ (${flag.hours ?? '0.00'} giờ) đang trỏ tới nháp hóa đơn đã xóa hoặc hủy; cần gỡ liên kết rồi lập nháp hóa đơn mới.`
              : `${flag.count} time entries (${flag.hours ?? '0.00'} hours) point to a deleted or cancelled Finance draft; unlink them before creating a fresh invoice draft.`,
        });
        break;
      }
      case 'STALE_UNBILLED_BILLABLE_HOURS': {
        actions.push({
          kind: 'create_finance_invoice_draft',
          priority: 'high',
          flagCode: flag.code,
          citedEntryIds: citedFor(flag.code),
          label:
            locale === 'vi'
              ? financeEnabled
                ? 'Lập nháp hóa đơn cho giờ công đã duyệt quá hạn'
                : 'Rà soát và chốt xuất hóa đơn giờ công đã duyệt'
              : financeEnabled
                ? 'Create Finance invoice draft for stale unbilled hours'
                : 'Review and bill stale approved hours',
          rationale:
            locale === 'vi'
              ? `${flag.count} lượt ghi giờ tính phí (${flag.hours ?? '0.00'} giờ, ${flag.amount ?? '0.00'} ${metrics.currency}) đã duyệt hơn ${PROJECT_TIME_UNBILLED_STALE_DAYS} ngày nhưng chưa lập hóa đơn.`
              : `${flag.count} billable entries (${flag.hours ?? '0.00'} hours, ${flag.amount ?? '0.00'} ${metrics.currency}) were approved over ${PROJECT_TIME_UNBILLED_STALE_DAYS} days ago and remain unbilled.`,
        });
        break;
      }
      case 'HR_CTV_PAYOUT_BOTTLENECK': {
        actions.push({
          kind: 'follow_up_hr_payout',
          priority: flag.severity === 'critical' ? 'high' : 'medium',
          flagCode: flag.code,
          citedEntryIds: citedFor(flag.code),
          label:
            locale === 'vi'
              ? 'Kiểm tra phiếu chi CTV đang kẹt hoặc đã hủy bên Nhân sự'
              : 'Follow up stuck or voided HR contractor payouts',
          rationale:
            locale === 'vi'
              ? `${flag.count} lượt ghi giờ (${flag.hours ?? '0.00'} giờ) có phiếu chi CTV bị hủy hoặc chờ thanh toán hơn ${PROJECT_TIME_HR_PAYOUT_BOTTLENECK_DAYS} ngày.`
              : `${flag.count} time entries (${flag.hours ?? '0.00'} hours) reference an HR contractor payout that is voided or pending over ${PROJECT_TIME_HR_PAYOUT_BOTTLENECK_DAYS} days.`,
        });
        break;
      }
      case 'APPROVED_BILLABLE_MISSING_RATE': {
        actions.push({
          kind: 'configure_hourly_rates',
          priority: 'high',
          flagCode: flag.code,
          citedEntryIds: citedFor(flag.code),
          label:
            locale === 'vi'
              ? 'Bổ sung đơn giá giờ tính phí trước khi lập hóa đơn'
              : 'Configure billable hourly rates before invoicing',
          rationale:
            locale === 'vi'
              ? `${flag.count} lượt ghi giờ tính phí đã duyệt (${flag.hours ?? '0.00'} giờ) chưa có đơn giá giờ hợp lệ nên không thể tính tiền hóa đơn.`
              : `${flag.count} approved billable entries (${flag.hours ?? '0.00'} hours) have no positive hourly rate configured and cannot be billed cleanly.`,
        });
        break;
      }
      case 'STALE_PENDING_APPROVAL': {
        actions.push({
          kind: 'approve_pending_timesheets',
          priority: 'medium',
          flagCode: flag.code,
          citedEntryIds: citedFor(flag.code),
          label:
            locale === 'vi'
              ? 'Duyệt các lượt chấm công đang chờ quá hạn'
              : 'Review stale submitted timesheet entries',
          rationale:
            locale === 'vi'
              ? `${flag.count} lượt ghi giờ (${flag.hours ?? '0.00'} giờ) đã gửi duyệt hơn ${PROJECT_TIME_PENDING_APPROVAL_STALE_DAYS} ngày nhưng chưa được quản lý phê duyệt.`
              : `${flag.count} time entries (${flag.hours ?? '0.00'} hours) have waited over ${PROJECT_TIME_PENDING_APPROVAL_STALE_DAYS} days for manager approval.`,
        });
        break;
      }
      case 'STALE_UNSUBMITTED_DRAFTS': {
        actions.push({
          kind: 'nudge_unsubmitted_drafts',
          priority: 'medium',
          flagCode: flag.code,
          citedEntryIds: citedFor(flag.code),
          label:
            locale === 'vi'
              ? 'Nhắc thành viên gửi duyệt bản nháp giờ công các tuần trước'
              : 'Nudge members to submit prior-week draft entries',
          rationale:
            locale === 'vi'
              ? `${flag.count} lượt ghi giờ nháp (${flag.hours ?? '0.00'} giờ) từ các tuần trước chưa được gửi duyệt.`
              : `${flag.count} draft time entries (${flag.hours ?? '0.00'} hours) from prior weeks are still unsubmitted.`,
        });
        break;
      }
      case 'MISSING_TIMESHEET_DAYS': {
        actions.push({
          kind: 'remind_missing_timesheet',
          priority: flag.severity === 'warn' ? 'medium' : 'low',
          flagCode: flag.code,
          citedEntryIds: [],
          label:
            locale === 'vi'
              ? 'Nhắc chấm công đủ ngày làm việc tuần trước'
              : 'Remind contributors to log missing prior-week days',
          rationale:
            locale === 'vi'
              ? `${metrics.missingTimesheetMemberCount} thành viên đang thiếu ${flag.count} ngày chấm công trong tuần làm việc ${metrics.priorWorkweekStart} đến ${metrics.priorWorkweekEnd}.`
              : `${metrics.missingTimesheetMemberCount} contributors are missing ${flag.count} workday timesheet entries for ${metrics.priorWorkweekStart} to ${metrics.priorWorkweekEnd}.`,
        });
        break;
      }
    }
  }

  if (actions.length === 0) {
    actions.push({
      kind: 'keep_monitoring',
      priority: 'low',
      flagCode: null,
      citedEntryIds: [],
      label:
        locale === 'vi'
          ? 'Duy trì nhịp duyệt chấm công và đối chiếu hóa đơn hàng tuần'
          : 'Keep weekly timesheet approval and billing checks',
      rationale:
        locale === 'vi'
          ? 'Không phát hiện giờ công tồn đọng, đơn giá thiếu hoặc liên kết Tài chính và Nhân sự bất thường.'
          : 'No stale unbilled hours, missing rates, or orphaned Finance and HR links were detected.',
    });
  }

  return actions;
}

export const projectTimeBillingAuditSource = defineQuery({
  name: 'projects.time.billing_audit_source',
  input: zProjectTimeBillingAuditInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTimeBillingAuditSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadNonTemplateProject(ctx.trx, ctx.orgId, input.projectId);
    assertCanManage(ctx, project, userId);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';

    const [aiMeta, financeEnabled, hrEnabled, totalsResult, entriesResult] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      isModuleActive(ctx, 'finance'),
      isModuleActive(ctx, 'hr'),
      sql<RawTimeAuditTotalsRow>`
        SELECT
          pg_catalog.count(*)::int AS total_count,
          COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS total_minutes,
          pg_catalog.now() AS now_ts
        FROM ludy_projects.time_entry te
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.project_id = ${project.id}::uuid
          AND te.ended_at IS NOT NULL
          AND te.duration_minutes IS NOT NULL
          AND te.duration_minutes > 0
          AND (
            te.task_id IS NULL
            OR EXISTS (
              SELECT 1
              FROM ludy_kernel.task t
              WHERE t.org_id = te.org_id
                AND t.id = te.task_id
            )
          )`.execute(ctx.trx),
      sql<RawTimeAuditEntryRow>`
        SELECT
          te.id,
          te.user_id,
          te.task_id,
          t.title AS task_title,
          te.started_at,
          te.ended_at,
          te.duration_minutes,
          te.billable,
          te.hourly_rate::text AS hourly_rate,
          te.billed_at,
          te.approval_status,
          te.submitted_at,
          te.approved_at,
          te.finance_draft_id,
          te.finance_handoff_at,
          te.hr_contractor_payout_id,
          te.hr_payout_handoff_at
        FROM ludy_projects.time_entry te
        LEFT JOIN ludy_kernel.task t
          ON t.org_id = te.org_id
         AND t.id = te.task_id
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.project_id = ${project.id}::uuid
          AND te.ended_at IS NOT NULL
          AND te.duration_minutes IS NOT NULL
          AND te.duration_minutes > 0
          AND (te.task_id IS NULL OR t.id IS NOT NULL)
        ORDER BY te.started_at ASC, te.id ASC
        LIMIT ${PROJECT_TIME_BILLING_AUDIT_MAX_ROWS}`.execute(ctx.trx),
    ]);

    const totals = totalsResult.rows[0];
    const totalEntryCount = Number(totals?.total_count ?? 0);
    const totalLoggedMinutes = Number(totals?.total_minutes ?? 0);
    const nowMs = totals ? toDate(totals.now_ts).getTime() : Date.now();
    const asOfDate = aiMeta.todayVn;
    const scannedRows = entriesResult.rows;
    const truncated = totalEntryCount > scannedRows.length;

    const currentWeekStartVn = isoWeekStart(asOfDate);
    const priorWorkweekStart = addLocalDays(currentWeekStartVn, -7);
    const priorWorkweekEnd = addLocalDays(currentWeekStartVn, -3);
    const holidaySet = new Set(
      listVietnamHolidaysInWindow(priorWorkweekStart, priorWorkweekEnd).map((h) => h.date),
    );
    const expectedWorkdays: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const day = addLocalDays(priorWorkweekStart, i);
      if (!holidaySet.has(day)) expectedWorkdays.push(day);
    }

    const priorWeekCutoffInstant = new Date(
      zonedInstant(DEFAULT_TIME_ZONE, addLocalDays(priorWorkweekStart, 1), 0),
    );

    const openTaskAssigneesResult = await sql<{ user_id: string }>`
      SELECT DISTINCT pos.holder_user_id AS user_id
      FROM ludy_projects.project_task pt
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
      JOIN ludy_kernel.position pos
        ON pos.org_id = t.org_id
       AND pos.id = t.assignee_position_id
      WHERE pt.org_id = ${ctx.orgId}::uuid
        AND pt.project_id = ${project.id}::uuid
        AND t.status NOT IN ('done', 'cancelled')
        AND t.created_at < ${priorWeekCutoffInstant}
        AND pos.holder_user_id IS NOT NULL
        AND pos.status <> 'archived'
      ORDER BY pos.holder_user_id ASC
      LIMIT ${ACTIVE_CONTRIBUTORS_LIMIT}`.execute(ctx.trx);

    const uniqueUserIds = [
      ...new Set(
        scannedRows
          .map((r) => r.user_id)
          .filter((id): id is string => id !== null)
          .map(canonicalUuid),
      ),
    ];
    const profiles = await memberProfilesMap(ctx.trx, uniqueUserIds);

    // Live Finance draft status lookup (deduped, bounded to FINANCE_DRAFT_LIVE_LOOKUP_MAX; zero cross-schema SQL).
    const financeStateByDraftId = new Map<string, string>();
    const uniqueDraftIds = [
      ...new Set(
        scannedRows
          .map((r) => r.finance_draft_id)
          .filter((id): id is string => id !== null)
          .map(canonicalUuid),
      ),
    ];
    if (financeEnabled && uniqueDraftIds.length > 0) {
      const seesAll = await callerSeesEveryEntity(ctx.trx);
      const lookupIds = uniqueDraftIds.slice(0, FINANCE_DRAFT_LIVE_LOOKUP_MAX);
      for (const draftId of uniqueDraftIds.slice(FINANCE_DRAFT_LIVE_LOOKUP_MAX)) {
        financeStateByDraftId.set(draftId, 'unknown');
      }
      for (const draftId of lookupIds) {
        try {
          const lookup = await ctx.query<FinanceDraftLookupResult>('finance.einvoice_draft.get', {
            draftId,
          });
          financeStateByDraftId.set(
            draftId,
            lookup.status === 'ok' ? lookup.value.state : 'unknown',
          );
        } catch (err) {
          if (err instanceof DomainError && err.status === 404) {
            financeStateByDraftId.set(draftId, seesAll ? 'deleted' : 'unknown');
          } else if (err instanceof DomainError && err.status === 403) {
            financeStateByDraftId.set(draftId, 'unknown');
          } else {
            throw err;
          }
        }
      }
    }

    // Live HR contractor payout status lookup (zero-PII batch query, capped at HR_PAYOUT_LIVE_LOOKUP_MAX).
    const hrStatusByPayoutId = new Map<string, ProjectTimeHrPayoutLiveStatus['status']>();
    const uniquePayoutIds = [
      ...new Set(
        scannedRows
          .map((r) => r.hr_contractor_payout_id)
          .filter((id): id is string => id !== null)
          .map(canonicalUuid),
      ),
    ];
    if (hrEnabled && uniquePayoutIds.length > 0) {
      const lookupPayoutIds = uniquePayoutIds.slice(0, HR_PAYOUT_LIVE_LOOKUP_MAX);
      for (const payoutId of uniquePayoutIds.slice(HR_PAYOUT_LIVE_LOOKUP_MAX)) {
        hrStatusByPayoutId.set(payoutId, 'unknown');
      }
      try {
        const lookup = await ctx.query<HrContractorPayoutStatusItem[]>(
          'hr.contractor.payout.statuses',
          { payoutIds: lookupPayoutIds },
        );
        if (lookup.status === 'ok') {
          const found = new Map<string, HrContractorPayoutStatusItem['status']>();
          for (const item of lookup.value) {
            found.set(canonicalUuid(item.payoutId), item.status);
          }
          for (const payoutId of lookupPayoutIds) {
            hrStatusByPayoutId.set(payoutId, found.get(payoutId) ?? 'unknown');
          }
        }
      } catch (err) {
        if (err instanceof DomainError && err.status === 403) {
          hrStatusByPayoutId.clear();
        } else {
          throw err;
        }
      }
    }

    const currency: ProjectBudgetCurrency = project.budget_currency;
    const pendingApprovalCutoffMs = nowMs - PROJECT_TIME_PENDING_APPROVAL_STALE_DAYS * DAY_MS;
    const unbilledStaleCutoffMs = nowMs - PROJECT_TIME_UNBILLED_STALE_DAYS * DAY_MS;
    const hrBottleneckCutoffMs = nowMs - PROJECT_TIME_HR_PAYOUT_BOTTLENECK_DAYS * DAY_MS;

    const priorWeekLoggedDaysByUser = new Map<string, Set<string>>();
    const activeContributorIds = new Set<string>(
      openTaskAssigneesResult.rows.map((r) => canonicalUuid(r.user_id)),
    );

    // When the oldest-first 500-row cap truncates a large project, still inspect bounded
    // prior-week (user_id, work_date) pairs so MISSING_TIMESHEET_DAYS has no false positives.
    if (truncated && expectedWorkdays.length > 0) {
      const priorWeekStartInstant = new Date(zonedInstant(DEFAULT_TIME_ZONE, priorWorkweekStart, 0));
      const currentWeekStartInstant = new Date(zonedInstant(DEFAULT_TIME_ZONE, currentWeekStartVn, 0));
      const priorWeekRows = await sql<{ user_id: string; work_date: string }>`
        SELECT DISTINCT
          te.user_id,
          pg_catalog.to_char(te.started_at AT TIME ZONE ${DEFAULT_TIME_ZONE}, 'YYYY-MM-DD') AS work_date
        FROM ludy_projects.time_entry te
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.project_id = ${project.id}::uuid
          AND te.ended_at IS NOT NULL
          AND te.duration_minutes IS NOT NULL
          AND te.duration_minutes > 0
          AND te.user_id IS NOT NULL
          AND te.started_at >= ${priorWeekStartInstant}
          AND te.started_at < ${currentWeekStartInstant}
          AND (
            te.task_id IS NULL
            OR EXISTS (
              SELECT 1
              FROM ludy_kernel.task t
              WHERE t.org_id = te.org_id
                AND t.id = te.task_id
            )
          )
        ORDER BY te.user_id ASC, work_date ASC
        LIMIT 1000`.execute(ctx.trx);

      for (const row of priorWeekRows.rows) {
        const uid = canonicalUuid(row.user_id);
        activeContributorIds.add(uid);
        let daySet = priorWeekLoggedDaysByUser.get(uid);
        if (!daySet) {
          daySet = new Set<string>();
          priorWeekLoggedDaysByUser.set(uid, daySet);
        }
        daySet.add(row.work_date);
      }
    }

    let staleUnsubmittedDraftCount = 0;
    let staleUnsubmittedDraftMinutes = 0;
    let stalePendingApprovalCount = 0;
    let stalePendingApprovalMinutes = 0;
    let unbilledBillableCount = 0;
    let unbilledBillableMinutes = 0;
    let unbilledBillableAmount = money(0);
    let staleUnbilledBillableCount = 0;
    let staleUnbilledBillableMinutes = 0;
    let staleUnbilledBillableAmount = money(0);
    let approvedBillableMissingRateCount = 0;
    let approvedBillableMissingRateMinutes = 0;
    let hrPayoutBottleneckCount = 0;
    let hrPayoutBottleneckMinutes = 0;
    let hrPayoutHasVoid = false;
    let orphanedFinanceDraftCount = 0;
    let orphanedFinanceDraftMinutes = 0;
    let orphanedFinanceDraftAmount = money(0);

    const flaggedCandidates: Array<{
      item: ProjectTimeBillingAuditFlaggedItem;
      amountDec: MoneyValue;
      score: number;
    }> = [];

    for (const row of scannedRows) {
      const workDate = formatDateInVn(row.started_at);
      const normalizedUserId = row.user_id !== null ? canonicalUuid(row.user_id) : null;

      if (
        normalizedUserId !== null &&
        workDate >= priorWorkweekStart &&
        workDate <= addLocalDays(priorWorkweekStart, 6)
      ) {
        activeContributorIds.add(normalizedUserId);
        let daySet = priorWeekLoggedDaysByUser.get(normalizedUserId);
        if (!daySet) {
          daySet = new Set<string>();
          priorWeekLoggedDaysByUser.set(normalizedUserId, daySet);
        }
        daySet.add(workDate);
      }

      const minutes = Number(row.duration_minutes);
      const hoursStr = computeTimeHoursString(minutes);
      const hasPositiveRate =
        row.hourly_rate !== null && money(row.hourly_rate).greaterThan(0);
      const billableAmountStr =
        row.billable && hasPositiveRate
          ? computeTimeBillableAmount(minutes, row.hourly_rate, true)
          : null;
      const billableAmountDec = billableAmountStr !== null ? money(billableAmountStr) : money(0);

      const financeDraftState =
        row.finance_draft_id !== null && financeEnabled
          ? (financeStateByDraftId.get(canonicalUuid(row.finance_draft_id)) ?? 'unknown')
          : null;
      const hrPayoutStatus =
        row.hr_contractor_payout_id !== null && hrEnabled
          ? (hrStatusByPayoutId.get(canonicalUuid(row.hr_contractor_payout_id)) ?? null)
          : null;

      const itemFlags: ProjectTimeBillingAuditFlagCode[] = [];
      let daysPending = 0;
      let score = 0;

      // 1. Orphaned Finance draft
      if (
        row.finance_draft_id !== null &&
        financeEnabled &&
        isOrphanedFinanceDraftState(financeDraftState)
      ) {
        orphanedFinanceDraftCount += 1;
        orphanedFinanceDraftMinutes += minutes;
        orphanedFinanceDraftAmount = orphanedFinanceDraftAmount.plus(billableAmountDec);
        itemFlags.push('ORPHANED_FINANCE_DRAFT');
        daysPending = Math.max(daysPending, elapsedDays(toMs(row.finance_handoff_at ?? row.ended_at), nowMs));
        score += 120;
      }

      // 2. HR CTV payout bottleneck (voided or stuck draft/approved > 7 days)
      if (row.hr_contractor_payout_id !== null && hrPayoutStatus !== null) {
        const handoffMs = toMs(row.hr_payout_handoff_at ?? row.ended_at);
        const isVoid = hrPayoutStatus === 'void';
        const isStuck =
          (hrPayoutStatus === 'draft' || hrPayoutStatus === 'approved') &&
          handoffMs !== null &&
          handoffMs < hrBottleneckCutoffMs;
        if (isVoid || isStuck) {
          hrPayoutBottleneckCount += 1;
          hrPayoutBottleneckMinutes += minutes;
          if (isVoid) hrPayoutHasVoid = true;
          itemFlags.push('HR_CTV_PAYOUT_BOTTLENECK');
          daysPending = Math.max(daysPending, elapsedDays(handoffMs, nowMs));
          score += isVoid ? 110 : 75;
        }
      }

      // 3. Unbilled approved billable entries (stale > 7d and/or missing rate)
      if (
        row.billable &&
        row.approval_status === 'approved' &&
        row.billed_at === null &&
        row.finance_draft_id === null
      ) {
        unbilledBillableCount += 1;
        unbilledBillableMinutes += minutes;
        unbilledBillableAmount = unbilledBillableAmount.plus(billableAmountDec);

        const approvedMs = toMs(row.approved_at ?? row.ended_at);
        if (approvedMs !== null && approvedMs < unbilledStaleCutoffMs) {
          staleUnbilledBillableCount += 1;
          staleUnbilledBillableMinutes += minutes;
          staleUnbilledBillableAmount = staleUnbilledBillableAmount.plus(billableAmountDec);
          itemFlags.push('STALE_UNBILLED_BILLABLE_HOURS');
          daysPending = Math.max(daysPending, elapsedDays(approvedMs, nowMs));
          score += 100;
        }

        if (!hasPositiveRate) {
          approvedBillableMissingRateCount += 1;
          approvedBillableMissingRateMinutes += minutes;
          itemFlags.push('APPROVED_BILLABLE_MISSING_RATE');
          daysPending = Math.max(daysPending, elapsedDays(approvedMs, nowMs));
          score += 80;
        }
      }

      // 4. Stale pending approval (> 3 days)
      if (row.approval_status === 'submitted') {
        const submittedMs = toMs(row.submitted_at ?? row.ended_at);
        if (submittedMs !== null && submittedMs < pendingApprovalCutoffMs) {
          stalePendingApprovalCount += 1;
          stalePendingApprovalMinutes += minutes;
          itemFlags.push('STALE_PENDING_APPROVAL');
          daysPending = Math.max(daysPending, elapsedDays(submittedMs, nowMs));
          score += 60;
        }
      }

      // 5. Stale unsubmitted drafts from prior VN weeks
      if (row.approval_status === 'draft' && workDate < currentWeekStartVn) {
        staleUnsubmittedDraftCount += 1;
        staleUnsubmittedDraftMinutes += minutes;
        itemFlags.push('STALE_UNSUBMITTED_DRAFTS');
        daysPending = Math.max(daysPending, elapsedDays(toMs(row.ended_at), nowMs));
        score += 45;
      }

      if (itemFlags.length > 0 && row.user_id !== null) {
        const profile = normalizedUserId !== null ? profiles.get(normalizedUserId) : undefined;
        // Never fall back to email so member emails are never forwarded into the LLM prompt.
        const userDisplayName = profile?.displayName ?? null;
        flaggedCandidates.push({
          item: {
            entryId: row.id,
            userId: row.user_id,
            userDisplayName,
            taskId: row.task_id,
            taskTitle: row.task_title,
            workDate,
            durationMinutes: minutes,
            hours: hoursStr,
            billable: row.billable,
            approvalStatus: row.approval_status,
            hourlyRate: row.hourly_rate,
            billableAmount: billableAmountStr,
            currency,
            daysPending,
            financeDraftId: row.finance_draft_id,
            financeDraftState,
            hrContractorPayoutId: row.hr_contractor_payout_id,
            hrPayoutStatus,
            flagCodes: itemFlags,
          },
          amountDec: billableAmountDec,
          score,
        });
      }
    }

    // 6. Prior-workweek VN holiday-aware missing timesheet days
    let missingTimesheetMemberCount = 0;
    let missingTimesheetDayCount = 0;
    if (expectedWorkdays.length > 0 && activeContributorIds.size > 0) {
      for (const contributorId of activeContributorIds) {
        const loggedDays = priorWeekLoggedDaysByUser.get(contributorId);
        let memberMissing = 0;
        for (const workday of expectedWorkdays) {
          if (!loggedDays || !loggedDays.has(workday)) {
            memberMissing += 1;
          }
        }
        if (memberMissing > 0) {
          missingTimesheetMemberCount += 1;
          missingTimesheetDayCount += memberMissing;
        }
      }
    }

    flaggedCandidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const amtCmp = b.amountDec.comparedTo(a.amountDec);
      if (amtCmp !== 0) return amtCmp;
      if (b.item.daysPending !== a.item.daysPending) return b.item.daysPending - a.item.daysPending;
      return a.item.entryId.localeCompare(b.item.entryId);
    });

    const flaggedItems = flaggedCandidates
      .slice(0, PROJECT_TIME_BILLING_AUDIT_FLAGGED_MAX)
      .map((c) => c.item);

    const flags: ProjectTimeBillingAuditFlag[] = [];
    if (orphanedFinanceDraftCount > 0) {
      flags.push({
        code: 'ORPHANED_FINANCE_DRAFT',
        severity: 'critical',
        count: orphanedFinanceDraftCount,
        hours: computeTimeHoursString(orphanedFinanceDraftMinutes),
        amount: formatMoney2(orphanedFinanceDraftAmount),
      });
    }
    if (staleUnbilledBillableCount > 0) {
      flags.push({
        code: 'STALE_UNBILLED_BILLABLE_HOURS',
        severity: 'critical',
        count: staleUnbilledBillableCount,
        hours: computeTimeHoursString(staleUnbilledBillableMinutes),
        amount: formatMoney2(staleUnbilledBillableAmount),
      });
    }
    if (hrPayoutBottleneckCount > 0) {
      flags.push({
        code: 'HR_CTV_PAYOUT_BOTTLENECK',
        severity: hrPayoutHasVoid ? 'critical' : 'warn',
        count: hrPayoutBottleneckCount,
        hours: computeTimeHoursString(hrPayoutBottleneckMinutes),
        amount: null,
      });
    }
    if (approvedBillableMissingRateCount > 0) {
      flags.push({
        code: 'APPROVED_BILLABLE_MISSING_RATE',
        severity: 'warn',
        count: approvedBillableMissingRateCount,
        hours: computeTimeHoursString(approvedBillableMissingRateMinutes),
        amount: null,
      });
    }
    if (stalePendingApprovalCount > 0) {
      flags.push({
        code: 'STALE_PENDING_APPROVAL',
        severity: 'warn',
        count: stalePendingApprovalCount,
        hours: computeTimeHoursString(stalePendingApprovalMinutes),
        amount: null,
      });
    }
    if (staleUnsubmittedDraftCount > 0) {
      flags.push({
        code: 'STALE_UNSUBMITTED_DRAFTS',
        severity: 'warn',
        count: staleUnsubmittedDraftCount,
        hours: computeTimeHoursString(staleUnsubmittedDraftMinutes),
        amount: null,
      });
    }
    if (missingTimesheetDayCount > 0) {
      flags.push({
        code: 'MISSING_TIMESHEET_DAYS',
        severity: missingTimesheetDayCount > 2 ? 'warn' : 'info',
        count: missingTimesheetDayCount,
        hours: null,
        amount: null,
      });
    }

    const overallRisk: ProjectTimeBillingAuditRiskLevel = flags.some(
      (f) => f.severity === 'critical',
    )
      ? 'critical'
      : flags.some((f) => f.severity === 'warn')
        ? 'warn'
        : 'healthy';

    const metrics: ProjectTimeBillingAuditMetrics = {
      currency,
      totalEntryCount,
      scannedEntryCount: scannedRows.length,
      totalLoggedHours: computeTimeHoursString(totalLoggedMinutes),
      priorWorkweekStart,
      priorWorkweekEnd,
      priorWorkweekExpectedDays: expectedWorkdays.length,
      missingTimesheetMemberCount,
      missingTimesheetDayCount,
      staleUnsubmittedDraftCount,
      staleUnsubmittedDraftHours: computeTimeHoursString(staleUnsubmittedDraftMinutes),
      stalePendingApprovalCount,
      stalePendingApprovalHours: computeTimeHoursString(stalePendingApprovalMinutes),
      unbilledBillableCount,
      unbilledBillableHours: computeTimeHoursString(unbilledBillableMinutes),
      unbilledBillableAmount: formatMoney2(unbilledBillableAmount),
      staleUnbilledBillableCount,
      staleUnbilledBillableHours: computeTimeHoursString(staleUnbilledBillableMinutes),
      staleUnbilledBillableAmount: formatMoney2(staleUnbilledBillableAmount),
      approvedBillableMissingRateCount,
      approvedBillableMissingRateHours: computeTimeHoursString(approvedBillableMissingRateMinutes),
      hrPayoutBottleneckCount,
      hrPayoutBottleneckHours: computeTimeHoursString(hrPayoutBottleneckMinutes),
      orphanedFinanceDraftCount,
      orphanedFinanceDraftHours: computeTimeHoursString(orphanedFinanceDraftMinutes),
      orphanedFinanceDraftAmount: formatMoney2(orphanedFinanceDraftAmount),
    };

    const recommendedActions = buildDeterministicRecommendedActions(
      locale,
      flags,
      flaggedItems,
      metrics,
      financeEnabled,
    );

    return {
      projectId: project.id,
      projectName: project.name,
      asOfDate,
      locale,
      financeEnabled,
      hrEnabled,
      truncated,
      overallRisk,
      metrics,
      flags,
      flaggedItems,
      recommendedActions,
      aiAllowed: true,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

export const projectTimeBillingAuditQueries = [projectTimeBillingAuditSource] as const;
