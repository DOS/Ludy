// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 3 (#12230): Kernel orchestrator for metered @Vy (gm) Proof Feedback
// Consolidation & Change-List Proposal Advisor.
// Consumes manager-gated, PII-stripped deterministic proof advisor source loaded inside a read
// transaction under caller RLS, enforces forbidden/off/paused/budget/busy pre-check
// short-circuits strictly outside any DB transaction before consuming model tokens, runs
// metered Vy generation ('projects.proof_advisor') under withAiScope, and degrades fail-closed
// to 100% deterministic VI/EN clusters, follow-up task proposals, and client reply draft.
// Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_PROOF_ADVISOR_AGENT,
  PROJECT_PROOF_ADVISOR_OPERATION,
  PROJECT_PROOF_ADVISOR_PROMPT_PINS_MAX,
  buildDeterministicProjectProofAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectProofAdvisorAgentInput,
} from '@ludy/agent';
import type {
  ProjectProofAdvisorAiState,
  ProjectProofAdvisorFallbackReason,
  ProjectProofAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectProofAdvisorSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectProofAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectProofAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectProofAdvisorAi(
  reader: ProjectProofAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectProofAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectProofAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectProofAdvisorFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

function fallbackNotice(
  locale: 'vi' | 'en',
  reason: ProjectProofAdvisorFallbackReason,
): string {
  if (locale === 'en') {
    switch (reason) {
      case 'forbidden':
        return 'Showing deterministic feedback consolidation because AI access is disabled for your role.';
      case 'off':
        return 'Showing deterministic feedback consolidation because AI is turned off.';
      case 'paused':
        return 'Showing deterministic feedback consolidation because org AI usage is currently paused.';
      case 'budget':
        return 'Showing deterministic feedback consolidation because the AI budget limit has been reached.';
      case 'busy':
        return 'Showing deterministic feedback consolidation because the AI draft rate limit is busy; try again shortly.';
      case 'refused':
        return 'Showing deterministic feedback consolidation because the AI output did not pass safety verification.';
      case 'unavailable':
        return 'Showing deterministic feedback consolidation because the AI service is temporarily unavailable.';
    }
  }
  switch (reason) {
    case 'forbidden':
      return 'Đang hiển thị kết quả tổng hợp theo quy tắc vì quyền dùng AI của tài khoản đang tắt.';
    case 'off':
      return 'Đang hiển thị kết quả tổng hợp theo quy tắc vì tính năng AI đang tắt.';
    case 'paused':
      return 'Đang hiển thị kết quả tổng hợp theo quy tắc vì AI của tổ chức đang tạm dừng.';
    case 'budget':
      return 'Đang hiển thị kết quả tổng hợp theo quy tắc vì hạn mức AI đã được sử dụng hết.';
    case 'busy':
      return 'Đang hiển thị kết quả tổng hợp theo quy tắc vì hệ thống AI đang bận; vui lòng thử lại sau ít phút.';
    case 'refused':
      return 'Đang hiển thị kết quả tổng hợp theo quy tắc vì nội dung AI chưa đạt kiểm tra an toàn.';
    case 'unavailable':
      return 'Đang hiển thị kết quả tổng hợp theo quy tắc vì dịch vụ AI tạm thời không khả dụng.';
  }
}

export async function prepareProjectProofAdvisor(
  ai: ProjectProofAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectProofAdvisorSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectProofAdvisorOptions,
): Promise<ProjectProofAdvisorResult> {
  const input: ProjectProofAdvisorAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    proof: source.proof,
    revisions: source.revisions,
    pins: source.pins,
    linkedTasks: source.linkedTasks,
    stats: source.stats,
    verifiedFlagCodes: source.verifiedFlagCodes,
    deterministicSummary: source.deterministicSummary,
    deterministicClusters: source.deterministicClusters,
    deterministicTaskProposals: source.deterministicTaskProposals,
    deterministicClientReplyDraft: source.deterministicClientReplyDraft,
    deterministicHighlights: source.deterministicHighlights,
  };

  const buildResult = (
    payload: {
      summary: string;
      clusters: ProjectProofAdvisorResult['clusters'];
      taskProposals: ProjectProofAdvisorResult['taskProposals'];
      clientReplyDraft: string;
      verifiedFlagCodes: ProjectProofAdvisorResult['verifiedFlagCodes'];
      highlights: string[];
    },
    mode: 'ai' | 'deterministic',
    aiState: ProjectProofAdvisorAiState,
    fallbackReason?: ProjectProofAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectProofAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.projectName,
    proofId: source.proof.id,
    proofCode: source.proof.code,
    proofTitle: source.displayProofTitle,
    asOfDate: source.asOfDate,
    locale,
    mode,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    agent: PROJECT_PROOF_ADVISOR_AGENT,
    operation: PROJECT_PROOF_ADVISOR_OPERATION,
    summary: payload.summary,
    stats: source.stats,
    clusters: payload.clusters,
    taskProposals: payload.taskProposals,
    clientReplyDraft: payload.clientReplyDraft,
    verifiedFlagCodes: payload.verifiedFlagCodes,
    highlights: payload.highlights,
    notice: noticeOverride ?? (fallbackReason ? fallbackNotice(locale, fallbackReason) : null),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectProofAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectProofAdvisorResult =>
    buildResult(
      buildDeterministicProjectProofAdvisor(input),
      'deterministic',
      reason,
      reason,
      noticeOverride,
    );

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectProofAdvisor) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }
  const openPinCount = source.pins.filter((p) => p.status === 'open').length;
  if (openPinCount > PROJECT_PROOF_ADVISOR_PROMPT_PINS_MAX) {
    return deterministicFallback(
      'unavailable',
      locale === 'en'
        ? `Showing deterministic feedback consolidation because this proof has more than ${PROJECT_PROOF_ADVISOR_PROMPT_PINS_MAX} open pins.`
        : `Đang hiển thị kết quả tổng hợp theo quy tắc vì bản duyệt có hơn ${PROJECT_PROOF_ADVISOR_PROMPT_PINS_MAX} ghim đang mở.`,
    );
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectProofAdvisor!(input);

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
      '[project-proof-advisor-ai] proof advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
