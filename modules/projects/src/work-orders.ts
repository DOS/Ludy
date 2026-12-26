// SPDX-License-Identifier: AGPL-3.0-only
// Projects External Subcontractor / Freelancer Work Orders Engine (#11031, Wave 36A Slice 1).
// One write path via Runtime.execute(): manages subcontractor work orders, copy-once 256-bit
// magic links, revision loops, atomic acceptance into project_expense(contractor) + live margin
// roll-up, and human-approved Finance AP accrual proposals via kernel.proposal.request.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { Decimal } from '@ludy/l10n-vn';
import {
  JOURNAL_VOUCHER_COMMAND,
  PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS,
  PROJECT_WORK_ORDER_MAX_ROUNDS,
  PROJECT_WORK_ORDER_PAGE_PREFIX,
  PROJECT_WORK_ORDER_PIT_THRESHOLD_VND,
  auditValue,
  normalizeTaxCode,
  tableWrite,
  vietnamToday,
  zProjectWorkOrderAcceptInput,
  zProjectWorkOrderAttachmentDownloadMetaInput,
  zProjectWorkOrderCancelInput,
  zProjectWorkOrderCreateInput,
  zProjectWorkOrderGetInput,
  zProjectWorkOrderListInput,
  zProjectWorkOrderRequestRevisionInput,
  zProjectWorkOrderRevokeLinkInput,
  zProjectWorkOrderRotateLinkInput,
  zProjectWorkOrderUpdateInput,
  type ProjectBudgetCurrency,
  type ProjectWorkOrderAcceptResult,
  type ProjectWorkOrderAttachmentDownloadMetaResult,
  type ProjectWorkOrderAttachmentItem,
  type ProjectWorkOrderAttachmentMimeType,
  type ProjectWorkOrderBankInfo,
  type ProjectWorkOrderCreateResult,
  type ProjectWorkOrderCurrency,
  type ProjectWorkOrderDeliverableLink,
  type ProjectWorkOrderDetail,
  type ProjectWorkOrderFinanceProposalLive,
  type ProjectWorkOrderFinanceProposalStatus,
  type ProjectWorkOrderGetResult,
  type ProjectWorkOrderItem,
  type ProjectWorkOrderListResult,
  type ProjectWorkOrderMutateResult,
  type ProjectWorkOrderPayableStatus,
  type ProjectWorkOrderRotateLinkResult,
  type ProjectWorkOrderStatus,
  type ProjectWorkOrderSubmissionDecision,
  type ProjectWorkOrderSubmissionItem,
  type ProjectWorkOrderVatRate,
  type ProjectWorkOrderVendorKind,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { loadExpenseProject, toDateString, toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertActiveBudgetLineBelongsToProject,
  assertCanManage,
  assertClientPartyExists,
  assertNotArchived,
  formatCostDecimalOutput,
  normalizeExpenseAmountInput,
  syncProjectCostAlertState,
  userOf,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_WORK_ORDER = TABLES.ludy_projects.project_work_order;
const PROJECT_WORK_ORDER_SUBMISSION = TABLES.ludy_projects.project_work_order_submission;

const VAT_RATE_MULTIPLIERS: Readonly<Record<ProjectWorkOrderVatRate, string>> = {
  KCT: '0',
  '0%': '0',
  '5%': '0.05',
  '8%': '0.08',
  '10%': '0.10',
};

const RECOVERABLE_FINANCE_CODES: ReadonlySet<string> = new Set([
  'UNKNOWN_ACCOUNT',
  'ACCOUNT_INACTIVE',
  'MODULE_OFF',
  'APP_NOT_ENTITLED',
]);

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function mintMagicToken(): { token: string; tokenHash: string; magicUrl: string } {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    tokenHash: sha256Hex(token),
    magicUrl: `${PROJECT_WORK_ORDER_PAGE_PREFIX}${token}`,
  };
}

function normalizeOptionalText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

async function isFinanceActive(
  ctx: Pick<QueryContext, 'installed' | 'appEnabled'>,
): Promise<boolean> {
  if (!ctx.installed('finance')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return false;
  return true;
}

function assertWorkOrderCurrencyMatchesProject(
  requestedCurrency: ProjectWorkOrderCurrency,
  projectCurrency: ProjectBudgetCurrency,
): ProjectWorkOrderCurrency {
  if (requestedCurrency !== projectCurrency) {
    throw new DomainError(
      'PROJECT_WORK_ORDER_CURRENCY_MISMATCH',
      422,
      'Đơn vị tiền tệ của lệnh giao việc phải khớp với tiền tệ dự toán của dự án',
    );
  }
  return requestedCurrency;
}

function computePitReminderRequired(
  vendorKind: ProjectWorkOrderVendorKind,
  currency: ProjectWorkOrderCurrency,
  amountStr: string,
): boolean {
  if (vendorKind !== 'person' || currency !== 'VND') return false;
  return new Decimal(amountStr).gte(PROJECT_WORK_ORDER_PIT_THRESHOLD_VND);
}

interface RawWorkOrderRow {
  id: string;
  project_id: string;
  task_id: string | null;
  milestone_id: string | null;
  budget_line_id: string | null;
  vendor_party_id: string | null;
  vendor_name: string;
  vendor_kind: string;
  vendor_contact: string | null;
  vendor_tax_code: string | null;
  title: string;
  scope_md: string | null;
  agreed_amount: string;
  currency: string;
  vat_rate: string;
  due_on: Date | string | null;
  status: string;
  accepted_amount: string | null;
  accepted_vat_amount: string | null;
  accepted_at: Date | string | null;
  accepted_by: string | null;
  expense_id: string | null;
  finance_proposal_id: string | null;
  payable_status: string;
  token_hash: string | null;
  link_expires_at: Date | string | null;
  link_revoked_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawSubmissionRow {
  id: string;
  work_order_id: string;
  round_no: number;
  claimed_amount: string;
  delivery_note: string | null;
  deliverable_links: unknown;
  bank_info: unknown;
  invoice_ref: string | null;
  submitter_name: string | null;
  tainted: boolean;
  decision: string;
  decision_note: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
}

interface RawAttachmentRow {
  id: string;
  work_order_id: string;
  submission_id: string | null;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  storage_key: string;
  tainted: boolean;
  created_at: Date | string;
}

function hydrateWorkOrder(
  row: RawWorkOrderRow,
  latestSub: { roundNo: number; claimedAmount: string } | undefined,
  now: Date,
): ProjectWorkOrderItem {
  const vendorKind = row.vendor_kind as ProjectWorkOrderVendorKind;
  const currency = row.currency as ProjectWorkOrderCurrency;
  const status = row.status as ProjectWorkOrderStatus;
  const agreedAmount = formatCostDecimalOutput(row.agreed_amount) ?? row.agreed_amount;
  const acceptedAmount =
    row.accepted_amount !== null ? (formatCostDecimalOutput(row.accepted_amount) ?? row.accepted_amount) : null;
  const acceptedVatAmount =
    row.accepted_vat_amount !== null
      ? (formatCostDecimalOutput(row.accepted_vat_amount) ?? row.accepted_vat_amount)
      : null;
  const latestClaimedAmount = latestSub
    ? (formatCostDecimalOutput(latestSub.claimedAmount) ?? latestSub.claimedAmount)
    : null;
  const expiresAtDate =
    row.link_expires_at === null
      ? null
      : row.link_expires_at instanceof Date
        ? row.link_expires_at
        : new Date(row.link_expires_at);
  const hasActiveLink =
    row.token_hash !== null &&
    row.link_revoked_at === null &&
    (expiresAtDate === null || expiresAtDate.getTime() > now.getTime()) &&
    (status === 'sent' || status === 'submitted' || status === 'revision_requested');
  const pitEffectiveAmount = acceptedAmount ?? latestClaimedAmount ?? agreedAmount;

  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    milestoneId: row.milestone_id,
    budgetLineId: row.budget_line_id,
    vendorPartyId: row.vendor_party_id,
    vendorName: row.vendor_name,
    vendorKind,
    vendorContact: row.vendor_contact,
    vendorTaxCode: row.vendor_tax_code,
    title: row.title,
    scopeMd: row.scope_md,
    agreedAmount,
    currency,
    vatRate: row.vat_rate as ProjectWorkOrderVatRate,
    dueOn: row.due_on !== null ? toDateString(row.due_on) : null,
    status,
    acceptedAmount,
    acceptedVatAmount,
    acceptedAt: row.accepted_at !== null ? toIso(row.accepted_at) : null,
    acceptedBy: row.accepted_by,
    expenseId: row.expense_id,
    financeProposalId: row.finance_proposal_id,
    payableStatus: row.payable_status as ProjectWorkOrderPayableStatus,
    hasActiveLink,
    linkExpiresAt: row.link_expires_at !== null ? toIso(row.link_expires_at) : null,
    linkRevokedAt: row.link_revoked_at !== null ? toIso(row.link_revoked_at) : null,
    latestRoundNo: latestSub?.roundNo ?? 0,
    latestClaimedAmount,
    pitReminderRequired: computePitReminderRequired(vendorKind, currency, pitEffectiveAmount),
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function hydrateAttachment(row: RawAttachmentRow): ProjectWorkOrderAttachmentItem {
  return {
    id: row.id,
    workOrderId: row.work_order_id,
    submissionId: row.submission_id,
    filename: row.filename,
    contentType: row.content_type as ProjectWorkOrderAttachmentMimeType,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    tainted: true,
    createdAt: toIso(row.created_at),
  };
}

function parseDeliverableLinks(raw: unknown): ProjectWorkOrderDeliverableLink[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectWorkOrderDeliverableLink[] = [];
  for (const entry of raw) {
    if (entry && typeof entry === 'object' && typeof (entry as { url?: unknown }).url === 'string') {
      const rec = entry as { url: string; label?: unknown };
      out.push({
        url: rec.url,
        ...(typeof rec.label === 'string' && rec.label.trim().length > 0
          ? { label: rec.label.trim() }
          : {}),
      });
    }
  }
  return out;
}

function parseBankInfo(raw: unknown): ProjectWorkOrderBankInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.bankName === 'string' &&
    typeof rec.accountNumber === 'string' &&
    typeof rec.accountHolder === 'string'
  ) {
    return {
      bankName: rec.bankName,
      accountNumber: rec.accountNumber,
      accountHolder: rec.accountHolder,
      ...(typeof rec.branch === 'string' && rec.branch.trim().length > 0
        ? { branch: rec.branch.trim() }
        : {}),
    };
  }
  return null;
}

async function fetchWorkOrderRow(
  trx: Trx,
  orgId: string,
  projectId: string,
  workOrderId: string,
  lock: boolean,
): Promise<RawWorkOrderRow | null> {
  let q = trx
    .selectFrom('ludy_projects.project_work_order')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', workOrderId);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  return (row as RawWorkOrderRow | undefined) ?? null;
}

async function fetchLatestSubmissionsMap(
  trx: Trx,
  orgId: string,
  projectId: string,
  workOrderIds: readonly string[],
): Promise<Map<string, { roundNo: number; claimedAmount: string }>> {
  const result = new Map<string, { roundNo: number; claimedAmount: string }>();
  if (workOrderIds.length === 0) return result;
  const { rows } = await sql<{
    work_order_id: string;
    round_no: number;
    claimed_amount: string;
  }>`
    SELECT DISTINCT ON (s.work_order_id)
      s.work_order_id,
      s.round_no,
      s.claimed_amount::text AS claimed_amount
    FROM ludy_projects.project_work_order_submission s
    WHERE s.org_id = ${orgId}::uuid
      AND s.project_id = ${projectId}::uuid
      AND s.work_order_id = ANY(${workOrderIds}::uuid[])
    ORDER BY s.work_order_id, s.round_no DESC
  `.execute(trx);
  for (const r of rows) {
    result.set(r.work_order_id, { roundNo: Number(r.round_no), claimedAmount: r.claimed_amount });
  }
  return result;
}

async function loadLiveFinanceProposal(
  trx: Trx,
  orgId: string,
  rootProposalId: string,
): Promise<ProjectWorkOrderFinanceProposalLive | null> {
  const { rows } = await sql<{
    root_id: string;
    latest_id: string;
    status: string;
    decided_at: Date | string | null;
  }>`
    WITH RECURSIVE chain(root_id, id, status, decided_at, depth, created_at, path) AS (
      SELECT p.id, p.id, p.status, p.decided_at, 0, p.created_at, ARRAY[p.id]
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${orgId}::uuid
        AND p.id = ${rootProposalId}::uuid
      UNION ALL
      SELECT c.root_id, next_p.id, next_p.status, next_p.decided_at, c.depth + 1, next_p.created_at, c.path || next_p.id
      FROM chain c
      JOIN ludy_kernel.proposal next_p
        ON next_p.org_id = ${orgId}::uuid
       AND next_p.resubmitted_from = c.id
      WHERE c.depth < 20
        AND NOT (next_p.id = ANY(c.path))
    )
    SELECT root_id, id AS latest_id, status, decided_at
    FROM chain
    ORDER BY depth DESC, created_at DESC
    LIMIT 1
  `.execute(trx);
  const row = rows[0];
  if (!row) return null;
  return {
    proposalId: row.root_id,
    latestProposalId: row.latest_id,
    status: row.status as ProjectWorkOrderFinanceProposalStatus,
    decidedAt: row.decided_at !== null ? toIso(row.decided_at) : null,
  };
}

async function assertProjectTaskExists(
  trx: Trx,
  orgId: string,
  projectId: string,
  taskId: string,
): Promise<void> {
  // Join ludy_kernel.task so caller le_scope RLS enforces visibility on legal-entity-scoped tasks.
  const found = await trx
    .selectFrom('ludy_projects.project_task as pt')
    .innerJoin('ludy_kernel.task as t', (join) =>
      join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
    )
    .select('pt.task_id')
    .where('pt.org_id', '=', orgId)
    .where('pt.project_id', '=', projectId)
    .where('pt.task_id', '=', taskId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError(
      'PROJECT_TASK_NOT_FOUND',
      404,
      'Không tìm thấy công việc được chọn trong dự án này',
    );
  }
}

async function fetchVisibleTaskIds(
  trx: Trx,
  orgId: string,
  taskIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(taskIds)];
  if (unique.length === 0) return new Set();
  const visible = await trx
    .selectFrom('ludy_kernel.task')
    .select('id')
    .where('org_id', '=', orgId)
    .where('id', 'in', unique)
    .execute();
  return new Set(visible.map((r) => r.id));
}

async function assertProjectMilestoneExists(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneId: string,
): Promise<void> {
  const found = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', milestoneId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError(
      'PROJECT_MILESTONE_NOT_FOUND',
      404,
      'Không tìm thấy cột mốc được chọn trong dự án này',
    );
  }
}

