// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 3 (#12977): Kernel orchestrator for metered @Vy (gm)
// Equipment Overdue, Utilization & Idle Rental Cost Advisor.
// Consumes PII-stripped deterministic equipment source loaded inside a read transaction
// under caller RLS (with non-manager rental burn redacted to []), enforces off/paused/
// budget/busy pre-check short-circuits strictly outside any DB transaction before
// consuming model tokens, prioritizes finding-referenced checkouts and assets within
// prompt caps, runs metered Vy generation ('projects.equipment_advisor') under
// withAiScope, and degrades fail-closed to 100% deterministic VI/EN verdict, findings,
// checklist draft, and allowlisted non-destructive proposals. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_EQUIPMENT_ADVISOR_AGENT,
  PROJECT_EQUIPMENT_ADVISOR_OPERATION,
  PROJECT_EQUIPMENT_ADVISOR_PROMPT_ASSETS_CAP,
  PROJECT_EQUIPMENT_ADVISOR_PROMPT_CHECKOUTS_CAP,
  buildDeterministicProjectEquipmentAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectEquipmentAdvisorAgentInput,
} from '@ludy/agent';
import type {
  ProjectEquipmentAdvisorAiState,
  ProjectEquipmentAdvisorFallbackReason,
  ProjectEquipmentAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectEquipmentAdvisorSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectEquipmentAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectEquipmentAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectEquipmentAdvisorAi(
  reader: ProjectEquipmentAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectEquipmentAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectEquipmentAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'ai_off' | 'budget_exhausted' | 'provider_refused' | 'provider_unavailable' | undefined,
): ProjectEquipmentAdvisorFallbackReason {
  if (reason === 'budget_exhausted') return 'budget_exhausted';
  if (reason === 'ai_off') return 'ai_off';
  if (reason === 'provider_refused') return 'provider_refused';
  return 'provider_unavailable';
}

function fallbackNotice(
  locale: 'vi' | 'en',
  reason: ProjectEquipmentAdvisorFallbackReason,
): string {
  if (locale === 'en') {
    switch (reason) {
      case 'ai_off':
        return 'Showing rule-based equipment utilization review because AI is turned off or disabled for this role.';
      case 'ai_paused':
        return 'Showing rule-based equipment utilization review because org AI usage is currently paused.';
      case 'budget_exhausted':
        return 'Showing rule-based equipment utilization review because the AI budget limit has been reached.';
      case 'busy':
        return 'Showing rule-based equipment utilization review because the AI draft rate limit is busy; try again shortly.';
      case 'provider_refused':
        return 'Showing rule-based equipment utilization review because the AI output did not pass safety verification.';
      case 'provider_unavailable':
        return 'Showing rule-based equipment utilization review because the AI service is temporarily unavailable.';
    }
  }
  switch (reason) {
    case 'ai_off':
      return 'Đang hiển thị kết quả rà soát thiết bị theo quy tắc vì tính năng AI đang tắt hoặc không bật cho vai trò này.';
    case 'ai_paused':
      return 'Đang hiển thị kết quả rà soát thiết bị theo quy tắc vì AI của tổ chức đang tạm dừng.';
    case 'budget_exhausted':
      return 'Đang hiển thị kết quả rà soát thiết bị theo quy tắc vì hạn mức AI đã được sử dụng hết.';
    case 'busy':
      return 'Đang hiển thị kết quả rà soát thiết bị theo quy tắc vì hệ thống AI đang bận; vui lòng thử lại sau ít phút.';
    case 'provider_refused':
      return 'Đang hiển thị kết quả rà soát thiết bị theo quy tắc vì nội dung AI chưa đạt kiểm tra an toàn.';
    case 'provider_unavailable':
      return 'Đang hiển thị kết quả rà soát thiết bị theo quy tắc vì dịch vụ AI tạm thời không khả dụng.';
  }
}

export async function prepareProjectEquipmentAdvisor(
  ai: ProjectEquipmentAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectEquipmentAdvisorSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectEquipmentAdvisorOptions,
): Promise<ProjectEquipmentAdvisorResult> {
  // Prioritize critical-finding targets in exact deterministicFindings order so required verifier targets
  // are never dropped by prompt truncation caps, then other finding/proposal targets, then remaining rows.
  const criticalCheckoutOrder = new Map<string, number>();
  const criticalAssetOrder = new Map<string, number>();
  const referencedCheckoutOrder = new Map<string, number>();
  const referencedAssetOrder = new Map<string, number>();
  source.deterministicFindings.forEach((f, idx) => {
    if (f.checkoutId) {
      if (!referencedCheckoutOrder.has(f.checkoutId)) referencedCheckoutOrder.set(f.checkoutId, idx);
      if (f.severity === 'critical' && !criticalCheckoutOrder.has(f.checkoutId)) {
        criticalCheckoutOrder.set(f.checkoutId, idx);
      }
    }
    if (f.assetId) {
      if (!referencedAssetOrder.has(f.assetId)) referencedAssetOrder.set(f.assetId, idx);
      if (f.severity === 'critical' && !criticalAssetOrder.has(f.assetId)) {
        criticalAssetOrder.set(f.assetId, idx);
      }
    }
  });
  const proposalBaseOffset = source.deterministicFindings.length;
  source.deterministicProposals.forEach((p, idx) => {
    if (p.checkoutId && !referencedCheckoutOrder.has(p.checkoutId)) {
      referencedCheckoutOrder.set(p.checkoutId, proposalBaseOffset + idx);
    }
    if (p.assetId && !referencedAssetOrder.has(p.assetId)) {
      referencedAssetOrder.set(p.assetId, proposalBaseOffset + idx);
    }
  });

  const priorityRank = (
    id: string,
    criticalOrder: Map<string, number>,
    referencedOrder: Map<string, number>,
  ): [number, number] => {
    const critIdx = criticalOrder.get(id);
    if (critIdx !== undefined) return [0, critIdx];
    const refIdx = referencedOrder.get(id);
    if (refIdx !== undefined) return [1, refIdx];
    return [2, Number.MAX_SAFE_INTEGER];
  };

  const promptCheckouts = [...source.checkouts]
    .sort((a, b) => {
      const [aTier, aOrd] = priorityRank(a.id, criticalCheckoutOrder, referencedCheckoutOrder);
      const [bTier, bOrd] = priorityRank(b.id, criticalCheckoutOrder, referencedCheckoutOrder);
      return aTier - bTier || aOrd - bOrd;
    })
    .slice(0, PROJECT_EQUIPMENT_ADVISOR_PROMPT_CHECKOUTS_CAP);

  const promptAssets = [...source.assets]
    .sort((a, b) => {
      const [aTier, aOrd] = priorityRank(a.id, criticalAssetOrder, referencedAssetOrder);
      const [bTier, bOrd] = priorityRank(b.id, criticalAssetOrder, referencedAssetOrder);
      return aTier - bTier || aOrd - bOrd;
    })
    .slice(0, PROJECT_EQUIPMENT_ADVISOR_PROMPT_ASSETS_CAP);

  const input: ProjectEquipmentAdvisorAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    verdict: source.verdict,
    checkouts: promptCheckouts,
    assets: promptAssets,
    stats: source.stats,
    verifiedCategories: source.verifiedCategories,
    deterministicSummary: source.deterministicSummary,
    deterministicHighlights: source.deterministicHighlights,
    deterministicFindings: source.deterministicFindings,
    deterministicAuditChecklist: source.deterministicAuditChecklist,
    deterministicProposals: source.deterministicProposals,
    notesEnabled: source.notesEnabled,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      findings: ProjectEquipmentAdvisorResult['findings'];
      auditChecklistDraft: string;
      proposals: ProjectEquipmentAdvisorResult['proposals'];
      verifiedCategories: ProjectEquipmentAdvisorResult['verifiedCategories'];
    },
    mode: 'ai' | 'deterministic_fallback',
    aiState: ProjectEquipmentAdvisorAiState,
    fallbackReason?: ProjectEquipmentAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectEquipmentAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.displayProjectName,
    checkoutId: source.checkoutId,
    assetId: source.assetId,
    asOfDate: source.asOfDate,
    locale,
    mode,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    agent: PROJECT_EQUIPMENT_ADVISOR_AGENT,
    operation: PROJECT_EQUIPMENT_ADVISOR_OPERATION,
    verdict: source.verdict,
    summary: payload.summary,
    stats: source.stats,
    highlights: payload.highlights,
    findings: payload.findings,
    auditChecklistDraft: payload.auditChecklistDraft,
    proposals: payload.proposals,
    verifiedCategories: payload.verifiedCategories,
    notice: noticeOverride ?? (fallbackReason ? fallbackNotice(locale, fallbackReason) : null),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectEquipmentAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectEquipmentAdvisorResult =>
    buildResult(
      buildDeterministicProjectEquipmentAdvisor(input),
      'deterministic_fallback',
      reason,
      reason,
      noticeOverride,
    );

  if (!source.aiAllowed) {
    return deterministicFallback('ai_off');
  }
  if (!ai.reader?.projectEquipmentAdvisor) {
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

  const runReader = () => ai.reader!.projectEquipmentAdvisor!(input);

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
      '[project-equipment-advisor-ai] equipment advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('provider_unavailable');
  } finally {
    ticket.release();
  }
}
