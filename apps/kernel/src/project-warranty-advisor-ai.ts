// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 37C Slice 3 (#11969): Kernel orchestrator for metered @Vy (gm) Warranty
// Coverage, Dispatch & Out-of-Warranty Quote Advisor.
// Consumes manager-gated, PII-stripped deterministic warranty advisor source loaded inside
// a read transaction under caller RLS, enforces forbidden/off/paused/budget/busy pre-check
// short-circuits strictly outside any DB transaction before consuming model tokens, runs
// metered Vy generation ('projects.warranty_advisor') under withAiScope, and degrades
// fail-closed to 100% deterministic VI/EN coverage, dispatch, client reply, and quote output.
// Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_WARRANTY_ADVISOR_AGENT,
  PROJECT_WARRANTY_ADVISOR_OPERATION,
  buildDeterministicProjectWarrantyAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectWarrantyAdvisorAgentInput,
} from '@ludy/agent';
import type {
  ProjectWarrantyAdvisorAiState,
  ProjectWarrantyAdvisorFallbackReason,
  ProjectWarrantyAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectWarrantyAdvisorSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectWarrantyAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectWarrantyAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectWarrantyAdvisorAi(
  reader: ProjectWarrantyAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectWarrantyAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectWarrantyAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectWarrantyAdvisorFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

function fallbackNotice(
  locale: 'vi' | 'en',
  reason: ProjectWarrantyAdvisorFallbackReason,
): string {
  if (locale === 'en') {
    switch (reason) {
      case 'forbidden':
        return 'Showing deterministic warranty rules because Vy AI access is disabled for your role.';
      case 'off':
        return 'Showing deterministic warranty rules because AI is turned off.';
      case 'paused':
        return 'Showing deterministic warranty rules because org AI usage is currently paused.';
      case 'budget':
        return 'Showing deterministic warranty rules because the AI budget limit has been reached.';
      case 'busy':
        return 'Showing deterministic warranty rules because the AI draft rate limit is busy; try again shortly.';
      case 'refused':
        return 'Showing deterministic warranty rules because the AI output did not pass safety verification.';
      case 'unavailable':
        return 'Showing deterministic warranty rules because the AI service is temporarily unavailable.';
    }
  }
  switch (reason) {
    case 'forbidden':
      return 'Đang hiển thị kết quả đối chiếu quy tắc vì quyền dùng AI của tài khoản đang tắt.';
    case 'off':
      return 'Đang hiển thị kết quả đối chiếu quy tắc vì tính năng AI đang tắt.';
    case 'paused':
      return 'Đang hiển thị kết quả đối chiếu quy tắc vì AI của tổ chức đang tạm dừng.';
    case 'budget':
      return 'Đang hiển thị kết quả đối chiếu quy tắc vì hạn mức AI đã được sử dụng hết.';
    case 'busy':
      return 'Đang hiển thị kết quả đối chiếu quy tắc vì hệ thống AI đang bận; vui lòng thử lại sau ít phút.';
    case 'refused':
      return 'Đang hiển thị kết quả đối chiếu quy tắc vì nội dung AI chưa đạt kiểm tra an toàn.';
    case 'unavailable':
      return 'Đang hiển thị kết quả đối chiếu quy tắc vì dịch vụ AI tạm thời không khả dụng.';
  }
}

export async function prepareProjectWarrantyAdvisor(
  ai: ProjectWarrantyAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectWarrantyAdvisorSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectWarrantyAdvisorOptions,
): Promise<ProjectWarrantyAdvisorResult> {
  const input: ProjectWarrantyAdvisorAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    currency: source.currency,
    hourlyRate: source.hourlyRate,
    snag: source.snag,
    warranties: source.warranties,
    candidates: source.candidates,
    verifiedFlagCodes: source.verifiedFlagCodes,
    deterministicCoverageVerdict: source.deterministicCoverageVerdict,
    deterministicMatchedWarrantyId: source.deterministicMatchedWarrantyId,
    deterministicMatchedWarrantyCode: source.deterministicMatchedWarrantyCode,
    deterministicCoverageRationale: source.deterministicCoverageRationale,
    deterministicDispatchRecommendations: source.deterministicDispatchRecommendations,
    deterministicClientReplyDraft: source.deterministicClientReplyDraft,
    deterministicOutOfWarrantyQuoteLines: source.deterministicOutOfWarrantyQuoteLines,
    deterministicHighlights: source.deterministicHighlights,
  };

  const buildResult = (
    payload: {
      coverageVerdict: ProjectWarrantyAdvisorResult['coverageVerdict'];
      coverageRationale: string;
      matchedWarrantyId: string | null;
      matchedWarrantyCode: string | null;
      dispatchRecommendations: ProjectWarrantyAdvisorResult['dispatchRecommendations'];
      clientReplyDraft: string;
      outOfWarrantyQuoteLines: ProjectWarrantyAdvisorResult['outOfWarrantyQuoteLines'];
      verifiedFlagCodes: ProjectWarrantyAdvisorResult['verifiedFlagCodes'];
      highlights: string[];
    },
    mode: 'ai' | 'deterministic',
    aiState: ProjectWarrantyAdvisorAiState,
    fallbackReason?: ProjectWarrantyAdvisorFallbackReason,
  ): ProjectWarrantyAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.projectName,
    snagId: source.snag.id,
    snagCode: source.snag.code,
    asOfDate: source.asOfDate,
    locale,
    mode,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    agent: PROJECT_WARRANTY_ADVISOR_AGENT,
    operation: PROJECT_WARRANTY_ADVISOR_OPERATION,
    coverageVerdict: payload.coverageVerdict,
    coverageRationale: payload.coverageRationale,
    matchedWarrantyId: payload.matchedWarrantyId,
    matchedWarrantyCode: payload.matchedWarrantyCode,
    dispatchRecommendations: payload.dispatchRecommendations.map((rec) => {
      const displayLabel = source.displayLabelsByTargetId[rec.targetId];
      const vendorName =
        rec.kind === 'subcontractor' ? source.vendorNamesByTargetId[rec.targetId] : undefined;
      return {
        ...rec,
        ...(displayLabel ? { label: displayLabel } : {}),
        ...(vendorName ? { vendorName } : {}),
      };
    }),
    clientReplyDraft: payload.clientReplyDraft,
    outOfWarrantyQuoteLines: payload.outOfWarrantyQuoteLines,
    currency: source.currency,
    verifiedFlagCodes: payload.verifiedFlagCodes,
    highlights: payload.highlights,
    notice: fallbackReason ? fallbackNotice(locale, fallbackReason) : null,
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectWarrantyAdvisorFallbackReason,
  ): ProjectWarrantyAdvisorResult =>
    buildResult(buildDeterministicProjectWarrantyAdvisor(input), 'deterministic', reason, reason);

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectWarrantyAdvisor) {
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

  const runReader = () => ai.reader!.projectWarrantyAdvisor!(input);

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
      '[project-warranty-advisor-ai] warranty advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
