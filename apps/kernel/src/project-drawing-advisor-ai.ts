// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 3 (#13100): Kernel orchestrator for metered @Vy (gm)
// Drawing Revision Checklist & Outdated/Unapproved IFC Advisor.
// Consumes PII-stripped deterministic drawing readiness source loaded inside a read
// transaction under caller RLS (omitting storage_key, sha256, review_note, description),
// enforces off/paused/budget/busy pre-check short-circuits strictly outside any DB
// transaction before consuming model tokens, prioritizes critical-finding drawings within
// prompt caps, runs metered Vy generation ('projects.drawing_advisor') under withAiScope,
// and degrades fail-closed to 100% deterministic VI/EN verdict, findings, checklist draft,
// and read-only click-to-focus recommendations. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_DRAWING_ADVISOR_AGENT,
  PROJECT_DRAWING_ADVISOR_OPERATION,
  buildDeterministicProjectDrawingAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectDrawingAdvisorAgentInput,
} from '@ludy/agent';
import {
  PROJECT_DRAWING_ADVISOR_PROMPT_DRAWINGS_CAP,
  type ProjectDrawingAdvisorAiState,
  type ProjectDrawingAdvisorFallbackReason,
  type ProjectDrawingAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectDrawingAdvisorSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectDrawingAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectDrawingAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectDrawingAdvisorAi(
  reader: ProjectDrawingAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectDrawingAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectDrawingAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'ai_off' | 'budget_exhausted' | 'provider_refused' | 'provider_unavailable' | undefined,
): ProjectDrawingAdvisorFallbackReason {
  if (reason === 'budget_exhausted') return 'budget_exhausted';
  if (reason === 'ai_off') return 'ai_off';
  if (reason === 'provider_refused') return 'provider_refused';
  return 'provider_unavailable';
}

function fallbackNotice(
  locale: 'vi' | 'en',
  reason: ProjectDrawingAdvisorFallbackReason,
): string {
  if (locale === 'en') {
    switch (reason) {
      case 'ai_off':
        return 'Showing rule-based IFC drawing readiness checklist because AI is turned off or disabled for this project.';
      case 'ai_paused':
        return 'Showing rule-based IFC drawing readiness checklist because org AI usage is currently paused.';
      case 'budget_exhausted':
        return 'Showing rule-based IFC drawing readiness checklist because the AI budget limit has been reached.';
      case 'busy':
        return 'Showing rule-based IFC drawing readiness checklist because the AI draft rate limit is busy; try again shortly.';
      case 'provider_refused':
        return 'Showing rule-based IFC drawing readiness checklist because the AI output did not pass safety verification.';
      case 'provider_unavailable':
        return 'Showing rule-based IFC drawing readiness checklist because the AI service is temporarily unavailable.';
    }
  }
  switch (reason) {
    case 'ai_off':
      return 'Đang hiển thị danh sách kiểm tra bản vẽ IFC theo quy tắc vì tính năng AI đang tắt hoặc không bật cho dự án này.';
    case 'ai_paused':
      return 'Đang hiển thị danh sách kiểm tra bản vẽ IFC theo quy tắc vì AI của tổ chức đang tạm dừng.';
    case 'budget_exhausted':
      return 'Đang hiển thị danh sách kiểm tra bản vẽ IFC theo quy tắc vì hạn mức AI đã được sử dụng hết.';
    case 'busy':
      return 'Đang hiển thị danh sách kiểm tra bản vẽ IFC theo quy tắc vì hệ thống AI đang bận; vui lòng thử lại sau ít phút.';
    case 'provider_refused':
      return 'Đang hiển thị danh sách kiểm tra bản vẽ IFC theo quy tắc vì nội dung AI chưa đạt kiểm tra an toàn.';
    case 'provider_unavailable':
      return 'Đang hiển thị danh sách kiểm tra bản vẽ IFC theo quy tắc vì dịch vụ AI tạm thời không khả dụng.';
  }
}

export async function prepareProjectDrawingAdvisor(
  ai: ProjectDrawingAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectDrawingAdvisorSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectDrawingAdvisorOptions,
): Promise<ProjectDrawingAdvisorResult> {
  // Prioritize critical-finding drawings in exact deterministicFindings order so required verifier
  // targets are never dropped by prompt truncation caps, then other finding/recommendation targets,
  // then remaining drawings.
  const criticalDrawingOrder = new Map<string, number>();
  const referencedDrawingOrder = new Map<string, number>();
  source.deterministicFindings.forEach((f, idx) => {
    if (f.drawingId) {
      if (!referencedDrawingOrder.has(f.drawingId)) referencedDrawingOrder.set(f.drawingId, idx);
      if (f.severity === 'critical' && !criticalDrawingOrder.has(f.drawingId)) {
        criticalDrawingOrder.set(f.drawingId, idx);
      }
    }
  });
  const recBaseOffset = source.deterministicFindings.length;
  source.deterministicRecommendations.forEach((rec, idx) => {
    if (rec.drawingId && !referencedDrawingOrder.has(rec.drawingId)) {
      referencedDrawingOrder.set(rec.drawingId, recBaseOffset + idx);
    }
  });

  const priorityRank = (id: string): [number, number] => {
    const critIdx = criticalDrawingOrder.get(id);
    if (critIdx !== undefined) return [0, critIdx];
    const refIdx = referencedDrawingOrder.get(id);
    if (refIdx !== undefined) return [1, refIdx];
    return [2, Number.MAX_SAFE_INTEGER];
  };

  const promptDrawings = [...source.drawings]
    .sort((a, b) => {
      const [aTier, aOrd] = priorityRank(a.id);
      const [bTier, bOrd] = priorityRank(b.id);
      return aTier - bTier || aOrd - bOrd;
    })
    .slice(0, PROJECT_DRAWING_ADVISOR_PROMPT_DRAWINGS_CAP);

  const input: ProjectDrawingAdvisorAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    verdict: source.verdict,
    drawings: promptDrawings,
    stats: source.stats,
    disciplineCoverage: source.disciplineCoverage,
    verifiedCategories: source.verifiedCategories,
    deterministicSummary: source.deterministicSummary,
    deterministicHighlights: source.deterministicHighlights,
    deterministicFindings: source.deterministicFindings,
    deterministicChecklistDraft: source.deterministicChecklistDraft,
    deterministicRecommendations: source.deterministicRecommendations,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      findings: ProjectDrawingAdvisorResult['findings'];
      checklistDraft: string;
      recommendations: ProjectDrawingAdvisorResult['recommendations'];
      verifiedCategories: ProjectDrawingAdvisorResult['verifiedCategories'];
    },
    mode: 'ai' | 'deterministic_fallback',
    aiState: ProjectDrawingAdvisorAiState,
    fallbackReason?: ProjectDrawingAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectDrawingAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.displayProjectName,
    drawingId: source.drawingId,
    asOfDate: source.asOfDate,
    locale,
    mode,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    agent: PROJECT_DRAWING_ADVISOR_AGENT,
    operation: PROJECT_DRAWING_ADVISOR_OPERATION,
    verdict: source.verdict,
    summary: payload.summary,
    stats: source.stats,
    disciplineCoverage: source.disciplineCoverage,
    highlights: payload.highlights,
    findings: payload.findings,
    checklistDraft: payload.checklistDraft,
    recommendations: payload.recommendations,
    verifiedCategories: payload.verifiedCategories,
    notice: noticeOverride ?? (fallbackReason ? fallbackNotice(locale, fallbackReason) : null),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectDrawingAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectDrawingAdvisorResult =>
    buildResult(
      buildDeterministicProjectDrawingAdvisor(input),
      'deterministic_fallback',
      reason,
      reason,
      noticeOverride,
    );

  if (!source.aiAllowed) {
    return deterministicFallback('ai_off');
  }
  if (!ai.reader?.projectDrawingAdvisor) {
    return deterministicFallback('ai_off');
  }
  if (source.aiStopped) {
    return deterministicFallback('ai_paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget_exhausted');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectDrawingAdvisor!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.mode === 'deterministic_fallback') {
      if (out.fallbackReason === 'budget_exhausted' || out.fallbackReason === 'ai_off') {
        ticket.refund?.();
      }
      const mappedReason = mapAgentFallbackReason(out.fallbackReason);
      return buildResult(out, 'deterministic_fallback', mappedReason, mappedReason);
    }

    return buildResult(out, 'ai', 'used');
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return deterministicFallback('budget_exhausted');
    }
    console.error(
      '[project-drawing-advisor-ai] drawing advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('provider_unavailable');
  } finally {
    ticket.release();
  }
}
