// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 3 (#12480): Kernel orchestrator for metered @Vy (gm) Subcontract
// Payment Certificate Audit Advisor.
// Consumes manager-gated, PII-stripped deterministic subcontract audit source loaded inside a
// read transaction under caller RLS, enforces forbidden/off/paused/budget/busy/cap pre-check
// short-circuits strictly outside any DB transaction before consuming model tokens, runs
// metered Vy generation ('projects.subcontract_advisor') under withAiScope, and degrades
// fail-closed to 100% deterministic VI/EN audit findings, clarification checklist, and
// non-financial verification task proposals. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_SUBCONTRACT_ADVISOR_AGENT,
  PROJECT_SUBCONTRACT_ADVISOR_OPERATION,
  PROJECT_SUBCONTRACT_ADVISOR_PROMPT_CERTS_CAP,
  PROJECT_SUBCONTRACT_ADVISOR_PROMPT_PACKAGES_CAP,
  buildDeterministicProjectSubcontractAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectSubcontractAdvisorAgentInput,
} from '@ludy/agent';
import type {
  ProjectSubcontractAdvisorAiState,
  ProjectSubcontractAdvisorFallbackReason,
  ProjectSubcontractAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectSubcontractAdvisorSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectSubcontractAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectSubcontractAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectSubcontractAdvisorAi(
  reader: ProjectSubcontractAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectSubcontractAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectSubcontractAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectSubcontractAdvisorFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

function fallbackNotice(
  locale: 'vi' | 'en',
  reason: ProjectSubcontractAdvisorFallbackReason,
): string {
  if (locale === 'en') {
    switch (reason) {
      case 'forbidden':
        return 'Showing deterministic certificate audit because AI access is disabled for your role.';
      case 'off':
        return 'Showing deterministic certificate audit because AI is turned off.';
      case 'paused':
        return 'Showing deterministic certificate audit because org AI usage is currently paused.';
      case 'budget':
        return 'Showing deterministic certificate audit because the AI budget limit has been reached.';
      case 'busy':
        return 'Showing deterministic certificate audit because the AI draft rate limit is busy; try again shortly.';
      case 'refused':
        return 'Showing deterministic certificate audit because the AI output did not pass safety verification.';
      case 'unavailable':
        return 'Showing deterministic certificate audit because the AI service is temporarily unavailable.';
    }
  }
  switch (reason) {
    case 'forbidden':
      return 'Đang hiển thị kết quả đối chiếu theo quy tắc vì quyền dùng AI của tài khoản đang tắt.';
    case 'off':
      return 'Đang hiển thị kết quả đối chiếu theo quy tắc vì tính năng AI đang tắt.';
    case 'paused':
      return 'Đang hiển thị kết quả đối chiếu theo quy tắc vì AI của tổ chức đang tạm dừng.';
    case 'budget':
      return 'Đang hiển thị kết quả đối chiếu theo quy tắc vì hạn mức AI đã được sử dụng hết.';
    case 'busy':
      return 'Đang hiển thị kết quả đối chiếu theo quy tắc vì hệ thống AI đang bận; vui lòng thử lại sau ít phút.';
    case 'refused':
      return 'Đang hiển thị kết quả đối chiếu theo quy tắc vì nội dung AI chưa đạt kiểm tra an toàn.';
    case 'unavailable':
      return 'Đang hiển thị kết quả đối chiếu theo quy tắc vì dịch vụ AI tạm thời không khả dụng.';
  }
}

export async function prepareProjectSubcontractAdvisor(
  ai: ProjectSubcontractAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectSubcontractAdvisorSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectSubcontractAdvisorOptions,
): Promise<ProjectSubcontractAdvisorResult> {
  const input: ProjectSubcontractAdvisorAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    packages: source.packages,
    certs: source.certs,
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
      findings: ProjectSubcontractAdvisorResult['findings'];
      clarificationChecklistDraft: string;
      proposals: ProjectSubcontractAdvisorResult['proposals'];
      verifiedFlagCodes: ProjectSubcontractAdvisorResult['verifiedFlagCodes'];
    },
    mode: 'ai' | 'deterministic',
    aiState: ProjectSubcontractAdvisorAiState,
    fallbackReason?: ProjectSubcontractAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectSubcontractAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.displayProjectName,
    subcontractId: source.subcontractId,
    certificateId: source.certificateId,
    asOfDate: source.asOfDate,
    locale,
    mode,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    agent: PROJECT_SUBCONTRACT_ADVISOR_AGENT,
    operation: PROJECT_SUBCONTRACT_ADVISOR_OPERATION,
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
    reason: ProjectSubcontractAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectSubcontractAdvisorResult =>
    buildResult(
      buildDeterministicProjectSubcontractAdvisor(input),
      'deterministic',
      reason,
      reason,
      noticeOverride,
    );

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectSubcontractAdvisor) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }
  if (
    source.packages.length > PROJECT_SUBCONTRACT_ADVISOR_PROMPT_PACKAGES_CAP ||
    source.certs.length > PROJECT_SUBCONTRACT_ADVISOR_PROMPT_CERTS_CAP
  ) {
    return deterministicFallback(
      'unavailable',
      locale === 'en'
        ? `Showing deterministic certificate audit because this scope exceeds ${PROJECT_SUBCONTRACT_ADVISOR_PROMPT_PACKAGES_CAP} packages or ${PROJECT_SUBCONTRACT_ADVISOR_PROMPT_CERTS_CAP} certificates.`
        : `Đang hiển thị kết quả đối chiếu theo quy tắc vì phạm vi vượt quá ${PROJECT_SUBCONTRACT_ADVISOR_PROMPT_PACKAGES_CAP} gói thầu hoặc ${PROJECT_SUBCONTRACT_ADVISOR_PROMPT_CERTS_CAP} biên bản.`,
    );
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectSubcontractAdvisor!(input);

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
      '[project-subcontracts-advisor-ai] subcontract advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