export const projectWorkOrderList = defineQuery({
  name: 'projects.work_order.list',
  input: zProjectWorkOrderListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectWorkOrderListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const financeEnabled = await isFinanceActive(ctx);
    const now = new Date();

    const { rows: summaryRows } = await sql<{
      status: string;
      currency: string;
      cnt: string;
      agreed_sum: string;
      accepted_sum: string;
    }>`
      SELECT
        wo.status,
        wo.currency,
        COUNT(*)::text AS cnt,
        COALESCE(SUM(wo.agreed_amount), 0)::text AS agreed_sum,
        COALESCE(SUM(CASE WHEN wo.status = 'accepted' THEN COALESCE(wo.accepted_amount, wo.agreed_amount) ELSE 0 END), 0)::text AS accepted_sum
      FROM ludy_projects.project_work_order wo
      WHERE wo.org_id = ${ctx.orgId}::uuid
        AND wo.project_id = ${project.id}::uuid
      GROUP BY wo.status, wo.currency
    `.execute(ctx.trx);

    let totalCount = 0;
    let openCount = 0;
    let submittedCount = 0;
    let acceptedCount = 0;
    const agreedByCur = new Map<string, InstanceType<typeof Decimal>>();
    const acceptedByCur = new Map<string, InstanceType<typeof Decimal>>();

    for (const r of summaryRows) {
      const c = Number(r.cnt);
      totalCount += c;
      if (r.status === 'draft' || r.status === 'sent' || r.status === 'revision_requested') {
        openCount += c;
      } else if (r.status === 'submitted') {
        submittedCount += c;
      } else if (r.status === 'accepted') {
        acceptedCount += c;
      }
      if (r.status !== 'cancelled') {
        agreedByCur.set(
          r.currency,
          (agreedByCur.get(r.currency) ?? new Decimal(0)).plus(r.agreed_sum),
        );
      }
      if (r.status === 'accepted') {
        acceptedByCur.set(
          r.currency,
          (acceptedByCur.get(r.currency) ?? new Decimal(0)).plus(r.accepted_sum),
        );
      }
    }

    let countQ = ctx.trx
      .selectFrom('ludy_projects.project_work_order')
      .select(({ fn }) => fn.countAll<string>().as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);
    if (input.status) countQ = countQ.where('status', '=', input.status);
    if (input.budgetLineId) countQ = countQ.where('budget_line_id', '=', input.budgetLineId);
    const countRow = await countQ.executeTakeFirst();
    const total = Number(countRow?.cnt ?? 0);

    let rowsQ = ctx.trx
      .selectFrom('ludy_projects.project_work_order')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);
    if (input.status) rowsQ = rowsQ.where('status', '=', input.status);
    if (input.budgetLineId) rowsQ = rowsQ.where('budget_line_id', '=', input.budgetLineId);
    const rows = (await rowsQ
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit)
      .offset(input.offset)
      .execute()) as RawWorkOrderRow[];

    const latestMap = await fetchLatestSubmissionsMap(
      ctx.trx,
      ctx.orgId,
      project.id,
      rows.map((r) => r.id),
    );
    const visibleTasks = await fetchVisibleTaskIds(
      ctx.trx,
      ctx.orgId,
      rows.flatMap((r) => (r.task_id ? [r.task_id] : [])),
    );

    const agreedTotalByCurrency: Record<string, string> = {};
    for (const [cur, dec] of agreedByCur) {
      agreedTotalByCurrency[cur] = dec.toFixed(4);
    }
    const acceptedTotalByCurrency: Record<string, string> = {};
    for (const [cur, dec] of acceptedByCur) {
      acceptedTotalByCurrency[cur] = dec.toFixed(4);
    }

    return {
      projectId: project.id,
      items: rows.map((r) =>
        hydrateWorkOrder(
          r.task_id && !visibleTasks.has(r.task_id) ? { ...r, task_id: null } : r,
          latestMap.get(r.id),
          now,
        ),
      ),
      total,
      summary: {
        totalCount,
        openCount,
        submittedCount,
        acceptedCount,
        agreedTotalByCurrency,
        acceptedTotalByCurrency,
      },
      financeEnabled,
    };
  },
});

