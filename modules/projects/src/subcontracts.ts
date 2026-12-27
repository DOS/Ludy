// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 1 (#12415): Subcontractor / Freelancer Work Packages,
// Progress Acceptance Certificates, BOQ Reconciliation, and Human-Approved Expense Handoff.
// One write path via Runtime.execute() with canonical lock ordering
// (project -> project_subcontract -> project_subcontract_cert -> project_expense),
// strict manager-only writes (assertCanManage + project_owner_write_allowed RLS),
// decimal.js financial math, optimistic concurrency, and zero double-counting.
import { sql } from 'kysely';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_SUBCONTRACT_AMOUNT_MAX,
  PROJECT_SUBCONTRACT_CERTS_MAX_PER_PACKAGE,
  PROJECT_SUBCONTRACT_LIST_LIMIT_MAX,
  PROJECT_SUBCONTRACT_RETENTION_PERCENT_MAX,
  auditValue,
  tableWrite,
  vietnamToday,
  zProjectSubcontractCertCreateInput,
  zProjectSubcontractCertDecideInput,
  zProjectSubcontractCertDeleteInput,
  zProjectSubcontractCertUpdateInput,
  zProjectSubcontractCreateInput,
  zProjectSubcontractDeleteInput,
  zProjectSubcontractGetInput,
  zProjectSubcontractListInput,
  zProjectSubcontractSummaryInput,
  zProjectSubcontractUpdateInput,
  type ProjectBudgetCurrency,
  type ProjectSubcontractBudgetLineBrief,
  type ProjectSubcontractCertDecideResult,
  type ProjectSubcontractCertDeleteResult,
  type ProjectSubcontractCertItem,
  type ProjectSubcontractCertMutateResult,
  type ProjectSubcontractCertStatusContract,
  type ProjectSubcontractCurrencyContract,
  type ProjectSubcontractDeleteResult,
  type ProjectSubcontractDetail,
  type ProjectSubcontractItem,
  type ProjectSubcontractListResult,
  type ProjectSubcontractMutateResult,
  type ProjectSubcontractStatusContract,
  type ProjectSubcontractSummary,
  type ProjectSubcontractSummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { loadExpenseProject, toDateString, toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertActiveBudgetLineBelongsToProject,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  formatCostDecimalOutput,
  loadProject,
  memberProfilesMap,
  syncProjectCostAlertState,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_SUBCONTRACT = TABLES.ludy_projects.project_subcontract;
const PROJECT_SUBCONTRACT_CERT = TABLES.ludy_projects.project_subcontract_cert;

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_SUBCONTRACT_AMOUNT_MAX);
const RETENTION_MAX_DEC = new Decimal(PROJECT_SUBCONTRACT_RETENTION_PERCENT_MAX);

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;
const pgConstraint = (error: unknown) => (error as { constraint?: string } | null)?.constraint;

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function formatMoney2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

function currencyScale(currency: ProjectSubcontractCurrencyContract): number {
  return currency === 'VND' ? 0 : 2;
}

function parseMoney2(
  raw: string,
  options: {
    allowZero: boolean;
    currency?: ProjectSubcontractCurrencyContract | undefined;
    label?: string;
  },
): InstanceType<typeof Decimal> {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(raw);
  } catch {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
      422,
      `${options.label ?? 'Số tiền'} không hợp lệ`,
    );
  }
  if (!parsed.isFinite()) {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
      422,
      `${options.label ?? 'Số tiền'} vượt quá giới hạn cho phép`,
    );
  }
  const scale = options.currency ? currencyScale(options.currency) : 2;
  const rounded = parsed.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  if (rounded.greaterThan(AMOUNT_MAX_DEC)) {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
      422,
      `${options.label ?? 'Số tiền'} vượt quá giới hạn cho phép`,
    );
  }
  if (options.allowZero ? rounded.isNegative() : rounded.lessThanOrEqualTo(ZERO)) {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
      422,
      options.allowZero
        ? `${options.label ?? 'Số tiền'} không được âm`
        : `${options.label ?? 'Số tiền'} phải lớn hơn 0`,
    );
  }
  return rounded;
}

function parseRetentionPercent(raw: string): InstanceType<typeof Decimal> {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(raw);
  } catch {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_INVALID_RETENTION',
      422,
      'Tỷ lệ giữ lại bảo hành không hợp lệ',
    );
  }
  if (!parsed.isFinite() || parsed.isNegative() || parsed.greaterThan(RETENTION_MAX_DEC)) {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_INVALID_RETENTION',
      422,
      'Tỷ lệ giữ lại bảo hành phải từ 0% đến 50%',
    );
  }
  return parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function assertDateOrder(startDate: string | null, dueDate: string | null): void {
  if (startDate !== null && dueDate !== null && dueDate < startDate) {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_INVALID_DATES',
      422,
      'Ngày kết thúc không được sớm hơn ngày bắt đầu',
    );
  }
}

function resolveProjectSubcontractCurrency(
  projectCurrency: ProjectBudgetCurrency,
  requestedCurrency?: ProjectSubcontractCurrencyContract,
): ProjectSubcontractCurrencyContract {
  if (projectCurrency !== 'VND' && projectCurrency !== 'USD') {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_CURRENCY_MISMATCH',
      422,
      'Gói thầu phụ chỉ hỗ trợ tiền tệ dự án là VND hoặc USD',
    );
  }
  const effective = requestedCurrency ?? projectCurrency;
  if (effective !== projectCurrency) {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_CURRENCY_MISMATCH',
      422,
      'Đơn vị tiền tệ của gói thầu phụ phải khớp với tiền tệ dự toán của dự án',
    );
  }
  return effective;
}

function summaryCurrencyForProject(projectCurrency: ProjectBudgetCurrency): ProjectSubcontractCurrencyContract {
  return projectCurrency === 'USD' ? 'USD' : 'VND';
}

function assertExpectedUpdatedAt(
  actual: Date | string,
  expected: string,
  code: 'PROJECT_SUBCONTRACT_STALE' | 'PROJECT_SUBCONTRACT_CERT_STALE',
): void {
  const actualMs = new Date(toIso(actual)).getTime();
  const expectedMs = new Date(expected).getTime();
  if (Number.isNaN(expectedMs) || actualMs !== expectedMs) {
    if (code === 'PROJECT_SUBCONTRACT_STALE') {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_STALE',
        409,
        'Gói thầu phụ đã được cập nhật bởi thao tác khác; vui lòng tải lại trước khi lưu',
      );
    }
    throw new DomainError(
      'PROJECT_SUBCONTRACT_CERT_STALE',
      409,
      'Biên bản nghiệm thu đã được cập nhật bởi thao tác khác; vui lòng tải lại trước khi lưu',
    );
  }
}

export function computeSubcontractCertAmounts(params: {
  certifiedAmount: string;
  retentionPercent: string;
  currency?: ProjectSubcontractCurrencyContract | undefined;
  explicitRetentionHeld?: string | undefined;
}): {
  certifiedDec: InstanceType<typeof Decimal>;
  retentionDec: InstanceType<typeof Decimal>;
  netPayableDec: InstanceType<typeof Decimal>;
  certifiedAmount: string;
  retentionHeld: string;
  netPayable: string;
} {
  const scale = params.currency ? currencyScale(params.currency) : 2;
  const certifiedDec = parseMoney2(params.certifiedAmount, {
    allowZero: true,
    currency: params.currency,
    label: 'Giá trị nghiệm thu',
  });
  let retentionDec: InstanceType<typeof Decimal>;
  if (params.explicitRetentionHeld !== undefined) {
    retentionDec = parseMoney2(params.explicitRetentionHeld, {
      allowZero: true,
      currency: params.currency,
      label: 'Giá trị giữ lại bảo hành',
    });
  } else {
    const pct = parseRetentionPercent(params.retentionPercent);
    retentionDec = certifiedDec.mul(pct).div(HUNDRED).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  }
  if (retentionDec.greaterThan(certifiedDec)) {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_INVALID_RETENTION',
      422,
      'Giá trị giữ lại bảo hành không được vượt quá giá trị nghiệm thu',
    );
  }
  const netPayableDec = certifiedDec.minus(retentionDec).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  return {
    certifiedDec,
    retentionDec,
    netPayableDec,
    certifiedAmount: formatMoney2(certifiedDec),
    retentionHeld: formatMoney2(retentionDec),
    netPayable: formatMoney2(netPayableDec),
  };
}

