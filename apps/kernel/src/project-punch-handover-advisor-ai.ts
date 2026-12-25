// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 3 (#12815): Kernel orchestrator for metered @Vy (gm) Handover
// Readiness & Snag Triage Advisor.
// Consumes PII-stripped deterministic readiness source loaded inside a read transaction under
// caller RLS, enforces forbidden/off/paused/budget/busy pre-check short-circuits strictly
// outside any DB transaction before consuming model tokens, prioritizes finding-referenced
// punch items and handovers within prompt caps, runs metered Vy generation
// ('projects.punch_handover_advisor') under withAiScope, and degrades fail-closed to 100%
// deterministic VI/EN readiness verdict, findings, checklist draft, and allowlisted
// non-destructive proposals. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_PUNCH_HANDOVER_ADVISOR_AGENT,
  PROJECT_PUNCH_HANDOVER_ADVISOR_OPERATION,
  PROJECT_PUNCH_HANDOVER_ADVISOR_PROMPT_HANDOVERS_CAP,
  PROJECT_PUNCH_HANDOVER_ADVISOR_PROMPT_PUNCH_ITEMS_CAP,
  buildDeterministicProjectPunchHandoverAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectPunchHandoverAdvisorAgentInput,
} from '@ludy/agent';
import type {
  ProjectPunchHandoverAdvisorAiState,
  ProjectPunchHandoverAdvisorFallbackReason,
  ProjectPunchHandoverAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectPunchHandoverAdvisorSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectPunchHandoverAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectPunchHandoverAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectPunchHandoverAdvisorAi(
  reader: ProjectPunchHandoverAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectPunchHandoverAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectPunchHandoverAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectPunchHandoverAdvisorFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

function fallbackNotice(
  locale: 'vi' | 'en',
  reason: ProjectPunchHandoverAdvisorFallbackReason,
): string {
  if (locale === 'en') {
    switch (reason) {
      case 'forbidden':
        return 'Showing deterministic handover readiness review because AI access is disabled for your role.';
      case 'off':
        return 'Showing deterministic handover readiness review because AI is turned off.';
      case 'paused':
        return 'Showing deterministic handover readiness review because org AI usage is currently paused.';
      case 'budget':
        return 'Showing deterministic handover readiness review because the AI budget limit has been reached.';
      case 'busy':
        return 'Showing deterministic handover readiness review because the AI draft rate limit is busy; try again shortly.';
      case 'refused':
        return 'Showing deterministic handover readiness review because the AI output did not pass safety verification.';
      case 'unavailable':
        return 'Showing deterministic handover readiness review because the AI service is temporarily unavailable.';
    }
  }
  switch (reason) {
    case 'forbidden':
      return 'Đang hiển thị kết quả rà soát bàn giao theo quy tắc vì quyền dùng AI của tài khoản đang tắt.';
    case 'off':
      return 'Đang hiển thị kết quả rà soát bàn giao theo quy tắc vì tính năng AI đang tắt.';
    case 'paused':
      return 'Đang hiển thị kết quả rà soát bàn giao theo quy tắc vì AI của tổ chức đang tạm dừng.';
    case 'budget':
      return 'Đang hiển thị kết quả rà soát bàn giao theo quy tắc vì hạn mức AI đã được sử dụng hết.';
    case 'busy':
      return 'Đang hiển thị kết quả rà soát bàn giao theo quy tắc vì hệ thống AI đang bận; vui lòng thử lại sau ít phút.';
    case 'refused':
      return 'Đang hiển thị kết quả rà soát bàn giao theo quy tắc vì nội dung AI chưa đạt kiểm tra an toàn.';
    case 'unavailable':
      return 'Đang hiển thị kết quả rà soát bàn giao theo quy tắc vì dịch vụ AI tạm thời không khả dụng.';
  }
}

export async function prepareProjectPunchHandoverAdvisor(
  ai: ProjectPunchHandoverAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectPunchHandoverAdvisorSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectPunchHandoverAdvisorOptions,
): Promise<ProjectPunchHandoverAdvisorResult> {
  // Prioritize critical-finding targets first, then other finding/proposal targets within prompt caps
  const criticalPunchIds = new Set<string>();
  const criticalHandoverIds = new Set<string>();
  const referencedPunchIds = new Set<string>();
  const referencedHandoverIds = new Set<string>();
  for (const f of source.deterministicFindings) {
    if (f.punchItemId) {
      referencedPunchIds.add(f.punchItemId);
      if (f.severity === 'critical') criticalPunchIds.add(f.punchItemId);
    }
    if (f.handoverId) {
      referencedHandoverIds.add(f.handoverId);
      if (f.severity === 'critical') criticalHandoverIds.add(f.handoverId);
    }
  }
  for (const p of source.deterministicProposals) {
    if (p.punchItemId) referencedPunchIds.add(p.punchItemId);
    if (p.handoverId) referencedHandoverIds.add(p.handoverId);
  }

  const promptPunchItems = [...source.punchItems]
    .sort((a, b) => {
      const ar = criticalPunchIds.has(a.id) ? 0 : referencedPunchIds.has(a.id) ? 1 : 2;
      const br = criticalPunchIds.has(b.id) ? 0 : referencedPunchIds.has(b.id) ? 1 : 2;
      return ar - br;
    })
    .slice(0, PROJECT_PUNCH_HANDOVER_ADVISOR_PROMPT_PUNCH_ITEMS_CAP);

  const promptHandovers = [...source.handovers]
    .sort((a, b) => {
      const ar = criticalHandoverIds.has(a.id) ? 0 : referencedHandoverIds.has(a.id) ? 1 : 2;
      const br = criticalHandoverIds.has(b.id) ? 0 : referencedHandoverIds.has(b.id) ? 1 : 2;
      return ar - br;
    })
    .slice(0, PROJECT_PUNCH_HANDOVER_ADVISOR_PROMPT_HANDOVERS_CAP);

  const input: ProjectPunchHandoverAdvisorAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    verdict: source.verdict,
    punchItems: promptPunchItems,
    handovers: promptHandovers,
    stats: source.stats,
    verifiedFlagCodes: source.verifiedFlagCodes,
    deterministicSummary: source.deterministicSummary,
    deterministicHighlights: source.deterministicHighlights,
    deterministicFindings: source.deterministicFindings,
    deterministicHandoverChecklist: source.deterministicHandoverChecklist,
    deterministicProposals: source.deterministicProposals,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      findings: ProjectPunchHandoverAdvisorResult['findings'];
      handoverChecklistDraft: string;
      proposals: ProjectPunchHandoverAdvisorResult['proposals'];
      verifiedFlagCodes: ProjectPunchHandoverAdvisorResult['verifiedFlagCodes'];
    },
    mode: 'ai' | 'deterministic',
    aiState: ProjectPunchHandoverAdvisorAiState,
    fallbackReason?: ProjectPunchHandoverAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectPunchHandoverAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.displayProjectName,
    punchItemId: source.punchItemId,
    handoverId: source.handoverId,
    asOfDate: source.asOfDate,
    locale,
    mode,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    agent: PROJECT_PUNCH_HANDOVER_ADVISOR_AGENT,
    operation: PROJECT_PUNCH_HANDOVER_ADVISOR_OPERATION,
    verdict: source.verdict,
    summary: payload.summary,
    stats: source.stats,
    highlights: payload.highlights,
    findings: payload.findings,
    handoverChecklistDraft: payload.handoverChecklistDraft,
    proposals: payload.proposals,
    verifiedFlagCodes: payload.verifiedFlagCodes,
    notice: noticeOverride ?? (fallbackReason ? fallbackNotice(locale, fallbackReason) : null),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectPunchHandoverAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectPunchHandoverAdvisorResult =>
    buildResult(
      buildDeterministicProjectPunchHandoverAdvisor(input),
      'deterministic',
      reason,
      reason,
      noticeOverride,
    );

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectPunchHandoverAdvisor) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectPunchHandoverAdvisor!(input);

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
      '[project-punch-handover-advisor-ai] punch handover advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