export const projectWorkOrderGet = defineQuery({
  name: 'projects.work_order.get',
  input: zProjectWorkOrderGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectWorkOrderGetResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const row = await fetchWorkOrderRow(ctx.trx, ctx.orgId, project.id, input.workOrderId, false);
    if (!row) {
      throw new DomainError('PROJECT_WORK_ORDER_NOT_FOUND', 404, 'Không tìm thấy lệnh giao việc này');
    }

    const [subRows, attRows, financeEnabled, linkedExpense, visibleTasks] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_work_order_submission')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('work_order_id', '=', row.id)
        .orderBy('round_no', 'desc')
        .execute() as Promise<RawSubmissionRow[]>,
      ctx.trx
        .selectFrom('ludy_projects.project_work_order_attachment')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('work_order_id', '=', row.id)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute() as Promise<RawAttachmentRow[]>,
      isFinanceActive(ctx),
      row.expense_id
        ? ctx.trx
            .selectFrom('ludy_projects.project_expense')
            .select('finance_voucher_proposal_id')
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', '=', row.expense_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      row.task_id ? fetchVisibleTaskIds(ctx.trx, ctx.orgId, [row.task_id]) : Promise.resolve(new Set<string>()),
    ]);

    const effectiveProposalId =
      linkedExpense?.finance_voucher_proposal_id ?? row.finance_proposal_id;
    const financeProposalLive = effectiveProposalId
      ? await loadLiveFinanceProposal(ctx.trx, ctx.orgId, effectiveProposalId)
      : null;

    const attBySubmission = new Map<string, ProjectWorkOrderAttachmentItem[]>();
    const unattachedAttachments: ProjectWorkOrderAttachmentItem[] = [];
    for (const a of attRows) {
      const hydrated = hydrateAttachment(a);
      if (a.submission_id) {
        const list = attBySubmission.get(a.submission_id) ?? [];
        list.push(hydrated);
        attBySubmission.set(a.submission_id, list);
      } else {
        unattachedAttachments.push(hydrated);
      }
    }

    const submissions: ProjectWorkOrderSubmissionItem[] = subRows.map((s) => ({
      id: s.id,
      workOrderId: s.work_order_id,
      roundNo: s.round_no,
      claimedAmount: formatCostDecimalOutput(s.claimed_amount) ?? s.claimed_amount,
      deliveryNote: s.delivery_note,
      deliverableLinks: parseDeliverableLinks(s.deliverable_links),
      bankInfo: parseBankInfo(s.bank_info),
      invoiceRef: s.invoice_ref,
      submitterName: s.submitter_name,
      tainted: true,
      decision: s.decision as ProjectWorkOrderSubmissionDecision,
      decisionNote: s.decision_note,
      decidedBy: s.decided_by,
      decidedAt: s.decided_at !== null ? toIso(s.decided_at) : null,
      createdAt: toIso(s.created_at),
      attachments: attBySubmission.get(s.id) ?? [],
    }));

    const latestSub = subRows[0]
      ? { roundNo: subRows[0].round_no, claimedAmount: subRows[0].claimed_amount }
      : undefined;
    const visibleRow =
      row.task_id && !visibleTasks.has(row.task_id) ? { ...row, task_id: null } : row;
    const base = hydrateWorkOrder(visibleRow, latestSub, new Date());

    const detail: ProjectWorkOrderDetail = {
      ...base,
      submissions,
      unattachedAttachments,
      financeProposalLive,
      financeEnabled,
    };
    return { workOrder: detail };
  },
});