function assertSubcontractCertAllowedStatus(status: string): void {
  if (status !== 'active' && status !== 'completed') {
    throw new DomainError(
      'PROJECT_SUBCONTRACT_NOT_ACTIVE',
      409,
      'Chỉ có thể lập hoặc phê duyệt biên bản nghiệm thu cho gói thầu phụ đang thực hiện hoặc đã hoàn thành',
    );
  }
}

async function assertSiteLogBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  siteLogId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_site_log')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', siteLogId)
    .forShare()
    .executeTakeFirst();
  if (!row) {
    throw new DomainError(
      'PROJECT_SITE_LOG_NOT_FOUND',
      404,
      'Không tìm thấy nhật ký công trường này trong dự án',
    );
  }
}

async function generateNextSubcontractCode(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<string> {
  const { rows } = await sql<{ max_num: number | null }>`
    SELECT pg_catalog.max(
      CASE
        WHEN ps.code ~ '^SUB-[0-9]{1,9}$'
          THEN pg_catalog.substring(ps.code, '^SUB-([0-9]{1,9})$')::integer
        ELSE NULL
      END
    ) AS max_num
    FROM ludy_projects.project_subcontract ps
    WHERE ps.org_id = ${orgId}::uuid
      AND ps.project_id = ${projectId}::uuid`.execute(trx);
  const next = Number(rows[0]?.max_num ?? 0) + 1;
  return `SUB-${String(next).padStart(3, '0')}`;
}

interface RawSubcontractRow {
  id: string;
  project_id: string;
  budget_line_id: string | null;
  budget_line_code: string | null;
  budget_line_name: string | null;
  code: string;
  vendor_name: string;
  vendor_contact: string;
  title: string;
  scope_summary: string;
  contract_amount: string;
  currency: string;
  retention_percent: string;
  start_date: Date | string | null;
  due_date: Date | string | null;
  status: string;
  next_cert_no?: number;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawCertAggRow {
  subcontract_id: string;
  cert_count: number;
  approved_cert_count: number;
  pending_cert_count: number;
  cumulative_certified: string;
  cumulative_retention_held: string;
  cumulative_net_payable: string;
}

interface RawCertRow {
  id: string;
  project_id: string;
  subcontract_id: string;
  cert_no: number;
  period_from: Date | string | null;
  period_to: Date | string | null;
  site_log_id: string | null;
  site_log_date: Date | string | null;
  site_log_title: string | null;
  site_log_photo_count: number;
  claimed_amount: string;
  certified_amount: string;
  retention_held: string;
  net_payable: string;
  currency: string;
  work_summary: string;
  inspection_notes: string;
  status: string;
  approved_by: string | null;
  approved_at: Date | string | null;
  expense_id: string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

async function fetchSubcontractRowForUpdate(
  trx: Trx,
  orgId: string,
  projectId: string,
  subcontractId: string,
): Promise<RawSubcontractRow | undefined> {
  const { rows } = await sql<RawSubcontractRow>`
    SELECT
      ps.id,
      ps.project_id,
      ps.budget_line_id,
      NULL::text AS budget_line_code,
      NULL::text AS budget_line_name,
      ps.code,
      ps.vendor_name,
      ps.vendor_contact,
      ps.title,
      ps.scope_summary,
      ps.contract_amount::text AS contract_amount,
      ps.currency,
      ps.retention_percent::text AS retention_percent,
      ps.start_date::text AS start_date,
      ps.due_date::text AS due_date,
      ps.status,
      ps.next_cert_no,
      ps.created_by,
      ps.created_at,
      ps.updated_at
    FROM ludy_projects.project_subcontract ps
    WHERE ps.org_id = ${orgId}::uuid
      AND ps.project_id = ${projectId}::uuid
      AND ps.id = ${subcontractId}::uuid
    FOR UPDATE OF ps
    LIMIT 1`.execute(trx);
  return rows[0];
}

async function fetchCertRowForUpdate(
  trx: Trx,
  orgId: string,
  projectId: string,
  subcontractId: string,
  certId: string,
): Promise<RawCertRow | undefined> {
  const { rows } = await sql<RawCertRow>`
    SELECT
      c.id,
      c.project_id,
      c.subcontract_id,
      c.cert_no,
      c.period_from::text AS period_from,
      c.period_to::text AS period_to,
      c.site_log_id,
      NULL::text AS site_log_date,
      NULL::text AS site_log_title,
      0::int AS site_log_photo_count,
      c.claimed_amount::text AS claimed_amount,
      c.certified_amount::text AS certified_amount,
      c.retention_held::text AS retention_held,
      c.net_payable::text AS net_payable,
      c.currency,
      c.work_summary,
      c.inspection_notes,
      c.status,
      c.approved_by,
      c.approved_at,
      c.expense_id,
      c.created_by,
      c.created_at,
      c.updated_at
    FROM ludy_projects.project_subcontract_cert c
    WHERE c.org_id = ${orgId}::uuid
      AND c.project_id = ${projectId}::uuid
      AND c.subcontract_id = ${subcontractId}::uuid
      AND c.id = ${certId}::uuid
    FOR UPDATE OF c
    LIMIT 1`.execute(trx);
  return rows[0];
}

async function fetchApprovedCumulativeCertified(
  trx: Trx,
  orgId: string,
  projectId: string,
  subcontractId: string,
): Promise<{ cumulativeCertified: InstanceType<typeof Decimal>; approvedCount: number }> {
  const { rows } = await sql<{ total: string; cnt: number }>`
    SELECT
      COALESCE(pg_catalog.sum(c.certified_amount), 0)::text AS total,
      pg_catalog.count(*)::int AS cnt
    FROM ludy_projects.project_subcontract_cert c
    WHERE c.org_id = ${orgId}::uuid
      AND c.project_id = ${projectId}::uuid
      AND c.subcontract_id = ${subcontractId}::uuid
      AND c.status = 'approved'`.execute(trx);
  return {
    cumulativeCertified: money(rows[0]?.total ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
    approvedCount: Number(rows[0]?.cnt ?? 0),
  };
}

function hydrateSubcontractItems(
  rows: ReadonlyArray<RawSubcontractRow>,
  aggBySubcontract: ReadonlyMap<string, RawCertAggRow>,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
): ProjectSubcontractItem[] {
  return rows.map((row) => {
    const agg = aggBySubcontract.get(row.id);
    const contractDec = money(row.contract_amount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const certDec = money(agg?.cumulative_certified ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const retDec = money(agg?.cumulative_retention_held ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const netDec = money(agg?.cumulative_net_payable ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const remDec = contractDec.minus(certDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const pctDec = contractDec.greaterThan(ZERO)
      ? certDec.mul(HUNDRED).div(contractDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      : ZERO;
    const profile = profiles.get(row.created_by);
    return {
      id: row.id,
      projectId: row.project_id,
      budgetLineId: row.budget_line_id,
      budgetLineCode: row.budget_line_code,
      budgetLineName: row.budget_line_name,
      code: row.code,
      vendorName: row.vendor_name,
      vendorContact: row.vendor_contact,
      title: row.title,
      scopeSummary: row.scope_summary,
      contractAmount: formatMoney2(contractDec),
      currency: row.currency as ProjectSubcontractCurrencyContract,
      retentionPercent: formatMoney2(money(row.retention_percent)),
      startDate: row.start_date === null ? null : toDateString(row.start_date),
      dueDate: row.due_date === null ? null : toDateString(row.due_date),
      status: row.status as ProjectSubcontractStatusContract,
      cumulativeCertified: formatMoney2(certDec),
      cumulativeRetentionHeld: formatMoney2(retDec),
      cumulativeNetPayable: formatMoney2(netDec),
      remainingBalance: formatMoney2(remDec),
      certifiedPercent: formatMoney2(pctDec),
      certCount: Number(agg?.cert_count ?? 0),
      approvedCertCount: Number(agg?.approved_cert_count ?? 0),
      pendingCertCount: Number(agg?.pending_cert_count ?? 0),
      createdBy: row.created_by,
      createdByName: profile ? (profile.displayName ?? profile.email ?? null) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

function hydrateCertItems(
  rows: ReadonlyArray<RawCertRow>,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
): ProjectSubcontractCertItem[] {
  return rows.map((row) => {
    const creator = profiles.get(row.created_by);
    const approver = row.approved_by ? profiles.get(row.approved_by) : undefined;
    return {
      id: row.id,
      projectId: row.project_id,
      subcontractId: row.subcontract_id,
      certNo: Number(row.cert_no),
      periodFrom: row.period_from === null ? null : toDateString(row.period_from),
      periodTo: row.period_to === null ? null : toDateString(row.period_to),
      siteLogId: row.site_log_id,
      siteLogDate: row.site_log_date === null ? null : toDateString(row.site_log_date),
      siteLogTitle: row.site_log_title,
      siteLogPhotoCount: Number(row.site_log_photo_count ?? 0),
      claimedAmount: formatMoney2(money(row.claimed_amount)),
      certifiedAmount: formatMoney2(money(row.certified_amount)),
      retentionHeld: formatMoney2(money(row.retention_held)),
      netPayable: formatMoney2(money(row.net_payable)),
      currency: row.currency as ProjectSubcontractCurrencyContract,
      workSummary: row.work_summary,
      inspectionNotes: row.inspection_notes,
      status: row.status as ProjectSubcontractCertStatusContract,
      approvedBy: row.approved_by,
      approvedByName: approver ? (approver.displayName ?? approver.email ?? null) : null,
      approvedAt: row.approved_at === null ? null : toIso(row.approved_at),
      expenseId: row.expense_id,
      createdBy: row.created_by,
      createdByName: creator ? (creator.displayName ?? creator.email ?? null) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

async function fetchHydratedSubcontractById(
  trx: Trx,
  orgId: string,
  projectId: string,
  subcontractId: string,
): Promise<ProjectSubcontractItem | undefined> {
  const { rows } = await sql<RawSubcontractRow>`
    SELECT
      ps.id,
      ps.project_id,
      ps.budget_line_id,
      pbl.code AS budget_line_code,
      pbl.name AS budget_line_name,
      ps.code,
      ps.vendor_name,
      ps.vendor_contact,
      ps.title,
      ps.scope_summary,
      ps.contract_amount::text AS contract_amount,
      ps.currency,
      ps.retention_percent::text AS retention_percent,
      ps.start_date::text AS start_date,
      ps.due_date::text AS due_date,
      ps.status,
      ps.created_by,
      ps.created_at,
      ps.updated_at
    FROM ludy_projects.project_subcontract ps
    LEFT JOIN ludy_projects.project_budget_line pbl
      ON pbl.org_id = ps.org_id
     AND pbl.project_id = ps.project_id
     AND pbl.id = ps.budget_line_id
    WHERE ps.org_id = ${orgId}::uuid
      AND ps.project_id = ${projectId}::uuid
      AND ps.id = ${subcontractId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return undefined;

  const [{ rows: aggRows }, profiles] = await Promise.all([
    sql<RawCertAggRow>`
      SELECT
        c.subcontract_id,
        pg_catalog.count(*)::int AS cert_count,
        pg_catalog.count(*) FILTER (WHERE c.status = 'approved')::int AS approved_cert_count,
        pg_catalog.count(*) FILTER (WHERE c.status IN ('draft', 'submitted'))::int AS pending_cert_count,
        COALESCE(pg_catalog.sum(c.certified_amount) FILTER (WHERE c.status = 'approved'), 0)::text AS cumulative_certified,
        COALESCE(pg_catalog.sum(c.retention_held) FILTER (WHERE c.status = 'approved'), 0)::text AS cumulative_retention_held,
        COALESCE(pg_catalog.sum(c.net_payable) FILTER (WHERE c.status = 'approved'), 0)::text AS cumulative_net_payable
      FROM ludy_projects.project_subcontract_cert c
      WHERE c.org_id = ${orgId}::uuid
        AND c.project_id = ${projectId}::uuid
        AND c.subcontract_id = ${subcontractId}::uuid
      GROUP BY c.subcontract_id`.execute(trx),
    memberProfilesMap(trx, [row.created_by]),
  ]);

  const aggMap = new Map<string, RawCertAggRow>();
  for (const a of aggRows) aggMap.set(a.subcontract_id, a);
  return hydrateSubcontractItems([row], aggMap, profiles)[0];
}

async function fetchHydratedCertById(
  trx: Trx,
  orgId: string,
  projectId: string,
  subcontractId: string,
  certId: string,
): Promise<ProjectSubcontractCertItem | undefined> {
  const { rows } = await sql<RawCertRow>`
    SELECT
      c.id,
      c.project_id,
      c.subcontract_id,
      c.cert_no,
      c.period_from::text AS period_from,
      c.period_to::text AS period_to,
      c.site_log_id,
      sl.log_date::text AS site_log_date,
      sl.title AS site_log_title,
      COALESCE(
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_projects.project_site_log_photo slp
          WHERE slp.org_id = c.org_id
            AND slp.project_id = c.project_id
            AND slp.site_log_id = c.site_log_id
        ),
        0
      )::int AS site_log_photo_count,
      c.claimed_amount::text AS claimed_amount,
      c.certified_amount::text AS certified_amount,
      c.retention_held::text AS retention_held,
      c.net_payable::text AS net_payable,
      c.currency,
      c.work_summary,
      c.inspection_notes,
      c.status,
      c.approved_by,
      c.approved_at,
      c.expense_id,
      c.created_by,
      c.created_at,
      c.updated_at
    FROM ludy_projects.project_subcontract_cert c
    LEFT JOIN ludy_projects.project_site_log sl
      ON sl.org_id = c.org_id
     AND sl.project_id = c.project_id
     AND sl.id = c.site_log_id
    WHERE c.org_id = ${orgId}::uuid
      AND c.project_id = ${projectId}::uuid
      AND c.subcontract_id = ${subcontractId}::uuid
      AND c.id = ${certId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return undefined;

  const userIds = [row.created_by, ...(row.approved_by ? [row.approved_by] : [])];
  const profiles = await memberProfilesMap(trx, userIds);
  return hydrateCertItems([row], profiles)[0];
}

export async function loadProjectSubcontractSummary(
  trx: Trx,
  orgId: string,
  project: Pick<ProjectRow, 'id' | 'budget_currency'>,
): Promise<ProjectSubcontractSummary> {
  const [{ rows: subRows }, { rows: certRows }] = await Promise.all([
    sql<{
      subcontract_count: number;
      active_count: number;
      completed_count: number;
      total_contracted: string;
    }>`
      SELECT
        pg_catalog.count(*)::int AS subcontract_count,
        pg_catalog.count(*) FILTER (WHERE ps.status = 'active')::int AS active_count,
        pg_catalog.count(*) FILTER (WHERE ps.status = 'completed')::int AS completed_count,
        COALESCE(pg_catalog.sum(ps.contract_amount) FILTER (WHERE ps.status <> 'terminated'), 0)::text AS total_contracted
      FROM ludy_projects.project_subcontract ps
      WHERE ps.org_id = ${orgId}::uuid
        AND ps.project_id = ${project.id}::uuid`.execute(trx),
    sql<{
      total_certified: string;
      total_certified_active: string;
      total_retention_held: string;
      total_net_payable: string;
      pending_cert_count: number;
    }>`
      SELECT
        COALESCE(pg_catalog.sum(c.certified_amount) FILTER (WHERE c.status = 'approved'), 0)::text AS total_certified,
        COALESCE(pg_catalog.sum(c.certified_amount) FILTER (WHERE c.status = 'approved' AND ps.status <> 'terminated'), 0)::text AS total_certified_active,
        COALESCE(pg_catalog.sum(c.retention_held) FILTER (WHERE c.status = 'approved'), 0)::text AS total_retention_held,
        COALESCE(pg_catalog.sum(c.net_payable) FILTER (WHERE c.status = 'approved'), 0)::text AS total_net_payable,
        pg_catalog.count(*) FILTER (WHERE c.status IN ('draft', 'submitted'))::int AS pending_cert_count
      FROM ludy_projects.project_subcontract_cert c
      JOIN ludy_projects.project_subcontract ps
        ON ps.org_id = c.org_id
       AND ps.project_id = c.project_id
       AND ps.id = c.subcontract_id
      WHERE c.org_id = ${orgId}::uuid
        AND c.project_id = ${project.id}::uuid`.execute(trx),
  ]);

  const s = subRows[0];
  const c = certRows[0];
  const totalContractedDec = money(s?.total_contracted ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalCertifiedDec = money(c?.total_certified ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalCertifiedActiveDec = money(c?.total_certified_active ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalRetentionDec = money(c?.total_retention_held ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalNetPayableDec = money(c?.total_net_payable ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalRemainingDec = totalContractedDec.minus(totalCertifiedActiveDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  return {
    projectId: project.id,
    subcontractCount: Number(s?.subcontract_count ?? 0),
    activeCount: Number(s?.active_count ?? 0),
    completedCount: Number(s?.completed_count ?? 0),
    totalContracted: formatMoney2(totalContractedDec),
    totalCertified: formatMoney2(totalCertifiedDec),
    totalRetentionHeld: formatMoney2(totalRetentionDec),
    totalNetPayable: formatMoney2(totalNetPayableDec),
    totalRemaining: formatMoney2(totalRemainingDec),
    pendingCertCount: Number(c?.pending_cert_count ?? 0),
    currency: summaryCurrencyForProject(project.budget_currency),
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const projectSubcontractList = defineQuery({
  name: 'projects.subcontract.list',
  input: zProjectSubcontractListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSubcontractListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);
    const limit = Math.min(input.limit ?? 50, PROJECT_SUBCONTRACT_LIST_LIMIT_MAX);

    let whereSql = sql`ps.org_id = ${ctx.orgId}::uuid AND ps.project_id = ${project.id}::uuid`;
    if (input.status !== undefined) {
      whereSql = sql`${whereSql} AND ps.status = ${input.status}`;
    }
    if (input.budgetLineId !== undefined) {
      whereSql = sql`${whereSql} AND ps.budget_line_id = ${input.budgetLineId}::uuid`;
    }
    if (input.cursor !== undefined) {
      const cursorDate = new Date(input.cursor.updatedAt);
      if (Number.isNaN(cursorDate.getTime())) {
        throw new DomainError('PROJECT_SUBCONTRACT_INVALID_DATES', 422, 'Con trỏ phân trang không hợp lệ');
      }
      whereSql = sql`${whereSql} AND (ps.updated_at, ps.id) < (${cursorDate.toISOString()}::timestamptz, ${input.cursor.id}::uuid)`;
    }

    const [{ rows: fetchedRows }, summary] = await Promise.all([
      sql<RawSubcontractRow>`
        SELECT
          ps.id,
          ps.project_id,
          ps.budget_line_id,
          pbl.code AS budget_line_code,
          pbl.name AS budget_line_name,
          ps.code,
          ps.vendor_name,
          ps.vendor_contact,
          ps.title,
          ps.scope_summary,
          ps.contract_amount::text AS contract_amount,
          ps.currency,
          ps.retention_percent::text AS retention_percent,
          ps.start_date::text AS start_date,
          ps.due_date::text AS due_date,
          ps.status,
          ps.created_by,
          ps.created_at,
          ps.updated_at
        FROM ludy_projects.project_subcontract ps
        LEFT JOIN ludy_projects.project_budget_line pbl
          ON pbl.org_id = ps.org_id
         AND pbl.project_id = ps.project_id
         AND pbl.id = ps.budget_line_id
        WHERE ${whereSql}
        ORDER BY ps.updated_at DESC, ps.id DESC
        LIMIT ${limit + 1}`.execute(ctx.trx),
      loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project),
    ]);

    const hasMore = fetchedRows.length > limit;
    const subRows = hasMore ? fetchedRows.slice(0, limit) : fetchedRows;
    const lastRow = hasMore ? subRows[subRows.length - 1] : undefined;
    const nextCursor = lastRow ? { updatedAt: toIso(lastRow.updated_at), id: lastRow.id } : null;

    const subIds = subRows.map((r) => r.id);
    const aggMap = new Map<string, RawCertAggRow>();
    if (subIds.length > 0) {
      const { rows: aggRows } = await sql<RawCertAggRow>`
        SELECT
          c.subcontract_id,
          pg_catalog.count(*)::int AS cert_count,
          pg_catalog.count(*) FILTER (WHERE c.status = 'approved')::int AS approved_cert_count,
          pg_catalog.count(*) FILTER (WHERE c.status IN ('draft', 'submitted'))::int AS pending_cert_count,
          COALESCE(pg_catalog.sum(c.certified_amount) FILTER (WHERE c.status = 'approved'), 0)::text AS cumulative_certified,
          COALESCE(pg_catalog.sum(c.retention_held) FILTER (WHERE c.status = 'approved'), 0)::text AS cumulative_retention_held,
          COALESCE(pg_catalog.sum(c.net_payable) FILTER (WHERE c.status = 'approved'), 0)::text AS cumulative_net_payable
        FROM ludy_projects.project_subcontract_cert c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.project_id = ${project.id}::uuid
          AND c.subcontract_id = ANY(${subIds}::uuid[])
        GROUP BY c.subcontract_id`.execute(ctx.trx);
      for (const a of aggRows) aggMap.set(a.subcontract_id, a);
    }

    const creatorIds = [...new Set(subRows.map((r) => r.created_by))];
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const items = hydrateSubcontractItems(subRows, aggMap, profiles);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived';

    return {
      projectId: project.id,
      items,
      nextCursor,
      summary,
      canManage,
    };
  },
});

export const projectSubcontractGet = defineQuery({
  name: 'projects.subcontract.get',
  input: zProjectSubcontractGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSubcontractDetail> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);
    const subcontract = await fetchHydratedSubcontractById(
      ctx.trx,
      ctx.orgId,
      project.id,
      input.subcontractId,
    );
    if (!subcontract) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }

    const [{ rows: certRows }, budgetLineRow] = await Promise.all([
      sql<RawCertRow>`
        SELECT
          c.id,
          c.project_id,
          c.subcontract_id,
          c.cert_no,
          c.period_from::text AS period_from,
          c.period_to::text AS period_to,
          c.site_log_id,
          sl.log_date::text AS site_log_date,
          sl.title AS site_log_title,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_site_log_photo slp
              WHERE slp.org_id = c.org_id
                AND slp.project_id = c.project_id
                AND slp.site_log_id = c.site_log_id
            ),
            0
          )::int AS site_log_photo_count,
          c.claimed_amount::text AS claimed_amount,
          c.certified_amount::text AS certified_amount,
          c.retention_held::text AS retention_held,
          c.net_payable::text AS net_payable,
          c.currency,
          c.work_summary,
          c.inspection_notes,
          c.status,
          c.approved_by,
          c.approved_at,
          c.expense_id,
          c.created_by,
          c.created_at,
          c.updated_at
        FROM ludy_projects.project_subcontract_cert c
        LEFT JOIN ludy_projects.project_site_log sl
          ON sl.org_id = c.org_id
         AND sl.project_id = c.project_id
         AND sl.id = c.site_log_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.project_id = ${project.id}::uuid
          AND c.subcontract_id = ${subcontract.id}::uuid
        ORDER BY c.cert_no DESC, c.id DESC
        LIMIT ${PROJECT_SUBCONTRACT_CERTS_MAX_PER_PACKAGE}`.execute(ctx.trx),
      subcontract.budgetLineId
        ? ctx.trx
            .selectFrom('ludy_projects.project_budget_line')
            .select(['id', 'code', 'name', 'category', 'revised_amount', 'currency', 'status'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', '=', subcontract.budgetLineId)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const userIds = [
      ...new Set(
        certRows.flatMap((r) => (r.approved_by ? [r.created_by, r.approved_by] : [r.created_by])),
      ),
    ];
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const certs = hydrateCertItems(certRows, profiles);

    const budgetLine: ProjectSubcontractBudgetLineBrief | null = budgetLineRow
      ? {
          id: budgetLineRow.id,
          code: budgetLineRow.code,
          name: budgetLineRow.name,
          category: budgetLineRow.category,
          revisedAmount: formatCostDecimalOutput(budgetLineRow.revised_amount) ?? '0.0000',
          currency: budgetLineRow.currency,
          status: budgetLineRow.status,
        }
      : null;

    const canManage = canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived';
    return { subcontract, certs, budgetLine, canManage };
  },
});

export const projectSubcontractSummary = defineQuery({
  name: 'projects.subcontract.summary',
  input: zProjectSubcontractSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSubcontractSummaryResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);
    const summary = await loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived';
    return { summary, canManage };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const projectSubcontractCreate = defineCommand({
  name: 'projects.subcontract.create',
  input: zProjectSubcontractCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract', [
      'org_id',
      'project_id',
      'budget_line_id',
      'code',
      'vendor_name',
      'vendor_contact',
      'title',
      'scope_summary',
      'contract_amount',
      'currency',
      'retention_percent',
      'start_date',
      'due_date',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSubcontractMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const currency = resolveProjectSubcontractCurrency(project.budget_currency, input.currency);
    const contractAmountDec = parseMoney2(input.contractAmount, {
      allowZero: false,
      currency,
      label: 'Giá trị hợp đồng thầu phụ',
    });
    const retentionPercentDec = parseRetentionPercent(input.retentionPercent);
    const startDate = input.startDate ?? null;
    const dueDate = input.dueDate ?? null;
    assertDateOrder(startDate, dueDate);

    const budgetLineId = input.budgetLineId ?? null;
    if (budgetLineId !== null) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, budgetLineId);
    }

    const code = input.code
      ? input.code.trim().toUpperCase()
      : await generateNextSubcontractCode(ctx.trx, ctx.orgId, project.id);

    let insertedId: string;
    try {
      const inserted = await ctx.trx
        .insertInto('ludy_projects.project_subcontract')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          budget_line_id: budgetLineId,
          code,
          vendor_name: input.vendorName.trim(),
          vendor_contact: input.vendorContact.trim(),
          title: input.title.trim(),
          scope_summary: input.scopeSummary.trim(),
          contract_amount: formatMoney2(contractAmountDec),
          currency,
          retention_percent: formatMoney2(retentionPercentDec),
          start_date: startDate,
          due_date: dueDate,
          status: input.status,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      insertedId = inserted.id;
    } catch (error) {
      if (pgCode(error) === '23505' && pgConstraint(error) === 'project_subcontract_code_uq') {
        throw new DomainError(
          'PROJECT_SUBCONTRACT_CODE_EXISTS',
          409,
          'Mã gói thầu phụ này đã tồn tại trong dự án',
        );
      }
      throw error;
    }

    const [subcontract, summary] = await Promise.all([
      fetchHydratedSubcontractById(ctx.trx, ctx.orgId, project.id, insertedId),
      loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project),
    ]);

    ctx.audit({
      projectId: project.id,
      subcontractId: subcontract!.id,
      code: subcontract!.code,
      budgetLineId: subcontract!.budgetLineId,
      vendorName: auditValue(PROJECT_SUBCONTRACT, 'vendor_name', subcontract!.vendorName),
      vendorContact: auditValue(PROJECT_SUBCONTRACT, 'vendor_contact', subcontract!.vendorContact),
      title: auditValue(PROJECT_SUBCONTRACT, 'title', subcontract!.title),
      scopeSummary: auditValue(PROJECT_SUBCONTRACT, 'scope_summary', subcontract!.scopeSummary),
      contractAmount: subcontract!.contractAmount,
      currency: subcontract!.currency,
      retentionPercent: subcontract!.retentionPercent,
      status: subcontract!.status,
    });
    await ctx.emit('projects.subcontract.created', {
      projectId: project.id,
      subcontractId: subcontract!.id,
      code: subcontract!.code,
      contractAmount: subcontract!.contractAmount,
      currency: subcontract!.currency,
    });
    await ctx.activity('projects.project', project.id, 'projects.subcontract.created', 'Tạo gói thầu phụ');

    return { subcontract: subcontract!, summary };
  },
});

export const projectSubcontractUpdate = defineCommand({
  name: 'projects.subcontract.update',
  input: zProjectSubcontractUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract', [
      'budget_line_id',
      'code',
      'vendor_name',
      'vendor_contact',
      'title',
      'scope_summary',
      'contract_amount',
      'retention_percent',
      'start_date',
      'due_date',
      'status',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSubcontractMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchSubcontractRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      input.subcontractId,
    );
    if (!existing) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }
    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, 'PROJECT_SUBCONTRACT_STALE');

    const nextBudgetLineId =
      input.budgetLineId !== undefined ? input.budgetLineId : existing.budget_line_id;
    if (nextBudgetLineId !== null && nextBudgetLineId !== existing.budget_line_id) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, nextBudgetLineId);
    }

    const nextCode = input.code !== undefined ? input.code.trim().toUpperCase() : existing.code;
    const nextVendorName =
      input.vendorName !== undefined ? input.vendorName.trim() : existing.vendor_name;
    const nextVendorContact =
      input.vendorContact !== undefined ? input.vendorContact.trim() : existing.vendor_contact;
    const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
    const nextScopeSummary =
      input.scopeSummary !== undefined ? input.scopeSummary.trim() : existing.scope_summary;
    const subcontractCurrency = existing.currency as ProjectSubcontractCurrencyContract;
    const nextContractDec =
      input.contractAmount !== undefined
        ? parseMoney2(input.contractAmount, {
            allowZero: false,
            currency: subcontractCurrency,
            label: 'Giá trị hợp đồng thầu phụ',
          })
        : money(existing.contract_amount).toDecimalPlaces(currencyScale(subcontractCurrency), Decimal.ROUND_HALF_UP);
    const nextRetentionDec =
      input.retentionPercent !== undefined
        ? parseRetentionPercent(input.retentionPercent)
        : money(existing.retention_percent).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    const existingStart = existing.start_date === null ? null : toDateString(existing.start_date);
    const existingDue = existing.due_date === null ? null : toDateString(existing.due_date);
    const nextStartDate = input.startDate !== undefined ? input.startDate : existingStart;
    const nextDueDate = input.dueDate !== undefined ? input.dueDate : existingDue;
    assertDateOrder(nextStartDate, nextDueDate);

    if (input.contractAmount !== undefined) {
      const { cumulativeCertified } = await fetchApprovedCumulativeCertified(
        ctx.trx,
        ctx.orgId,
        project.id,
        existing.id,
      );
      if (nextContractDec.lessThan(cumulativeCertified)) {
        throw new DomainError(
          'PROJECT_SUBCONTRACT_AMOUNT_BELOW_CERTIFIED',
          409,
          'Giá trị hợp đồng không được nhỏ hơn tổng giá trị đã nghiệm thu phê duyệt',
        );
      }
    }

    const nextStatus = input.status ?? (existing.status as ProjectSubcontractStatusContract);
    const approvalContextChanged =
      nextBudgetLineId !== existing.budget_line_id ||
      nextCode !== existing.code ||
      nextVendorName !== existing.vendor_name ||
      nextTitle !== existing.title ||
      formatMoney2(nextContractDec) !== formatMoney2(money(existing.contract_amount)) ||
      formatMoney2(nextRetentionDec) !== formatMoney2(money(existing.retention_percent));

    try {
      await ctx.trx
        .updateTable('ludy_projects.project_subcontract')
        .set({
          budget_line_id: nextBudgetLineId,
          code: nextCode,
          vendor_name: nextVendorName,
          vendor_contact: nextVendorContact,
          title: nextTitle,
          scope_summary: nextScopeSummary,
          contract_amount: formatMoney2(nextContractDec),
          retention_percent: formatMoney2(nextRetentionDec),
          start_date: nextStartDate,
          due_date: nextDueDate,
          status: nextStatus,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .execute();
    } catch (error) {
      if (pgCode(error) === '23505' && pgConstraint(error) === 'project_subcontract_code_uq') {
        throw new DomainError(
          'PROJECT_SUBCONTRACT_CODE_EXISTS',
          409,
          'Mã gói thầu phụ này đã tồn tại trong dự án',
        );
      }
      throw error;
    }

    if (approvalContextChanged) {
      await ctx.trx
        .updateTable('ludy_projects.project_subcontract_cert')
        .set({
          updated_at: sql<Date>`GREATEST(updated_at + interval '1 millisecond', ${ctx.now}::timestamptz)`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('subcontract_id', '=', existing.id)
        .where('status', 'in', ['draft', 'submitted'])
        .execute();
    }

    const [subcontract, summary] = await Promise.all([
      fetchHydratedSubcontractById(ctx.trx, ctx.orgId, project.id, existing.id),
      loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project),
    ]);

    ctx.audit({
      projectId: project.id,
      subcontractId: subcontract!.id,
      code: subcontract!.code,
      budgetLineId: subcontract!.budgetLineId,
      vendorName: auditValue(PROJECT_SUBCONTRACT, 'vendor_name', subcontract!.vendorName),
      vendorContact: auditValue(PROJECT_SUBCONTRACT, 'vendor_contact', subcontract!.vendorContact),
      title: auditValue(PROJECT_SUBCONTRACT, 'title', subcontract!.title),
      scopeSummary: auditValue(PROJECT_SUBCONTRACT, 'scope_summary', subcontract!.scopeSummary),
      contractAmount: subcontract!.contractAmount,
      retentionPercent: subcontract!.retentionPercent,
      status: subcontract!.status,
    });
    await ctx.emit('projects.subcontract.updated', {
      projectId: project.id,
      subcontractId: subcontract!.id,
      status: subcontract!.status,
    });
    await ctx.activity('projects.project', project.id, 'projects.subcontract.updated', 'Cập nhật gói thầu phụ');

    return { subcontract: subcontract!, summary };
  },
});

export const projectSubcontractDelete = defineCommand({
  name: 'projects.subcontract.delete',
  input: zProjectSubcontractDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', [
      'org_id',
      'project_id',
      'subcontract_id',
      'id',
    ]),
    // Deleting a subcontract clears subcontract_id via ON DELETE SET NULL (subcontract_id) on project_punch_items.
    tableWrite(TABLES, 'ludy_projects', 'project_punch_items', ['subcontract_id']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSubcontractDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchSubcontractRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      input.subcontractId,
    );
    if (!existing) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }

    const { approvedCount } = await fetchApprovedCumulativeCertified(
      ctx.trx,
      ctx.orgId,
      project.id,
      existing.id,
    );
    if (approvedCount > 0) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_HAS_APPROVED_CERTS',
        409,
        'Không thể xóa gói thầu phụ đã có biên bản nghiệm thu được phê duyệt',
      );
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_subcontract')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const summary = await loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project);

    ctx.audit({
      projectId: project.id,
      subcontractId: existing.id,
      code: existing.code,
    });
    await ctx.emit('projects.subcontract.deleted', {
      projectId: project.id,
      subcontractId: existing.id,
    });
    await ctx.activity('projects.project', project.id, 'projects.subcontract.deleted', 'Xóa gói thầu phụ');

    return {
      projectId: project.id,
      subcontractId: existing.id,
      deleted: true,
      summary,
    };
  },
});

export const projectSubcontractCreateCert = defineCommand({
  name: 'projects.subcontract.create_cert',
  input: zProjectSubcontractCertCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', [
      'org_id',
      'project_id',
      'subcontract_id',
      'cert_no',
      'period_from',
      'period_to',
      'site_log_id',
      'claimed_amount',
      'certified_amount',
      'retention_held',
      'net_payable',
      'currency',
      'work_summary',
      'inspection_notes',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract', ['next_cert_no', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSubcontractCertMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const subcontractRow = await fetchSubcontractRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      input.subcontractId,
    );
    if (!subcontractRow) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }
    assertSubcontractCertAllowedStatus(subcontractRow.status);

    const periodFrom = input.periodFrom ?? null;
    const periodTo = input.periodTo ?? null;
    assertDateOrder(periodFrom, periodTo);

    const siteLogId = input.siteLogId ?? null;
    if (siteLogId !== null) {
      await assertSiteLogBelongsToProject(ctx.trx, ctx.orgId, project.id, siteLogId);
    }

    const subcontractCurrency = subcontractRow.currency as ProjectSubcontractCurrencyContract;
    const claimedDec = parseMoney2(input.claimedAmount, {
      allowZero: false,
      currency: subcontractCurrency,
      label: 'Giá trị đề nghị thanh toán',
    });
    const amounts = computeSubcontractCertAmounts({
      certifiedAmount: input.certifiedAmount ?? formatMoney2(claimedDec),
      retentionPercent: subcontractRow.retention_percent,
      currency: subcontractCurrency,
      explicitRetentionHeld: input.retentionHeld,
    });
    if (amounts.certifiedDec.greaterThan(claimedDec)) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
        422,
        'Giá trị nghiệm thu không được vượt quá giá trị đề nghị thanh toán',
      );
    }

    const { rows: seqRows } = await sql<{ cnt: number; max_no: number }>`
      SELECT
        pg_catalog.count(*)::int AS cnt,
        COALESCE(pg_catalog.max(c.cert_no), 0)::int AS max_no
      FROM ludy_projects.project_subcontract_cert c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.subcontract_id = ${subcontractRow.id}::uuid`.execute(ctx.trx);
    const currentCount = Number(seqRows[0]?.cnt ?? 0);
    if (currentCount >= PROJECT_SUBCONTRACT_CERTS_MAX_PER_PACKAGE) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_LIMIT',
        409,
        `Mỗi gói thầu phụ chỉ hỗ trợ tối đa ${PROJECT_SUBCONTRACT_CERTS_MAX_PER_PACKAGE} biên bản nghiệm thu`,
      );
    }
    const nextCertNo = Math.max(
      Number(subcontractRow.next_cert_no ?? 1),
      Number(seqRows[0]?.max_no ?? 0) + 1,
    );

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_subcontract_cert')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        subcontract_id: subcontractRow.id,
        cert_no: nextCertNo,
        period_from: periodFrom,
        period_to: periodTo,
        site_log_id: siteLogId,
        claimed_amount: formatMoney2(claimedDec),
        certified_amount: amounts.certifiedAmount,
        retention_held: amounts.retentionHeld,
        net_payable: amounts.netPayable,
        currency: subcontractCurrency,
        work_summary: input.workSummary.trim(),
        inspection_notes: input.inspectionNotes.trim(),
        status: input.status,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_projects.project_subcontract')
      .set({ next_cert_no: nextCertNo + 1, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', subcontractRow.id)
      .execute();

    const [cert, subcontract, summary] = await Promise.all([
      fetchHydratedCertById(ctx.trx, ctx.orgId, project.id, subcontractRow.id, inserted.id),
      fetchHydratedSubcontractById(ctx.trx, ctx.orgId, project.id, subcontractRow.id),
      loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project),
    ]);

    ctx.audit({
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: cert!.id,
      certNo: cert!.certNo,
      siteLogId: cert!.siteLogId,
      claimedAmount: cert!.claimedAmount,
      certifiedAmount: cert!.certifiedAmount,
      retentionHeld: cert!.retentionHeld,
      netPayable: cert!.netPayable,
      currency: cert!.currency,
      workSummary: auditValue(PROJECT_SUBCONTRACT_CERT, 'work_summary', cert!.workSummary),
      inspectionNotes: auditValue(PROJECT_SUBCONTRACT_CERT, 'inspection_notes', cert!.inspectionNotes),
      status: cert!.status,
    });
    await ctx.emit('projects.subcontract.cert_created', {
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: cert!.id,
      certNo: cert!.certNo,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.subcontract.cert_created',
      'Tạo biên bản nghiệm thu đợt thầu phụ',
    );

    return { cert: cert!, subcontract: subcontract!, summary };
  },
});

export const projectSubcontractUpdateCert = defineCommand({
  name: 'projects.subcontract.update_cert',
  input: zProjectSubcontractCertUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', [
      'period_from',
      'period_to',
      'site_log_id',
      'claimed_amount',
      'certified_amount',
      'retention_held',
      'net_payable',
      'work_summary',
      'inspection_notes',
      'status',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSubcontractCertMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const subcontractRow = await fetchSubcontractRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      input.subcontractId,
    );
    if (!subcontractRow) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }

    const existingCert = await fetchCertRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      subcontractRow.id,
      input.certId,
    );
    if (!existingCert) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_NOT_FOUND',
        404,
        'Không tìm thấy biên bản nghiệm thu này',
      );
    }
    assertExpectedUpdatedAt(
      existingCert.updated_at,
      input.expectedUpdatedAt,
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );

    if (existingCert.status !== 'draft' && existingCert.status !== 'submitted') {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_NOT_EDITABLE',
        409,
        'Biên bản nghiệm thu đã phê duyệt hoặc từ chối nên không thể chỉnh sửa',
      );
    }

    const existingFrom = existingCert.period_from === null ? null : toDateString(existingCert.period_from);
    const existingTo = existingCert.period_to === null ? null : toDateString(existingCert.period_to);
    const nextPeriodFrom = input.periodFrom !== undefined ? input.periodFrom : existingFrom;
    const nextPeriodTo = input.periodTo !== undefined ? input.periodTo : existingTo;
    assertDateOrder(nextPeriodFrom, nextPeriodTo);

    const nextSiteLogId = input.siteLogId !== undefined ? input.siteLogId : existingCert.site_log_id;
    if (nextSiteLogId !== null && nextSiteLogId !== existingCert.site_log_id) {
      await assertSiteLogBelongsToProject(ctx.trx, ctx.orgId, project.id, nextSiteLogId);
    }

    const subcontractCurrency = subcontractRow.currency as ProjectSubcontractCurrencyContract;
    const prevClaimedDec = money(existingCert.claimed_amount).toDecimalPlaces(
      currencyScale(subcontractCurrency),
      Decimal.ROUND_HALF_UP,
    );
    const prevCertifiedDec = money(existingCert.certified_amount).toDecimalPlaces(
      currencyScale(subcontractCurrency),
      Decimal.ROUND_HALF_UP,
    );
    const nextClaimedDec =
      input.claimedAmount !== undefined
        ? parseMoney2(input.claimedAmount, {
            allowZero: false,
            currency: subcontractCurrency,
            label: 'Giá trị đề nghị thanh toán',
          })
        : prevClaimedDec;

    const autoRederiveCertified =
      input.claimedAmount !== undefined &&
      input.certifiedAmount === undefined &&
      prevCertifiedDec.equals(prevClaimedDec);
    const nextCertifiedRaw =
      input.certifiedAmount !== undefined
        ? input.certifiedAmount
        : autoRederiveCertified
          ? formatMoney2(nextClaimedDec)
          : existingCert.certified_amount;
    const explicitRetentionRaw =
      input.retentionHeld !== undefined
        ? input.retentionHeld
        : input.certifiedAmount !== undefined || autoRederiveCertified
          ? undefined
          : existingCert.retention_held;
    const amounts = computeSubcontractCertAmounts({
      certifiedAmount: nextCertifiedRaw,
      retentionPercent: subcontractRow.retention_percent,
      currency: subcontractCurrency,
      explicitRetentionHeld: explicitRetentionRaw,
    });
    if (amounts.certifiedDec.greaterThan(nextClaimedDec)) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
        422,
        'Giá trị nghiệm thu không được vượt quá giá trị đề nghị thanh toán',
      );
    }

    const nextWorkSummary =
      input.workSummary !== undefined ? input.workSummary.trim() : existingCert.work_summary;
    const nextInspectionNotes =
      input.inspectionNotes !== undefined
        ? input.inspectionNotes.trim()
        : existingCert.inspection_notes;
    const nextStatus = input.status ?? (existingCert.status as 'draft' | 'submitted');

    await ctx.trx
      .updateTable('ludy_projects.project_subcontract_cert')
      .set({
        period_from: nextPeriodFrom,
        period_to: nextPeriodTo,
        site_log_id: nextSiteLogId,
        claimed_amount: formatMoney2(nextClaimedDec),
        certified_amount: amounts.certifiedAmount,
        retention_held: amounts.retentionHeld,
        net_payable: amounts.netPayable,
        work_summary: nextWorkSummary,
        inspection_notes: nextInspectionNotes,
        status: nextStatus,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('subcontract_id', '=', subcontractRow.id)
      .where('id', '=', existingCert.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_projects.project_subcontract')
      .set({ updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', subcontractRow.id)
      .execute();

    const [cert, subcontract, summary] = await Promise.all([
      fetchHydratedCertById(ctx.trx, ctx.orgId, project.id, subcontractRow.id, existingCert.id),
      fetchHydratedSubcontractById(ctx.trx, ctx.orgId, project.id, subcontractRow.id),
      loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project),
    ]);

    ctx.audit({
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: cert!.id,
      certNo: cert!.certNo,
      siteLogId: cert!.siteLogId,
      claimedAmount: cert!.claimedAmount,
      certifiedAmount: cert!.certifiedAmount,
      retentionHeld: cert!.retentionHeld,
      netPayable: cert!.netPayable,
      workSummary: auditValue(PROJECT_SUBCONTRACT_CERT, 'work_summary', cert!.workSummary),
      inspectionNotes: auditValue(PROJECT_SUBCONTRACT_CERT, 'inspection_notes', cert!.inspectionNotes),
      status: cert!.status,
    });
    await ctx.emit('projects.subcontract.cert_updated', {
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: cert!.id,
      status: cert!.status,
    });

    return { cert: cert!, subcontract: subcontract!, summary };
  },
});

export const projectSubcontractDecideCert = defineCommand({
  name: 'projects.subcontract.decide_cert',
  input: zProjectSubcontractCertDecideInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', [
      'certified_amount',
      'retention_held',
      'net_payable',
      'inspection_notes',
      'status',
      'approved_by',
      'approved_at',
      'expense_id',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_expense', [
      'org_id',
      'project_id',
      'budget_line_id',
      'category',
      'title',
      'vendor_name',
      'incurred_on',
      'amount',
      'currency',
      'billable',
      'billed_at',
      'invoice_ref',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSubcontractCertDecideResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const subcontractRow = await fetchSubcontractRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      input.subcontractId,
    );
    if (!subcontractRow) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }

    const existingCert = await fetchCertRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      subcontractRow.id,
      input.certId,
    );
    if (!existingCert) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_NOT_FOUND',
        404,
        'Không tìm thấy biên bản nghiệm thu này',
      );
    }
    if (input.expectedSubcontractUpdatedAt !== undefined) {
      assertExpectedUpdatedAt(
        subcontractRow.updated_at,
        input.expectedSubcontractUpdatedAt,
        'PROJECT_SUBCONTRACT_STALE',
      );
    }
    assertExpectedUpdatedAt(
      existingCert.updated_at,
      input.expectedUpdatedAt,
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );

    if (existingCert.status === 'approved' || existingCert.expense_id !== null) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_ALREADY_APPROVED',
        409,
        'Biên bản nghiệm thu này đã được phê duyệt trước đó',
      );
    }
    if (existingCert.status !== 'draft' && existingCert.status !== 'submitted') {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_NOT_EDITABLE',
        409,
        'Biên bản nghiệm thu đã được xử lý nên không thể phê duyệt hoặc từ chối lại',
      );
    }

    const nextInspectionNotes =
      input.inspectionNotes !== undefined
        ? input.inspectionNotes.trim()
        : existingCert.inspection_notes;

    if (input.decision === 'reject') {
      await ctx.trx
        .updateTable('ludy_projects.project_subcontract_cert')
        .set({
          inspection_notes: nextInspectionNotes,
          status: 'rejected',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('subcontract_id', '=', subcontractRow.id)
        .where('id', '=', existingCert.id)
        .execute();

      await ctx.trx
        .updateTable('ludy_projects.project_subcontract')
        .set({ updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', subcontractRow.id)
        .execute();

      const [cert, subcontract, summary] = await Promise.all([
        fetchHydratedCertById(ctx.trx, ctx.orgId, project.id, subcontractRow.id, existingCert.id),
        fetchHydratedSubcontractById(ctx.trx, ctx.orgId, project.id, subcontractRow.id),
        loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project),
      ]);

      ctx.audit({
        projectId: project.id,
        subcontractId: subcontractRow.id,
        certId: cert!.id,
        certNo: cert!.certNo,
        decision: 'reject',
        inspectionNotes: auditValue(PROJECT_SUBCONTRACT_CERT, 'inspection_notes', cert!.inspectionNotes),
      });
      await ctx.emit('projects.subcontract.cert_rejected', {
        projectId: project.id,
        subcontractId: subcontractRow.id,
        certId: cert!.id,
        certNo: cert!.certNo,
      });
      await ctx.activity(
        'projects.project',
        project.id,
        'projects.subcontract.cert_rejected',
        'Từ chối biên bản nghiệm thu đợt thầu phụ',
      );

      return {
        cert: cert!,
        subcontract: subcontract!,
        expenseId: null,
        summary,
        marginSummary: null,
      };
    }

    // Approve path: enforce active/completed package status, currency parity, certified <= claimed,
    // positive certified amount, cumulative overpayment cap, and atomic single-expense handoff.
    assertSubcontractCertAllowedStatus(subcontractRow.status);
    const subcontractCurrency = resolveProjectSubcontractCurrency(
      project.budget_currency,
      subcontractRow.currency as ProjectSubcontractCurrencyContract,
    );

    const claimedDec = money(existingCert.claimed_amount).toDecimalPlaces(
      currencyScale(subcontractCurrency),
      Decimal.ROUND_HALF_UP,
    );
    const finalCertifiedRaw =
      input.certifiedAmount !== undefined ? input.certifiedAmount : existingCert.certified_amount;
    const explicitRetentionRaw =
      input.retentionHeld !== undefined
        ? input.retentionHeld
        : input.certifiedAmount !== undefined
          ? undefined
          : existingCert.retention_held;
    const amounts = computeSubcontractCertAmounts({
      certifiedAmount: finalCertifiedRaw,
      retentionPercent: subcontractRow.retention_percent,
      currency: subcontractCurrency,
      explicitRetentionHeld: explicitRetentionRaw,
    });
    if (amounts.certifiedDec.lessThanOrEqualTo(ZERO)) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
        422,
        'Giá trị nghiệm thu khi phê duyệt phải lớn hơn 0',
      );
    }
    if (amounts.certifiedDec.greaterThan(claimedDec)) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
        422,
        'Giá trị nghiệm thu không được vượt quá giá trị đề nghị thanh toán',
      );
    }

    const { cumulativeCertified } = await fetchApprovedCumulativeCertified(
      ctx.trx,
      ctx.orgId,
      project.id,
      subcontractRow.id,
    );
    const contractAmountDec = money(subcontractRow.contract_amount).toDecimalPlaces(
      2,
      Decimal.ROUND_HALF_UP,
    );
    const projectedCumulative = cumulativeCertified.plus(amounts.certifiedDec);
    const overContract = projectedCumulative.greaterThan(contractAmountDec);
    if (overContract && !input.allowOverContract) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_OVER_CONTRACT',
        409,
        'Tổng giá trị nghiệm thu lũy kế vượt giá trị hợp đồng; cần xác nhận vượt hạn mức hợp đồng',
      );
    }

    let createdExpenseId: string | null = null;
    let marginSummary = null;

    if (input.recordExpense && subcontractRow.budget_line_id !== null) {
      await assertActiveBudgetLineBelongsToProject(
        ctx.trx,
        ctx.orgId,
        project.id,
        subcontractRow.budget_line_id,
      );
    }

    if (input.recordExpense && amounts.netPayableDec.greaterThan(ZERO)) {
      const incurredOn = input.incurredOn ?? vietnamToday(ctx.now);
      const expenseTitle = sliceUtf16Safe(
        `${subcontractRow.code} #${existingCert.cert_no}: ${subcontractRow.title}`,
        200,
      );
      const expenseVendorName = sliceUtf16Safe(subcontractRow.vendor_name.trim(), 120);
      const expenseNote = sliceUtf16Safe(
        nextInspectionNotes
          ? `Nghiệm thu thầu phụ ${subcontractRow.code} #${existingCert.cert_no} (${subcontractRow.vendor_name}): ${nextInspectionNotes}`
          : `Nghiệm thu thầu phụ ${subcontractRow.code} #${existingCert.cert_no} (${subcontractRow.vendor_name})`,
        1000,
      );

      const insertedExpense = await ctx.trx
        .insertInto('ludy_projects.project_expense')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          budget_line_id: subcontractRow.budget_line_id,
          category: 'contractor',
          title: expenseTitle,
          vendor_name: expenseVendorName,
          incurred_on: incurredOn,
          amount: amounts.netPayableDec.toFixed(4),
          currency: subcontractRow.currency as ProjectSubcontractCurrencyContract,
          billable: input.billable,
          billed_at: null,
          invoice_ref: sliceUtf16Safe(`${subcontractRow.code}-#${existingCert.cert_no}`, 120),
          note: expenseNote,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      createdExpenseId = insertedExpense.id;
    }

    await ctx.trx
      .updateTable('ludy_projects.project_subcontract_cert')
      .set({
        certified_amount: amounts.certifiedAmount,
        retention_held: amounts.retentionHeld,
        net_payable: amounts.netPayable,
        inspection_notes: nextInspectionNotes,
        status: 'approved',
        approved_by: userId,
        approved_at: ctx.now,
        expense_id: createdExpenseId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('subcontract_id', '=', subcontractRow.id)
      .where('id', '=', existingCert.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_projects.project_subcontract')
      .set({ updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', subcontractRow.id)
      .execute();

    if (createdExpenseId !== null) {
      marginSummary = await syncProjectCostAlertState(ctx, project);
    }

    const [cert, subcontract, summary] = await Promise.all([
      fetchHydratedCertById(ctx.trx, ctx.orgId, project.id, subcontractRow.id, existingCert.id),
      fetchHydratedSubcontractById(ctx.trx, ctx.orgId, project.id, subcontractRow.id),
      loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project),
    ]);

    ctx.audit({
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: cert!.id,
      certNo: cert!.certNo,
      decision: 'approve',
      certifiedAmount: cert!.certifiedAmount,
      retentionHeld: cert!.retentionHeld,
      netPayable: cert!.netPayable,
      currency: cert!.currency,
      allowOverContract: overContract && input.allowOverContract,
      recordExpense: input.recordExpense,
      expenseId: createdExpenseId,
      inspectionNotes: auditValue(PROJECT_SUBCONTRACT_CERT, 'inspection_notes', cert!.inspectionNotes),
    });
    await ctx.emit('projects.subcontract.cert_approved', {
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: cert!.id,
      certNo: cert!.certNo,
      certifiedAmount: cert!.certifiedAmount,
      netPayable: cert!.netPayable,
      expenseId: createdExpenseId,
      overContractOverride: overContract && input.allowOverContract,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.subcontract.cert_approved',
      'Phê duyệt biên bản nghiệm thu đợt thầu phụ',
    );

    return {
      cert: cert!,
      subcontract: subcontract!,
      expenseId: createdExpenseId,
      summary,
      marginSummary,
    };
  },
});

export const projectSubcontractDeleteCert = defineCommand({
  name: 'projects.subcontract.delete_cert',
  input: zProjectSubcontractCertDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', [
      'org_id',
      'project_id',
      'subcontract_id',
      'id',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSubcontractCertDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const subcontractRow = await fetchSubcontractRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      input.subcontractId,
    );
    if (!subcontractRow) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }

    const existingCert = await fetchCertRowForUpdate(
      ctx.trx,
      ctx.orgId,
      project.id,
      subcontractRow.id,
      input.certId,
    );
    if (!existingCert) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_NOT_FOUND',
        404,
        'Không tìm thấy biên bản nghiệm thu này',
      );
    }
    if (existingCert.status === 'approved' || existingCert.expense_id !== null) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_CERT_ALREADY_APPROVED',
        409,
        'Không thể xóa biên bản nghiệm thu đã được phê duyệt',
      );
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_subcontract_cert')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('subcontract_id', '=', subcontractRow.id)
      .where('id', '=', existingCert.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_projects.project_subcontract')
      .set({ updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', subcontractRow.id)
      .execute();

    const [subcontract, summary] = await Promise.all([
      fetchHydratedSubcontractById(ctx.trx, ctx.orgId, project.id, subcontractRow.id),
      loadProjectSubcontractSummary(ctx.trx, ctx.orgId, project),
    ]);

    ctx.audit({
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: existingCert.id,
      certNo: existingCert.cert_no,
    });
    await ctx.emit('projects.subcontract.cert_deleted', {
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: existingCert.id,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.subcontract.cert_deleted',
      'Xóa biên bản nghiệm thu đợt thầu phụ',
    );

    return {
      projectId: project.id,
      subcontractId: subcontractRow.id,
      certId: existingCert.id,
      deleted: true,
      subcontract: subcontract!,
      summary,
    };
  },
});

export const projectSubcontractCommands = [
  projectSubcontractCreate,
  projectSubcontractUpdate,
  projectSubcontractDelete,
  projectSubcontractCreateCert,
  projectSubcontractUpdateCert,
  projectSubcontractDecideCert,
  projectSubcontractDeleteCert,
] as const;

export const projectSubcontractQueries = [
  projectSubcontractList,
  projectSubcontractGet,
  projectSubcontractSummary,
] as const;
