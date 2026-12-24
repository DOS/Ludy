// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 3 (#12616): Kernel orchestrator for metered @Vy (gm) Material Waste
// & Over-Budget Consumption Audit Advisor.
// Consumes manager-gated, PII-stripped deterministic material receipt audit source loaded inside
// a read transaction under caller RLS, enforces forbidden/off/paused/budget/busy/cap pre-check
// short-circuits strictly outside any DB transaction before consuming model tokens, runs
// metered Vy generation ('projects.material_receipt_advisor') under withAiScope, and degrades
// fail-closed to 100% deterministic VI/EN audit findings, verification checklist, and safe
// non-financial task/note proposals. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_AGENT,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_OPERATION,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_BOQ_LINES_CAP,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_RECEIPTS_CAP,
  buildDeterministicProjectMaterialReceiptAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectMaterialReceiptAdvisorAgentInput,
} from '@ludy/agent';
import type {
  ProjectMaterialReceiptAdvisorAiState,
  ProjectMaterialReceiptAdvisorFallbackReason,
  ProjectMaterialReceiptAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectMaterialReceiptAdvisorSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectMaterialReceiptAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectMaterialReceiptAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectMaterialReceiptAdvisorAi(
  reader: ProjectMaterialReceiptAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectMaterialReceiptAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectMaterialReceiptAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectMaterialReceiptAdvisorFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

function fallbackNotice(
  locale: 'vi' | 'en',
  reason: ProjectMaterialReceiptAdvisorFallbackReason,
): string {
  if (locale === 'en') {
    switch (reason) {
      case 'forbidden':
        return 'Showing deterministic material audit because AI access is disabled for your role.';
      case 'off':
        return 'Showing deterministic material audit because AI is turned off.';
      case 'paused':
        return 'Showing deterministic material audit because org AI usage is currently paused.';
      case 'budget':
        return 'Showing deterministic material audit because the AI budget limit has been reached.';
      case 'busy':
        return 'Showing deterministic material audit because the AI draft rate limit is busy; try again shortly.';
      case 'refused':
        return 'Showing deterministic material audit because the AI output did not pass safety verification.';
      case 'unavailable':
        return 'Showing deterministic material audit because the AI service is temporarily unavailable.';
    }
  }
  switch (reason) {
    case 'forbidden':
      return 'Đang hiển thị kết quả đối chiếu vật tư theo quy tắc vì quyền dùng AI của tài khoản đang tắt.';
    case 'off':
      return 'Đang hiển thị kết quả đối chiếu vật tư theo quy tắc vì tính năng AI đang tắt.';
    case 'paused':
      return 'Đang hiển thị kết quả đối chiếu vật tư theo quy tắc vì AI của tổ chức đang tạm dừng.';
    case 'budget':
      return 'Đang hiển thị kết quả đối chiếu vật tư theo quy tắc vì hạn mức AI đã được sử dụng hết.';
    case 'busy':
      return 'Đang hiển thị kết quả đối chiếu vật tư theo quy tắc vì hệ thống AI đang bận; vui lòng thử lại sau ít phút.';
    case 'refused':
      return 'Đang hiển thị kết quả đối chiếu vật tư theo quy tắc vì nội dung AI chưa đạt kiểm tra an toàn.';
    case 'unavailable':
      return 'Đang hiển thị kết quả đối chiếu vật tư theo quy tắc vì dịch vụ AI tạm thời không khả dụng.';
  }
}

export async function prepareProjectMaterialReceiptAdvisor(
  ai: ProjectMaterialReceiptAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectMaterialReceiptAdvisorSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectMaterialReceiptAdvisorOptions,
): Promise<ProjectMaterialReceiptAdvisorResult> {
  // Prioritize finding/proposal-referenced BOQ lines and receipts within prompt caps
  // so large projects (> 20 BOQ lines or > 30 receipts) keep AI active without hitting cap fallback.
  const referencedBoqIds = new Set<string>();
  const referencedReceiptIds = new Set<string>();
  for (const f of source.deterministicFindings) {
    if (f.budgetLineId) referencedBoqIds.add(f.budgetLineId);
    if (f.receiptId) referencedReceiptIds.add(f.receiptId);
  }
  for (const p of source.deterministicProposals) {
    if (p.budgetLineId) referencedBoqIds.add(p.budgetLineId);
    if (p.receiptId) referencedReceiptIds.add(p.receiptId);
  }
  const promptBoqLines = [...source.boqLines]
    .sort((a, b) => {
      const ar = referencedBoqIds.has(a.id) ? 0 : 1;
      const br = referencedBoqIds.has(b.id) ? 0 : 1;
      return ar - br;
    })
    .slice(0, PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_BOQ_LINES_CAP);
  const promptReceipts = [...source.receipts]
    .sort((a, b) => {
      const ar = referencedReceiptIds.has(a.id) ? 0 : 1;
      const br = referencedReceiptIds.has(b.id) ? 0 : 1;
      return ar - br;
    })
    .slice(0, PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_RECEIPTS_CAP);

  const input: ProjectMaterialReceiptAdvisorAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    notesEnabled: source.notesEnabled,
    boqLines: promptBoqLines,
    receipts: promptReceipts,
    stats: source.stats,
    verifiedFlagCodes: source.verifiedFlagCodes,
    deterministicSummary: source.deterministicSummary,
    deterministicHighlights: source.deterministicHighlights,
    deterministicFindings: source.deterministicFindings,
    deterministicClarificationChecklist: source.deterministicClarificationChecklist,
    deterministicProposals: source.deterministicProposals,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      findings: ProjectMaterialReceiptAdvisorResult['findings'];
      clarificationChecklistDraft: string;
      proposals: ProjectMaterialReceiptAdvisorResult['proposals'];
      verifiedFlagCodes: ProjectMaterialReceiptAdvisorResult['verifiedFlagCodes'];
    },
    mode: 'ai' | 'deterministic',
    aiState: ProjectMaterialReceiptAdvisorAiState,
    fallbackReason?: ProjectMaterialReceiptAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectMaterialReceiptAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.displayProjectName,
    receiptId: source.receiptId,
    budgetLineId: source.budgetLineId,
    asOfDate: source.asOfDate,
    locale,
    mode,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    agent: PROJECT_MATERIAL_RECEIPT_ADVISOR_AGENT,
    operation: PROJECT_MATERIAL_RECEIPT_ADVISOR_OPERATION,
    summary: payload.summary,
    stats: source.stats,
    highlights: payload.highlights,
    findings: payload.findings,
    clarificationChecklistDraft: payload.clarificationChecklistDraft,
    proposals: payload.proposals,
    verifiedFlagCodes: payload.verifiedFlagCodes,
    notice: noticeOverride ?? (fallbackReason ? fallbackNotice(locale, fallbackReason) : null),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectMaterialReceiptAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectMaterialReceiptAdvisorResult =>
    buildResult(
      buildDeterministicProjectMaterialReceiptAdvisor(input),
      'deterministic',
      reason,
      reason,
      noticeOverride,
    );

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectMaterialReceiptAdvisor) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }
  if (
    source.boqLines.length > PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_BOQ_LINES_CAP ||
    source.receipts.length > PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_RECEIPTS_CAP
  ) {
    return deterministicFallback(
      'unavailable',
      locale === 'en'
        ? `Showing deterministic material audit because this scope exceeds ${PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_BOQ_LINES_CAP} BOQ lines or ${PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_RECEIPTS_CAP} material receipts.`
        : `Đang hiển thị kết quả đối chiếu vật tư theo quy tắc vì phạm vi vượt quá ${PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_BOQ_LINES_CAP} hạng mục BOQ hoặc ${PROJECT_MATERIAL_RECEIPT_ADVISOR_PROMPT_RECEIPTS_CAP} phiếu nhập vật tư.`,
    );
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectMaterialReceiptAdvisor!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.mode === 'deterministic') {
      if (out.fallbackReason === 'budget' || out.fallbackReason === 'off') {
        ticket.refund?.();
      }
      const mappedReason = mapAgentFallbackReason(out.fallbackReason);
      return buildResult(out, 'deterministic', mappedReason, mappedReason);
    }

    return buildResult(out, 'ai', 'used');
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return deterministicFallback('budget');
    }
    console.error(
      '[project-material-receipts-advisor-ai] material receipt advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