export const projectWorkOrderAttachmentDownloadMeta = defineQuery({
  name: 'projects.work_order.attachment.download_meta',
  input: zProjectWorkOrderAttachmentDownloadMetaInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectWorkOrderAttachmentDownloadMetaResult> => {
    const userId = userOf(ctx.actor);
    const att = await ctx.trx
      .selectFrom('ludy_projects.project_work_order_attachment')
      .select([
        'id',
        'project_id',
        'work_order_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'storage_key',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .executeTakeFirst();
    if (!att) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND',
        404,
        'Không tìm thấy tệp đính kèm lệnh giao việc',
      );
    }
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, att.project_id, false);
    assertCanManage(ctx, project, userId);

    return {
      attachmentId: att.id,
      projectId: att.project_id,
      workOrderId: att.work_order_id,
      filename: att.filename,
      contentType: att.content_type as ProjectWorkOrderAttachmentMimeType,
      sizeBytes: att.size_bytes,
      sha256: att.sha256,
      storageKey: att.storage_key,
    };
  },
});

export const projectWorkOrderCreate = defineCommand({
  name: 'projects.work_order.create',
  input: zProjectWorkOrderCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  noIdempotency: true,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', [
      'org_id',
      'project_id',
      'task_id',
      'milestone_id',
      'budget_line_id',
      'vendor_party_id',
      'vendor_name',
      'vendor_kind',
      'vendor_contact',
      'vendor_tax_code',
      'title',
      'scope_md',
      'agreed_amount',
      'currency',
      'vat_rate',
      'due_on',
      'status',
      'payable_status',
      'token_hash',
      'link_expires_at',
      'link_revoked_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectWorkOrderCreateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const currency = assertWorkOrderCurrencyMatchesProject(input.currency, project.budget_currency);
    if (input.taskId) await assertProjectTaskExists(ctx.trx, ctx.orgId, project.id, input.taskId);
    if (input.milestoneId) {
      await assertProjectMilestoneExists(ctx.trx, ctx.orgId, project.id, input.milestoneId);
    }
    if (input.budgetLineId) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }
    if (input.vendorPartyId) await assertClientPartyExists(ctx.trx, ctx.orgId, input.vendorPartyId);

    const agreedAmount = normalizeExpenseAmountInput(input.agreedAmount);
    const vendorName = input.vendorName.trim();
    const vendorContact = normalizeOptionalText(input.vendorContact) ?? null;
    const vendorTaxCode = normalizeOptionalText(input.vendorTaxCode) ?? null;
    const title = input.title.trim();
    const scopeMd = normalizeOptionalText(input.scopeMd) ?? null;

    const status: ProjectWorkOrderStatus = input.asDraft ? 'draft' : 'sent';
    let tokenHash: string | null = null;
    let linkExpiresAt: Date | null = null;
    let magicUrl: string | null = null;

    if (!input.asDraft) {
      const minted = mintMagicToken();
      tokenHash = minted.tokenHash;
      magicUrl = minted.magicUrl;
      const ttlDays = input.linkTtlDays ?? PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS;
      linkExpiresAt = new Date(ctx.now.getTime() + ttlDays * 86_400_000);
    }

    const inserted = (await ctx.trx
      .insertInto('ludy_projects.project_work_order')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: input.taskId ?? null,
        milestone_id: input.milestoneId ?? null,
        budget_line_id: input.budgetLineId ?? null,
        vendor_party_id: input.vendorPartyId ?? null,
        vendor_name: vendorName,
        vendor_kind: input.vendorKind,
        vendor_contact: vendorContact,
        vendor_tax_code: vendorTaxCode,
        title,
        scope_md: scopeMd,
        agreed_amount: agreedAmount,
        currency,
        vat_rate: input.vatRate,
        due_on: input.dueOn ?? null,
        status,
        payable_status: 'none',
        token_hash: tokenHash,
        link_expires_at: linkExpiresAt,
        link_revoked_at: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()) as RawWorkOrderRow;

    const workOrder = hydrateWorkOrder(inserted, undefined, ctx.now);

    ctx.audit({
      projectId: project.id,
      workOrderId: workOrder.id,
      vendorName: auditValue(PROJECT_WORK_ORDER, 'vendor_name', workOrder.vendorName),
      vendorKind: workOrder.vendorKind,
      title: auditValue(PROJECT_WORK_ORDER, 'title', workOrder.title),
      agreedAmount: workOrder.agreedAmount,
      currency: workOrder.currency,
      vatRate: workOrder.vatRate,
      status: workOrder.status,
      linkIssued: magicUrl !== null,
    });
    await ctx.emit('projects.work_order.created', {
      projectId: project.id,
      workOrderId: workOrder.id,
      status: workOrder.status,
      agreedAmount: workOrder.agreedAmount,
      currency: workOrder.currency,
    });
    await ctx.activity('projects.project', project.id, 'projects.work_order.created', 'Tạo lệnh giao việc ngoài');

    return { workOrder, magicUrl };
  },
});

