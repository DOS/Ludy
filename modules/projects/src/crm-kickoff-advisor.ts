// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32A Slice 3 (#10315): Read-only source query for @Vy CRM Quote Scope-to-Plan Kickoff Advisor.
// Cross-app isolation: zero ludy_crm SQL, zero modules/crm imports; reads quote exclusively via caller-scoped ctx.query('crm.quote.get').
// ADR-0037 privacy: reads active sop_playbook rows (id, name, cadence, parsed step titles only) and NEVER reads source_note_id or Wiki markdown.
import {
  PROJECT_CRM_KICKOFF_PLAN_EXISTING_MILESTONES_MAX,
  PROJECT_CRM_KICKOFF_PLAN_LINES_MAX,
  zProjectCrmKickoffPlanSourceInput,
  type ProjectBudgetCurrency,
  type ProjectStatus,
  type Quote,
  type QuoteLine,
  type SopPlaybookCadence,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, canWriteProject, loadProject, type ProjectRow } from './shared.ts';

const PLAYBOOK_CANDIDATES_MAX = 20;
const PLAYBOOK_STEP_TITLES_MAX = 15;
const PLAYBOOK_STEP_TITLE_SLICE_MAX = 120;
const QUOTE_TEXT_NOTES_MAX = 600;
const QUOTE_TEXT_TERMS_MAX = 600;
const QUOTE_LINE_DESCRIPTION_MAX = 240;

export interface ProjectCrmKickoffPlanSourceLine {
  lineNo: number;
  description: string;
  unit: string | null;
  quantity: string;
  unitPrice: string;
  amount: string;
  vatRate: string;
}

export interface ProjectCrmKickoffPlanSourcePlaybook {
  id: string;
  name: string;
  cadence: SopPlaybookCadence;
  stepCount: number;
  stepTitles: string[];
}

export interface ProjectCrmKickoffPlanSource {
  projectId: string | null;
  projectName: string | null;
  projectStatus: ProjectStatus | null;
  projectStartOn: string | null;
  projectTargetOn: string | null;
  quoteId: string;
  quoteNumber: string;
  quoteStatus: Quote['status'];
  quoteExpired: boolean;
  quoteValidUntil: string | null;
  dealId: string;
  dealTitle: string | null;
  clientName: string | null;
  currency: ProjectBudgetCurrency;
  subtotal: string;
  total: string;
  notes: string | null;
  terms: string | null;
  lines: ProjectCrmKickoffPlanSourceLine[];
  truncatedLinesCount: number;
  existingMilestoneNames: string[];
  playbooks: ProjectCrmKickoffPlanSourcePlaybook[];
  todayVn: string;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  aiAllowed: boolean;
}

async function isCrmModuleActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('crm')) return false;
  if (!ctx.appEnabled) return true;
  return ctx.appEnabled('crm');
}

function sanitizeText(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replaceAll('\u0000', '').trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, maxLen).trim() || null;
}

function selectQuoteItemLines(quote: Quote, selectedLineNos?: readonly number[]): QuoteLine[] {
  const itemLines = quote.lines.filter((line) => line.kind === 'item');
  if (selectedLineNos !== undefined) {
    const uniqueRequested = [...new Set(selectedLineNos)];
    const byLineNo = new Map(itemLines.map((line) => [line.lineNo, line]));
    const missing = uniqueRequested.filter((n) => !byLineNo.has(n));
    if (missing.length > 0) {
      throw new DomainError(
        'PROJECT_CRM_QUOTE_LINE_NOT_FOUND',
        422,
        'Một số dòng hạng mục được chọn không tồn tại trong báo giá',
        { missingLineNos: missing },
      );
    }
    const requestedSet = new Set(uniqueRequested);
    return itemLines.filter((line) => requestedSet.has(line.lineNo));
  }
  if (quote.acceptedLineNos && quote.acceptedLineNos.length > 0) {
    const acceptedSet = new Set(quote.acceptedLineNos);
    return itemLines.filter((line) => acceptedSet.has(line.lineNo));
  }
  return itemLines.filter((line) => line.selected !== false);
}

function parsePlaybookStepTitles(raw: unknown): { stepCount: number; stepTitles: string[] } {
  if (!Array.isArray(raw)) return { stepCount: 0, stepTitles: [] };
  const stepTitles: string[] = [];
  let stepCount = 0;
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.title !== 'string') continue;
    const title = obj.title.replaceAll('\u0000', '').trim();
    if (title.length === 0) continue;
    stepCount += 1;
    if (stepTitles.length < PLAYBOOK_STEP_TITLES_MAX) {
      stepTitles.push(title.slice(0, PLAYBOOK_STEP_TITLE_SLICE_MAX));
    }
  }
  return { stepCount, stepTitles };
}

