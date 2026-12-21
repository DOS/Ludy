// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36A Slice 3 (#11108): Read-only source queries for @Vy Subcontractor Brief Drafter &
// Pre-Acceptance Delivery Auditor.
// Enforces manager-only RBAC via assertCanManage (-> 403), respects project_visibility & task
// le_scope RLS, blocks template projects (and archived projects for brief drafting), performs
// strictly zero DB mutations, and minimizes PII passed to the agent layer.
import {
  PROJECT_WORK_ORDER_MAX_ATTACHMENTS_TOTAL,
  zProjectWorkOrderAuditSubmissionInput,
  zProjectWorkOrderDraftBriefInput,
  type ProjectWorkOrderBankInfo,
  type ProjectWorkOrderCurrency,
  type ProjectWorkOrderDeliverableLink,
  type ProjectWorkOrderVatRate,
  type ProjectWorkOrderVendorKind,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { loadExpenseProject, toDateString, toIso } from './expenses.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  assertCanManage,
  assertNotArchived,
  formatCostDecimalOutput,
  userOf,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const TEXT_NAME_MAX = 200;
const SCOPE_MD_MAX = 8000;
const DELIVERY_NOTE_MAX = 4000;

export interface ProjectWorkOrderDraftBriefSource {
  projectId: string;
  projectName: string;
  asOfDate: string;
  locale: 'vi' | 'en';
  taskTitle: string | null;
  milestoneName: string | null;
  prompt: string;
  vendorName: string | null;
  vendorKind: ProjectWorkOrderVendorKind;
  agreedAmount: string | null;
  currency: ProjectWorkOrderCurrency;
  dueOn: string | null;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export interface ProjectWorkOrderAuditSubmissionSource {
  projectId: string;
  projectName: string;
  workOrderId: string;
  submissionId: string;
  roundNo: number;
  asOfDate: string;
  locale: 'vi' | 'en';
  workOrder: {
    title: string;
    scopeMd: string | null;
    agreedAmount: string;
    currency: ProjectWorkOrderCurrency;
    vatRate: ProjectWorkOrderVatRate;
    vendorKind: ProjectWorkOrderVendorKind;
    vendorName: string;
    dueOn: string | null;
  };
  submission: {
    submissionId: string;
    roundNo: number;
    claimedAmount: string;
    summaryMd: string | null;
    deliverableUrls: ProjectWorkOrderDeliverableLink[];
    attachments: Array<{
      filename: string;
      contentType: string;
      sizeBytes: number;
    }>;
    bankInfo: ProjectWorkOrderBankInfo | null;
    invoiceRef: string | null;
    submitterName: string | null;
    submittedAt: string;
  };
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function clampSingleLine(raw: string | null | undefined, max: number): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

function clampMultiline(raw: string | null | undefined, max: number): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

function maskBankAccountNumber(raw: string): string {
  const compact = raw.replace(/\s+/g, '');
  if (compact.length <= 4) return '****';
  return `****${compact.slice(-4)}`;
}

function parseDeliverableLinks(raw: unknown): ProjectWorkOrderDeliverableLink[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectWorkOrderDeliverableLink[] = [];
  for (const entry of raw) {
    if (
      entry &&
      typeof entry === 'object' &&
      typeof (entry as { url?: unknown }).url === 'string'
    ) {
      const rec = entry as { url: string; label?: unknown };
      const url = rec.url.trim();
      if (!url) continue;
      out.push({
        url,
        ...(typeof rec.label === 'string' && rec.label.trim().length > 0
          ? { label: rec.label.trim() }
          : {}),
      });
    }
    if (out.length >= 10) break;
  }
  return out;
}

function parseRedactedBankInfo(raw: unknown): ProjectWorkOrderBankInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.bankName === 'string' &&
    typeof rec.accountNumber === 'string' &&
    typeof rec.accountHolder === 'string'
  ) {
    const bankName = rec.bankName.trim();
    const accountNumber = rec.accountNumber.trim();
    const accountHolder = rec.accountHolder.trim();
    if (!bankName || !accountNumber || !accountHolder) return null;
    return {
      bankName,
      accountNumber: maskBankAccountNumber(accountNumber),
      accountHolder,
      ...(typeof rec.branch === 'string' && rec.branch.trim().length > 0
        ? { branch: rec.branch.trim() }
        : {}),
    };
  }
  return null;
}

interface RawWorkOrderAuditRow {
  id: string;
  project_id: string;
  status: string;
  vendor_name: string;
  vendor_kind: string;
  title: string;
  scope_md: string | null;
  agreed_amount: string;
  currency: string;
  vat_rate: string;
  due_on: Date | string | null;
}

interface RawSubmissionAuditRow {
  id: string;
  work_order_id: string;
  round_no: number;
  claimed_amount: string;
  delivery_note: string | null;
  deliverable_links: unknown;
  bank_info: unknown;
  invoice_ref: string | null;
  submitter_name: string | null;
  created_at: Date | string;
}

interface RawAttachmentAuditRow {
  filename: string;
  content_type: string;
  size_bytes: number;
}

export const projectWorkOrderDraftBriefSource = defineQuery({
  name: 'projects.work_order.draft_brief_source',
  access: READERS,
  input: zProjectWorkOrderDraftBriefInput,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  async handler(ctx, input): Promise<ProjectWorkOrderDraftBriefSource> {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const projectCurrency: ProjectWorkOrderCurrency =
      project.budget_currency === 'USD' || project.budget_currency === 'EUR'
        ? project.budget_currency
        : 'VND';
    const currency: ProjectWorkOrderCurrency = input.currency ?? projectCurrency;
    if (currency !== projectCurrency) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_CURRENCY_MISMATCH',
        422,
        'Work order currency must match the project budget currency',
      );
    }

    let taskTitle: string | null = null;
    if (input.taskId) {
      // Join ludy_kernel.task so caller le_scope RLS enforces task visibility.
      const taskRow = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) =>
          join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
        )
        .select('t.title')
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', project.id)
        .where('pt.task_id', '=', input.taskId)
        .executeTakeFirst();
      if (!taskRow) {
        throw new DomainError(
          'PROJECT_TASK_NOT_FOUND',
          404,
          'Selected task was not found in this project',
        );
      }
      taskTitle = clampSingleLine(taskRow.title, TEXT_NAME_MAX) || null;
    }

    let milestoneName: string | null = null;
    if (input.milestoneId) {
      const milestoneRow = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select('name')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.milestoneId)
        .executeTakeFirst();
      if (!milestoneRow) {
        throw new DomainError(
          'PROJECT_MILESTONE_NOT_FOUND',
          404,
          'Selected milestone was not found in this project',
        );
      }
      milestoneName = clampSingleLine(milestoneRow.name, TEXT_NAME_MAX) || null;
    }

    const vyAccess = await checkProjectsVyAccess(ctx, { requireNotes: false });
    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);
    const aiAllowed = vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

    return {
      projectId: project.id,
      projectName: clampSingleLine(project.name, TEXT_NAME_MAX),
      asOfDate: aiMeta.todayVn,
      locale: input.locale ?? 'vi',
      taskTitle,
      milestoneName,
      prompt: input.prompt.trim(),
      vendorName: input.vendorName ? clampSingleLine(input.vendorName, TEXT_NAME_MAX) : null,
      vendorKind: input.vendorKind ?? 'person',
      agreedAmount: input.agreedAmount ?? null,
      currency,
      dueOn: input.dueOn ?? null,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const projectWorkOrderAuditSubmissionSource = defineQuery({
  name: 'projects.work_order.audit_submission_source',
  access: READERS,
  input: zProjectWorkOrderAuditSubmissionInput,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  async handler(ctx, input): Promise<ProjectWorkOrderAuditSubmissionSource> {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const woRow = (await ctx.trx
      .selectFrom('ludy_projects.project_work_order')
      .select([
        'id',
        'project_id',
        'status',
        'vendor_name',
        'vendor_kind',
        'title',
        'scope_md',
        'agreed_amount',
        'currency',
        'vat_rate',
        'due_on',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.workOrderId)
      .executeTakeFirst()) as RawWorkOrderAuditRow | undefined;

    if (!woRow) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_NOT_FOUND',
        404,
        'Subcontractor work order was not found in this project',
      );
    }
    if (woRow.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_WORK_ORDER_CANCELLED',
        409,
        'Cannot audit deliveries on a cancelled subcontractor work order',
      );
    }

    let subQuery = ctx.trx
      .selectFrom('ludy_projects.project_work_order_submission')
      .select([
        'id',
        'work_order_id',
        'round_no',
        'claimed_amount',
        'delivery_note',
        'deliverable_links',
        'bank_info',
        'invoice_ref',
        'submitter_name',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('work_order_id', '=', woRow.id);
    if (input.submissionId) {
      subQuery = subQuery.where('id', '=', input.submissionId);
    } else {
      subQuery = subQuery.orderBy('round_no', 'desc').orderBy('created_at', 'desc').limit(1);
    }

    const subRow = (await subQuery.executeTakeFirst()) as RawSubmissionAuditRow | undefined;
    if (!subRow) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_SUBMISSION_NOT_FOUND',
        404,
        'No delivery submission found for this work order',
      );
    }

    const attRows = (await ctx.trx
      .selectFrom('ludy_projects.project_work_order_attachment')
      .select(['filename', 'content_type', 'size_bytes'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('work_order_id', '=', woRow.id)
      .where('submission_id', '=', subRow.id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_WORK_ORDER_MAX_ATTACHMENTS_TOTAL)
      .execute()) as RawAttachmentAuditRow[];

    const vyAccess = await checkProjectsVyAccess(ctx, { requireNotes: false });
    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);
    const aiAllowed = vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

    const agreedAmount = formatCostDecimalOutput(woRow.agreed_amount) ?? woRow.agreed_amount;
    const claimedAmount = formatCostDecimalOutput(subRow.claimed_amount) ?? subRow.claimed_amount;

    return {
      projectId: project.id,
      projectName: clampSingleLine(project.name, TEXT_NAME_MAX),
      workOrderId: woRow.id,
      submissionId: subRow.id,
      roundNo: Number(subRow.round_no),
      asOfDate: aiMeta.todayVn,
      locale: input.locale ?? 'vi',
      workOrder: {
        title: clampSingleLine(woRow.title, TEXT_NAME_MAX),
        scopeMd: clampMultiline(woRow.scope_md, SCOPE_MD_MAX),
        agreedAmount,
        currency: woRow.currency as ProjectWorkOrderCurrency,
        vatRate: woRow.vat_rate as ProjectWorkOrderVatRate,
        vendorKind: woRow.vendor_kind as ProjectWorkOrderVendorKind,
        vendorName: clampSingleLine(woRow.vendor_name, TEXT_NAME_MAX),
        dueOn: woRow.due_on !== null ? toDateString(woRow.due_on) : null,
      },
      submission: {
        submissionId: subRow.id,
        roundNo: Number(subRow.round_no),
        claimedAmount,
        summaryMd: clampMultiline(subRow.delivery_note, DELIVERY_NOTE_MAX),
        deliverableUrls: parseDeliverableLinks(subRow.deliverable_links),
        attachments: attRows.map((a) => ({
          filename: clampSingleLine(a.filename, 255),
          contentType: a.content_type,
          sizeBytes: Math.max(0, Number(a.size_bytes)),
        })),
        bankInfo: parseRedactedBankInfo(subRow.bank_info),
        invoiceRef: subRow.invoice_ref ? clampSingleLine(subRow.invoice_ref, 120) : null,
        submitterName: subRow.submitter_name ? clampSingleLine(subRow.submitter_name, 120) : null,
        submittedAt: toIso(subRow.created_at),
      },
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const projectWorkOrderAuditQueries = [
  projectWorkOrderDraftBriefSource,
  projectWorkOrderAuditSubmissionSource,
] as const;