export const projectWorkOrderUpdate = defineCommand({
  name: 'projects.work_order.update',
  input: zProjectWorkOrderUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', [
      'task_id',
      'milestone_id',
      'budget_line_id',
      'vendor_party_id',
      'vendor_name',
      'vendor_kind',
      'vendor_contact',
      'vendor_tax_code',
      'title',
      'scope_md',
      'agreed_amount',
      'currency',
      'vat_rate',
      'due_on',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectWorkOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchWorkOrderRow(ctx.trx, ctx.orgId, project.id, input.workOrderId, true);
    if (!existing) {
      throw new DomainError('PROJECT_WORK_ORDER_NOT_FOUND', 404, 'Không tìm thấy lệnh giao việc này');
    }
    if (
      existing.status === 'submitted' ||
      existing.status === 'accepted' ||
      existing.status === 'cancelled'
    ) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_LOCKED',
        409,
        'Lệnh giao việc đang chờ duyệt, đã nghiệm thu hoặc đã hủy nên không thể chỉnh sửa',
      );
    }
    const vendorFieldTouched =
      input.vendorPartyId !== undefined ||
      input.vendorName !== undefined ||
      input.vendorKind !== undefined ||
      input.vendorContact !== undefined ||
      input.vendorTaxCode !== undefined;
    if (existing.status !== 'draft' && vendorFieldTouched) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_LOCKED',
        409,
        'Không thể đổi nhà cung cấp sau khi lệnh giao việc đã phát hành; hãy hủy lệnh này và tạo lệnh mới',
      );
    }

    const patch: Record<string, unknown> = {};
    if (input.taskId !== undefined) {
      if (input.taskId !== null) {
        await assertProjectTaskExists(ctx.trx, ctx.orgId, project.id, input.taskId);
      }
      patch.task_id = input.taskId;
    }
    if (input.milestoneId !== undefined) {
      if (input.milestoneId !== null) {
        await assertProjectMilestoneExists(ctx.trx, ctx.orgId, project.id, input.milestoneId);
      }
      patch.milestone_id = input.milestoneId;
    }
    if (input.budgetLineId !== undefined) {
      if (input.budgetLineId !== null && input.budgetLineId !== existing.budget_line_id) {
        await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
      }
      patch.budget_line_id = input.budgetLineId;
    }
    if (input.vendorPartyId !== undefined) {
      if (input.vendorPartyId !== null) {
        await assertClientPartyExists(ctx.trx, ctx.orgId, input.vendorPartyId);
      }
      patch.vendor_party_id = input.vendorPartyId;
    }
    if (input.vendorName !== undefined) patch.vendor_name = input.vendorName.trim();
    if (input.vendorKind !== undefined) patch.vendor_kind = input.vendorKind;
    if (input.vendorContact !== undefined) {
      patch.vendor_contact = normalizeOptionalText(input.vendorContact) ?? null;
    }
    if (input.vendorTaxCode !== undefined) {
      patch.vendor_tax_code = normalizeOptionalText(input.vendorTaxCode) ?? null;
    }
    if (input.title !== undefined) patch.title = input.title.trim();
    if (input.scopeMd !== undefined) patch.scope_md = normalizeOptionalText(input.scopeMd) ?? null;
    if (input.agreedAmount !== undefined) {
      patch.agreed_amount = normalizeExpenseAmountInput(input.agreedAmount);
    }
    if (input.currency !== undefined) {
      patch.currency = assertWorkOrderCurrencyMatchesProject(
        input.currency,
        project.budget_currency,
      );
    }
    if (input.vatRate !== undefined) patch.vat_rate = input.vatRate;
    if (input.dueOn !== undefined) patch.due_on = input.dueOn;

    if (Object.keys(patch).length === 0) {
      throw new DomainError('VALIDATION', 422, 'Cần chọn ít nhất một thông tin để cập nhật');
    }

    patch.updated_at = ctx.now;
    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_work_order')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as RawWorkOrderRow;

    const latestMap = await fetchLatestSubmissionsMap(ctx.trx, ctx.orgId, project.id, [updated.id]);
    const workOrder = hydrateWorkOrder(updated, latestMap.get(updated.id), ctx.now);

    ctx.audit({
      projectId: project.id,
      workOrderId: workOrder.id,
      title: auditValue(PROJECT_WORK_ORDER, 'title', workOrder.title),
      agreedAmount: workOrder.agreedAmount,
      currency: workOrder.currency,
      vatRate: workOrder.vatRate,
    });
    await ctx.emit('projects.work_order.updated', {
      projectId: project.id,
      workOrderId: workOrder.id,
    });

    return { workOrder };
  },
});

export const projectWorkOrderRotateLink = defineCommand({
  name: 'projects.work_order.rotate_link',
  input: zProjectWorkOrderRotateLinkInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  noIdempotency: true,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', [
      'status',
      'token_hash',
      'link_expires_at',
      'link_revoked_at',
      'created_by',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectWorkOrderRotateLinkResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchWorkOrderRow(ctx.trx, ctx.orgId, project.id, input.workOrderId, true);
    if (!existing) {
      throw new DomainError('PROJECT_WORK_ORDER_NOT_FOUND', 404, 'Không tìm thấy lệnh giao việc này');
    }
    if (existing.status === 'accepted' || existing.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_WORK_ORDER_LOCKED',
        409,
        'Không thể cấp lại liên kết cho lệnh giao việc đã nghiệm thu hoặc đã hủy',
      );
    }

    const minted = mintMagicToken();
    const ttlDays = input.linkTtlDays ?? PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS;
    const linkExpiresAt = new Date(ctx.now.getTime() + ttlDays * 86_400_000);
    const nextStatus: ProjectWorkOrderStatus =
      existing.status === 'draft' ? 'sent' : (existing.status as ProjectWorkOrderStatus);

    // Always bind the rotated link to the rotating manager (verified active and authorized on this
    // project via assertCanManage) so rotating after the original creator left, was disabled, or
    // lost private-project membership always yields a live magic link without touching control-plane tables.
    const nextCreatedBy = userId;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_work_order')
      .set({
        status: nextStatus,
        token_hash: minted.tokenHash,
        link_expires_at: linkExpiresAt,
        link_revoked_at: null,
        created_by: nextCreatedBy,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as RawWorkOrderRow;

    const latestMap = await fetchLatestSubmissionsMap(ctx.trx, ctx.orgId, project.id, [updated.id]);
    const workOrder = hydrateWorkOrder(updated, latestMap.get(updated.id), ctx.now);

    ctx.audit({
      projectId: project.id,
      workOrderId: workOrder.id,
      status: workOrder.status,
      linkExpiresAt: linkExpiresAt.toISOString(),
    });
    await ctx.emit('projects.work_order.link_rotated', {
      projectId: project.id,
      workOrderId: workOrder.id,
    });

    return { workOrder, magicUrl: minted.magicUrl };
  },
});