export const projectCrmKickoffPlanSource = defineQuery({
  name: 'projects.project.crm_kickoff_plan_source',
  input: zProjectCrmKickoffPlanSourceInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCrmKickoffPlanSource> => {
    let project: ProjectRow | null = null;
    let resolvedQuoteId: string;

    if (input.projectId !== undefined) {
      project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
      if (project.crm_quote_id === null) {
        throw new DomainError(
          'PROJECT_NOT_CRM_LINKED',
          422,
          'Dự án này chưa được liên kết với báo giá CRM',
        );
      }
      if (input.quoteId !== undefined && input.quoteId !== project.crm_quote_id) {
        throw new DomainError(
          'PROJECT_CRM_QUOTE_MISMATCH',
          422,
          'Báo giá được chọn không khớp với báo giá CRM của dự án',
        );
      }
      resolvedQuoteId = project.crm_quote_id;
    } else {
      resolvedQuoteId = input.quoteId!;
      // Hydrate a caller-visible linked project via RLS if one exists; private projects invisible to caller remain hidden.
      const visibleLinked = await ctx.trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('crm_quote_id', '=', resolvedQuoteId)
        .where('is_template', '=', false)
        .limit(1)
        .executeTakeFirst();
      if (visibleLinked) {
        project = await loadProject(ctx.trx, ctx.orgId, visibleLinked.id, false);
      }
    }

    if (!(await isCrmModuleActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng CRM đang tắt nên không thể đọc báo giá liên kết', {
        module: 'crm',
      });
    }

    const quoteLookup = await ctx.query<Quote>('crm.quote.get', { quoteId: resolvedQuoteId });
    if (quoteLookup.status === 'not_installed') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng CRM đang tắt nên không thể đọc báo giá liên kết', {
        module: 'crm',
      });
    }
    const quote = quoteLookup.value;

    const selectedLines = selectQuoteItemLines(quote, input.selectedLineNos);
    const truncatedLinesCount = Math.max(0, selectedLines.length - PROJECT_CRM_KICKOFF_PLAN_LINES_MAX);
    const cappedLines = selectedLines.slice(0, PROJECT_CRM_KICKOFF_PLAN_LINES_MAX);

    const resolvedProjectId = project?.id ?? null;

    const [playbookRows, milestoneRows, aiMeta] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.sop_playbook')
        .select(['id', 'name', 'cadence', 'steps', 'project_id'])
        .where('org_id', '=', ctx.orgId)
        .where('active', '=', true)
        .where((eb) =>
          resolvedProjectId !== null
            ? eb.or([eb('project_id', 'is', null), eb('project_id', '=', resolvedProjectId)])
            : eb('project_id', 'is', null),
        )
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'asc')
        .limit(PLAYBOOK_CANDIDATES_MAX)
        .execute(),
      resolvedProjectId !== null
        ? ctx.trx
            .selectFrom('ludy_projects.project_milestone')
            .select(['name'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', resolvedProjectId)
            .where('status', '<>', 'archived')
            .orderBy('sort_key', 'asc')
            .orderBy('id', 'asc')
            .limit(PROJECT_CRM_KICKOFF_PLAN_EXISTING_MILESTONES_MAX)
            .execute()
        : Promise.resolve([]),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const playbooks: ProjectCrmKickoffPlanSourcePlaybook[] = playbookRows.map((row) => {
      const parsed = parsePlaybookStepTitles(row.steps);
      return {
        id: row.id,
        name: row.name.replaceAll('\u0000', '').trim().slice(0, 160),
        cadence: row.cadence as SopPlaybookCadence,
        stepCount: parsed.stepCount,
        stepTitles: parsed.stepTitles,
      };
    });

    // PII minimization: explicitly strip buyer.email, buyer.address, buyer.taxCode, and quote.links.
    const clientName = sanitizeText(quote.buyer?.name ?? quote.partyName ?? null, 120);
    const dealTitle = sanitizeText(quote.dealTitle, 200);
    const notes = sanitizeText(quote.notes, QUOTE_TEXT_NOTES_MAX);
    const terms = sanitizeText(quote.terms, QUOTE_TEXT_TERMS_MAX);

    const lines: ProjectCrmKickoffPlanSourceLine[] = cappedLines.map((line) => ({
      lineNo: line.lineNo,
      description: sanitizeText(line.description, QUOTE_LINE_DESCRIPTION_MAX) ?? `#${line.lineNo}`,
      unit: sanitizeText(line.unit, 40),
      quantity: line.quantity ?? '1',
      unitPrice: line.unitPrice ?? '0',
      amount: line.amount,
      vatRate: line.vatRate ?? '0',
    }));

    const aiAllowed =
      project !== null
        ? canWriteProject(ctx.role, project.status)
        : ctx.role !== null && ctx.role !== 'viewer';

    return {
      projectId: resolvedProjectId,
      projectName: project ? sanitizeText(project.name, 200) : null,
      projectStatus: project?.status ?? null,
      projectStartOn: project?.start_on ?? null,
      projectTargetOn: project?.target_on ?? null,
      quoteId: quote.id,
      quoteNumber: sanitizeText(quote.number, 64) ?? 'DRAFT',
      quoteStatus: quote.status,
      quoteExpired: quote.expired,
      quoteValidUntil: quote.validUntil,
      dealId: quote.dealId,
      dealTitle,
      clientName,
      currency: 'VND',
      subtotal: quote.subtotal,
      total: quote.total,
      notes,
      terms,
      lines,
      truncatedLinesCount,
      existingMilestoneNames: milestoneRows.map((m) => m.name),
      playbooks,
      todayVn: aiMeta.todayVn,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      aiAllowed,
    };
  },
});

export const projectCrmKickoffAdvisorQueries = [projectCrmKickoffPlanSource] as const;