export const projectWorkOrderRevokeLink = defineCommand({
  name: 'projects.work_order.revoke_link',
  input: zProjectWorkOrderRevokeLinkInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', [
      'link_revoked_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectWorkOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchWorkOrderRow(ctx.trx, ctx.orgId, project.id, input.workOrderId, true);
    if (!existing) {
      throw new DomainError('PROJECT_WORK_ORDER_NOT_FOUND', 404, 'Không tìm thấy lệnh giao việc này');
    }
    if (existing.status === 'accepted' || existing.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_WORK_ORDER_LOCKED',
        409,
        'Lệnh giao việc đã nghiệm thu hoặc đã hủy nên không cần thu hồi thêm liên kết',
      );
    }

    if (existing.link_revoked_at !== null) {
      const latestMap = await fetchLatestSubmissionsMap(ctx.trx, ctx.orgId, project.id, [existing.id]);
      return { workOrder: hydrateWorkOrder(existing, latestMap.get(existing.id), ctx.now) };
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_work_order')
      .set({
        link_revoked_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as RawWorkOrderRow;

    const latestMap = await fetchLatestSubmissionsMap(ctx.trx, ctx.orgId, project.id, [updated.id]);
    const workOrder = hydrateWorkOrder(updated, latestMap.get(updated.id), ctx.now);

    ctx.audit({
      projectId: project.id,
      workOrderId: workOrder.id,
      revokedAt: workOrder.linkRevokedAt,
    });
    await ctx.emit('projects.work_order.link_revoked', {
      projectId: project.id,
      workOrderId: workOrder.id,
    });

    return { workOrder };
  },
});

export const projectWorkOrderCancel = defineCommand({
  name: 'projects.work_order.cancel',
  input: zProjectWorkOrderCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', [
      'status',
      'link_revoked_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectWorkOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchWorkOrderRow(ctx.trx, ctx.orgId, project.id, input.workOrderId, true);
    if (!existing) {
      throw new DomainError('PROJECT_WORK_ORDER_NOT_FOUND', 404, 'Không tìm thấy lệnh giao việc này');
    }
    if (existing.status === 'accepted') {
      throw new DomainError(
        'PROJECT_WORK_ORDER_ALREADY_ACCEPTED',
        409,
        'Lệnh giao việc đã nghiệm thu nên không thể hủy',
      );
    }

    const revokedAt = existing.link_revoked_at ?? ctx.now;
    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_work_order')
      .set({
        status: 'cancelled',
        link_revoked_at: revokedAt instanceof Date ? revokedAt : new Date(revokedAt),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as RawWorkOrderRow;

    const latestMap = await fetchLatestSubmissionsMap(ctx.trx, ctx.orgId, project.id, [updated.id]);
    const workOrder = hydrateWorkOrder(updated, latestMap.get(updated.id), ctx.now);

    ctx.audit({
      projectId: project.id,
      workOrderId: workOrder.id,
      from: existing.status,
    });
    await ctx.emit('projects.work_order.cancelled', {
      projectId: project.id,
      workOrderId: workOrder.id,
    });
    await ctx.activity('projects.project', project.id, 'projects.work_order.cancelled', 'Hủy lệnh giao việc ngoài');

    return { workOrder };
  },
});

export const projectWorkOrderRequestRevision = defineCommand({
  name: 'projects.work_order.request_revision',
  input: zProjectWorkOrderRequestRevisionInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', ['status', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_work_order_submission', [
      'decision',
      'decision_note',
      'decided_by',
      'decided_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectWorkOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchWorkOrderRow(ctx.trx, ctx.orgId, project.id, input.workOrderId, true);
    if (!existing) {
      throw new DomainError('PROJECT_WORK_ORDER_NOT_FOUND', 404, 'Không tìm thấy lệnh giao việc này');
    }
    if (existing.status !== 'submitted') {
      throw new DomainError(
        'PROJECT_WORK_ORDER_NOT_SUBMITTED',
        409,
        'Chỉ có thể yêu cầu chỉnh sửa khi đối tác đã nộp bàn giao',
      );
    }

    const latestPending = await ctx.trx
      .selectFrom('ludy_projects.project_work_order_submission')
      .select(['id', 'round_no'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('work_order_id', '=', existing.id)
      .where('decision', '=', 'pending')
      .orderBy('round_no', 'desc')
      .limit(1)
      .forUpdate()
      .executeTakeFirst();

    if (latestPending && latestPending.round_no >= PROJECT_WORK_ORDER_MAX_ROUNDS) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_LOCKED',
        409,
        `Lệnh giao việc đã đạt giới hạn tối đa ${PROJECT_WORK_ORDER_MAX_ROUNDS} vòng bàn giao nên không thể yêu cầu chỉnh sửa thêm`,
      );
    }

    const note = input.decisionNote.trim();
    if (latestPending) {
      await ctx.trx
        .updateTable('ludy_projects.project_work_order_submission')
        .set({
          decision: 'revision_requested',
          decision_note: note,
          decided_by: userId,
          decided_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', latestPending.id)
        .execute();
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_work_order')
      .set({
        status: 'revision_requested',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as RawWorkOrderRow;

    const latestMap = await fetchLatestSubmissionsMap(ctx.trx, ctx.orgId, project.id, [updated.id]);
    const workOrder = hydrateWorkOrder(updated, latestMap.get(updated.id), ctx.now);

    ctx.audit({
      projectId: project.id,
      workOrderId: workOrder.id,
      roundNo: latestPending?.round_no ?? null,
      decisionNote: auditValue(PROJECT_WORK_ORDER_SUBMISSION, 'decision_note', note),
    });
    await ctx.emit('projects.work_order.revision_requested', {
      projectId: project.id,
      workOrderId: workOrder.id,
      roundNo: latestPending?.round_no ?? null,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.work_order.revision_requested',
      'Yêu cầu đối tác chỉnh sửa bàn giao',
    );

    return { workOrder };
  },
});

export const projectWorkOrderAccept = defineCommand({
  name: 'projects.work_order.accept',
  input: zProjectWorkOrderAcceptInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Omit `writes` because this command may invoke nested kernel.party.create and
  // kernel.proposal.request (which carry no writes declaration; same pattern as expense-finance-handoff.ts).
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectWorkOrderAcceptResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchWorkOrderRow(ctx.trx, ctx.orgId, project.id, input.workOrderId, true);
    if (!existing) {
      throw new DomainError('PROJECT_WORK_ORDER_NOT_FOUND', 404, 'Không tìm thấy lệnh giao việc này');
    }
    if (existing.status === 'accepted' || existing.expense_id !== null) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_ALREADY_ACCEPTED',
        409,
        'Lệnh giao việc này đã được nghiệm thu trước đó',
      );
    }
    if (existing.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_WORK_ORDER_CANCELLED',
        409,
        'Lệnh giao việc đã hủy nên không thể nghiệm thu',
      );
    }
    if (existing.status === 'draft') {
      throw new DomainError(
        'PROJECT_WORK_ORDER_NOT_ACCEPTABLE',
        409,
        'Lệnh giao việc ở trạng thái nháp cần được phát hành trước khi nghiệm thu',
      );
    }

    const currency = assertWorkOrderCurrencyMatchesProject(
      existing.currency as ProjectWorkOrderCurrency,
      project.budget_currency,
    );

    const latestSub = await ctx.trx
      .selectFrom('ludy_projects.project_work_order_submission')
      .select(['id', 'round_no', 'claimed_amount', 'invoice_ref', 'decision'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('work_order_id', '=', existing.id)
      .orderBy('round_no', 'desc')
      .limit(1)
      .forUpdate()
      .executeTakeFirst();

    const pendingSub = latestSub && latestSub.decision === 'pending' ? latestSub : undefined;

    // Never silently accept an unconfirmed tainted claimed_amount that differs from agreed_amount.
    let rawAccepted: string;
    if (input.acceptedAmount !== undefined) {
      rawAccepted = input.acceptedAmount;
    } else if (
      pendingSub &&
      !new Decimal(pendingSub.claimed_amount).eq(new Decimal(existing.agreed_amount))
    ) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Số tiền đối tác đề nghị khác với giá thỏa thuận; vui lòng xác nhận rõ số tiền nghiệm thu',
      );
    } else {
      rawAccepted = existing.agreed_amount;
    }

    const netScale = currency === 'VND' ? 0 : 4;
    const netDecimal = new Decimal(rawAccepted).toDecimalPlaces(netScale, Decimal.ROUND_HALF_UP);
    if (!netDecimal.isFinite() || netDecimal.lte(0)) {
      throw new DomainError('VALIDATION', 422, 'Số tiền nghiệm thu phải lớn hơn 0');
    }

    const vatRate = (input.vatRate ?? existing.vat_rate) as ProjectWorkOrderVatRate;
    const vatRateDecimal = new Decimal(VAT_RATE_MULTIPLIERS[vatRate]);
    const vatScale = currency === 'VND' ? 0 : 2;
    const vatDecimal = netDecimal
      .times(vatRateDecimal)
      .toDecimalPlaces(vatScale, Decimal.ROUND_HALF_UP);
    const grossDecimal = netDecimal.plus(vatDecimal);

    const expenseAmountDecimal =
      input.deductibleVat && vatDecimal.gt(0) ? netDecimal : grossDecimal;
    const incurredOn = input.incurredOn ?? vietnamToday(ctx.now);
    const decisionNote = normalizeOptionalText(input.decisionNote) ?? null;
    const expenseNote = sliceUtf16Safe(
      decisionNote
        ? `Nghiệm thu lệnh giao việc (${existing.vendor_name}): ${decisionNote}`
        : `Nghiệm thu lệnh giao việc (${existing.vendor_name})`,
      1000,
    );

    // 1. Resolve or optionally create vendor party for Finance AP accrual (TK 331 requires partyId).
    let resolvedVendorPartyId: string | null =
      input.vendorPartyId !== undefined ? input.vendorPartyId : existing.vendor_party_id;
    if (resolvedVendorPartyId !== null) {
      await assertClientPartyExists(ctx.trx, ctx.orgId, resolvedVendorPartyId);
    }

    const financeActive = await isFinanceActive(ctx);

    if (
      resolvedVendorPartyId === null &&
      input.createVendorPartyIfMissing &&
      input.createFinancePayableProposal &&
      financeActive &&
      currency === 'VND'
    ) {
      const normalizedTaxCode = existing.vendor_tax_code
        ? normalizeTaxCode(existing.vendor_tax_code.trim())
        : null;
      if (normalizedTaxCode) {
        const byTax = await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('tax_code', '=', normalizedTaxCode)
          .executeTakeFirst();
        if (byTax) {
          resolvedVendorPartyId = byTax.id;
        }
      }
      if (resolvedVendorPartyId === null) {
        const partyKind = existing.vendor_kind === 'company' ? 'organization' : 'person';
        const createdParty = await ctx.run<{ partyId: string }>('kernel.party.create', {
          kind: partyKind,
          name: existing.vendor_name,
          ...(normalizedTaxCode ? { taxCode: normalizedTaxCode } : {}),
        });
        resolvedVendorPartyId = createdParty.partyId;
      }
    }

    // 2. Atomically insert ONE project_expense (category = 'contractor') for live margin roll-up,
    // auto-inheriting budget_line_id from the work order unless explicitly overridden.
    const expenseBudgetLineId =
      input.budgetLineId !== undefined ? input.budgetLineId : existing.budget_line_id;
    if (
      input.budgetLineId !== undefined &&
      input.budgetLineId !== null &&
      input.budgetLineId !== existing.budget_line_id
    ) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }

    const insertedExpense = await ctx.trx
      .insertInto('ludy_projects.project_expense')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        budget_line_id: expenseBudgetLineId,
        category: 'contractor',
        title: sliceUtf16Safe(existing.title, 200),
        vendor_name: existing.vendor_name,
        incurred_on: incurredOn,
        amount: expenseAmountDecimal.toFixed(4),
        currency,
        billable: input.billable,
        billed_at: null,
        invoice_ref: pendingSub?.invoice_ref ?? null,
        note: expenseNote,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    // 3. Human-approved Finance AP accrual proposal (Dr 154 [+ Dr 1331] / Cr 331) with graceful fallback.
    let financeProposalId: string | null = null;
    let payableStatus: ProjectWorkOrderPayableStatus = 'manual_recorded';
    let financeFallbackReason: ProjectWorkOrderAcceptResult['financeFallbackReason'] = null;

    if (!input.createFinancePayableProposal) {
      financeFallbackReason = 'opted_out';
    } else if (!financeActive) {
      financeFallbackReason = 'finance_inactive';
    } else if (currency !== 'VND') {
      financeFallbackReason = 'non_vnd_currency';
    } else {
      const expenseAccount = input.expenseAccount ?? '154';
      const vatAccount = input.vatAccount ?? '1331';
      const payableAccount = input.payableAccount ?? '331';
      const netVnd = netDecimal.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      const vatVnd = vatDecimal.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      const grossVnd = netVnd.plus(vatVnd);
      const splitDeductibleVat = input.deductibleVat && vatVnd.gt(0);

      if (
        expenseAccount === payableAccount ||
        (splitDeductibleVat && (vatAccount === payableAccount || vatAccount === expenseAccount))
      ) {
        throw new DomainError(
          'PROJECT_WORK_ORDER_INVALID_ACCOUNTS',
          422,
          'Tài khoản hạch toán chi phí, thuế GTGT và công nợ phải trả không được trùng nhau',
        );
      }

      const tenantLocale = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('base_currency')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow();

      if (tenantLocale.base_currency !== 'VND') {
        financeFallbackReason = 'books_unsupported';
      } else if (payableAccount.startsWith('331') && !resolvedVendorPartyId) {
        financeFallbackReason = 'missing_vendor_party';
      } else if (grossVnd.lte(0)) {
        financeFallbackReason = 'books_unsupported';
      } else {
        const voucherDesc = sliceUtf16Safe(
          `Nghiệm thu thầu phụ [${project.name}] - ${existing.title} (${existing.vendor_name})`,
          300,
        );
        const lines = splitDeductibleVat
          ? [
              { account: expenseAccount, debit: netVnd.toFixed(0), credit: '0', memo: voucherDesc },
              {
                account: vatAccount,
                debit: vatVnd.toFixed(0),
                credit: '0',
                memo: 'Thuế GTGT đầu vào được khấu trừ',
              },
              {
                account: payableAccount,
                ...(resolvedVendorPartyId ? { partyId: resolvedVendorPartyId } : {}),
                debit: '0',
                credit: grossVnd.toFixed(0),
                memo: voucherDesc,
              },
            ]
          : [
              {
                account: expenseAccount,
                debit: grossVnd.toFixed(0),
                credit: '0',
                memo: voucherDesc,
              },
              {
                account: payableAccount,
                ...(resolvedVendorPartyId ? { partyId: resolvedVendorPartyId } : {}),
                debit: '0',
                credit: grossVnd.toFixed(0),
                memo: voucherDesc,
              },
            ];

        const proposalInput: Record<string, unknown> = {
          date: incurredOn,
          description: voucherDesc,
          lines,
          ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
        };

        const proposalTry = await ctx.tryRun<{ proposalId: string }>(
          'kernel.proposal.request',
          {
            command: JOURNAL_VOUCHER_COMMAND,
            input: proposalInput,
          },
          {
            recover: (refusal) => RECOVERABLE_FINANCE_CODES.has(refusal.code),
          },
        );

        if (proposalTry.status === 'ok') {
          financeProposalId = proposalTry.value.proposalId;
          payableStatus = 'proposal_pending';
          await ctx.trx
            .updateTable('ludy_projects.project_expense')
            .set({
              voucher_handoff_status: 'proposed',
              finance_voucher_proposal_id: financeProposalId,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', '=', insertedExpense.id)
            .execute();
        } else {
          financeFallbackReason = 'books_unsupported';
        }
      }
    }

    // 4. Mark latest pending submission accepted if present.
    if (latestSub && latestSub.decision === 'pending') {
      await ctx.trx
        .updateTable('ludy_projects.project_work_order_submission')
        .set({
          decision: 'accepted',
          decision_note: decisionNote,
          decided_by: userId,
          decided_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', latestSub.id)
        .execute();
    }

    // 5. Mark work order accepted, link expense & proposal, and revoke magic link.
    const revokedAt = existing.link_revoked_at ?? ctx.now;
    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_work_order')
      .set({
        status: 'accepted',
        vat_rate: vatRate,
        vendor_party_id: resolvedVendorPartyId,
        accepted_amount: netDecimal.toFixed(4),
        accepted_vat_amount: vatDecimal.toFixed(4),
        accepted_at: ctx.now,
        accepted_by: userId,
        expense_id: insertedExpense.id,
        finance_proposal_id: financeProposalId,
        payable_status: payableStatus,
        link_revoked_at: revokedAt instanceof Date ? revokedAt : new Date(revokedAt),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as RawWorkOrderRow;

    // 6. Recompute project live margin & cost alert tiers in the same transaction.
    await syncProjectCostAlertState(ctx, project);

    const latestSubSummary = latestSub
      ? { roundNo: latestSub.round_no, claimedAmount: latestSub.claimed_amount }
      : undefined;
    const workOrder = hydrateWorkOrder(updated, latestSubSummary, ctx.now);
    const pitReminderRequired = computePitReminderRequired(
      workOrder.vendorKind,
      workOrder.currency,
      netDecimal.toFixed(4),
    );

    ctx.audit({
      projectId: project.id,
      workOrderId: workOrder.id,
      expenseId: insertedExpense.id,
      acceptedNetAmount: netDecimal.toFixed(4),
      vatAmount: vatDecimal.toFixed(4),
      grossTotal: grossDecimal.toFixed(4),
      currency,
      vatRate,
      deductibleVat: input.deductibleVat,
      financeProposalId,
      payableStatus,
      financeFallbackReason,
      pitReminderRequired,
    });
    await ctx.emit('projects.work_order.accepted', {
      projectId: project.id,
      workOrderId: workOrder.id,
      expenseId: insertedExpense.id,
      financeProposalId,
      payableStatus,
      netAmount: netDecimal.toFixed(4),
      vatAmount: vatDecimal.toFixed(4),
      grossTotal: grossDecimal.toFixed(4),
      currency,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.work_order.accepted',
      'Nghiệm thu lệnh giao việc ngoài và ghi nhận chi phí',
    );

    return {
      workOrder,
      expenseId: insertedExpense.id,
      netAmount: netDecimal.toFixed(4),
      vatAmount: vatDecimal.toFixed(4),
      grossTotal: grossDecimal.toFixed(4),
      financeProposalId,
      payableStatus,
      financeFallbackReason,
      pitReminderRequired,
    };
  },
});

export const projectWorkOrderCommands = [
  projectWorkOrderCreate,
  projectWorkOrderUpdate,
  projectWorkOrderRotateLink,
  projectWorkOrderRevokeLink,
  projectWorkOrderCancel,
  projectWorkOrderRequestRevision,
  projectWorkOrderAccept,
] as const;

export const projectWorkOrderQueries = [
  projectWorkOrderList,
  projectWorkOrderGet,
  projectWorkOrderAttachmentDownloadMeta,
] as const;
