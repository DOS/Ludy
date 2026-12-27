// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 3 (#12367): Kernel orchestrator for metered @Vy (gm) Weekly Field
// Progress Report & Blocker Escalation Advisor.
// Consumes writer/manager-gated, PII-stripped deterministic site-log advisor source loaded
// inside a read transaction under caller RLS, enforces forbidden/off/paused/budget/busy/cap
// pre-check short-circuits strictly outside any DB transaction before consuming model tokens,
// runs metered Vy generation ('projects.site_log_advisor') under withAiScope, and degrades
// fail-closed to 100% deterministic VI/EN weekly report, client-safe update draft, and
// escalation task proposals. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_SITE_LOG_ADVISOR_AGENT,
  PROJECT_SITE_LOG_ADVISOR_OPERATION,
  PROJECT_SITE_LOG_ADVISOR_PROMPT_LOGS_MAX,
  buildDeterministicProjectSiteLogAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectSiteLogAdvisorAgentInput,
} from '@ludy/agent';
import type {
  ProjectSiteLogAdvisorAiState,
  ProjectSiteLogAdvisorFallbackReason,
  ProjectSiteLogAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectSiteLogAdvisorSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectSiteLogAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectSiteLogAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectSiteLogAdvisorAi(
  reader: ProjectSiteLogAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectSiteLogAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectSiteLogAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectSiteLogAdvisorFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

function fallbackNotice(
  locale: 'vi' | 'en',
  reason: ProjectSiteLogAdvisorFallbackReason,
): string {
  if (locale === 'en') {
    switch (reason) {
      case 'forbidden':
        return 'Showing deterministic weekly field report because AI access is disabled for your role.';
      case 'off':
        return 'Showing deterministic weekly field report because AI is turned off.';
      case 'paused':
        return 'Showing deterministic weekly field report because org AI usage is currently paused.';
      case 'budget':
        return 'Showing deterministic weekly field report because the AI budget limit has been reached.';
      case 'busy':
        return 'Showing deterministic weekly field report because the AI draft rate limit is busy; try again shortly.';
      case 'refused':
        return 'Showing deterministic weekly field report because the AI output did not pass safety verification.';
      case 'unavailable':
        return 'Showing deterministic weekly field report because the AI service is temporarily unavailable.';
    }
  }
  switch (reason) {
    case 'forbidden':
      return 'Đang hiển thị báo cáo hiện trường theo quy tắc vì quyền dùng AI của tài khoản đang tắt.';
    case 'off':
      return 'Đang hiển thị báo cáo hiện trường theo quy tắc vì tính năng AI đang tắt.';
    case 'paused':
      return 'Đang hiển thị báo cáo hiện trường theo quy tắc vì AI của tổ chức đang tạm dừng.';
    case 'budget':
      return 'Đang hiển thị báo cáo hiện trường theo quy tắc vì hạn mức AI đã được sử dụng hết.';
    case 'busy':
      return 'Đang hiển thị báo cáo hiện trường theo quy tắc vì hệ thống AI đang bận; vui lòng thử lại sau ít phút.';
    case 'refused':
      return 'Đang hiển thị báo cáo hiện trường theo quy tắc vì nội dung AI chưa đạt kiểm tra an toàn.';
    case 'unavailable':
      return 'Đang hiển thị báo cáo hiện trường theo quy tắc vì dịch vụ AI tạm thời không khả dụng.';
  }
}

export async function prepareProjectSiteLogAdvisor(
  ai: ProjectSiteLogAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectSiteLogAdvisorSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectSiteLogAdvisorOptions,
): Promise<ProjectSiteLogAdvisorResult> {
  const input: ProjectSiteLogAdvisorAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    windowDays: source.windowDays,
    fromDate: source.fromDate,
    toDate: source.toDate,
    projectName: source.projectName,
    logs: source.logs,
    openTasks: source.openTasks,
    stats: source.stats,
    verifiedFlagCodes: source.verifiedFlagCodes,
    deterministicSummary: source.deterministicSummary,
    deterministicHighlights: source.deterministicHighlights,
    deterministicWorkCompletedSummary: source.deterministicWorkCompletedSummary,
    deterministicWeatherCrewImpact: source.deterministicWeatherCrewImpact,
    deterministicPhotoEvidenceSummary: source.deterministicPhotoEvidenceSummary,
    deterministicClientUpdateDraft: source.deterministicClientUpdateDraft,
    deterministicTaskProposals: source.deterministicTaskProposals,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      workCompletedSummary: string;
      weatherCrewImpact: string;
      photoEvidenceSummary: string;
      clientUpdateDraft: string;
      taskProposals: ProjectSiteLogAdvisorResult['taskProposals'];
      verifiedFlagCodes: ProjectSiteLogAdvisorResult['verifiedFlagCodes'];
    },
    mode: 'ai' | 'deterministic',
    aiState: ProjectSiteLogAdvisorAiState,
    fallbackReason?: ProjectSiteLogAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectSiteLogAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.displayProjectName,
    asOfDate: source.asOfDate,
    windowDays: source.windowDays,
    fromDate: source.fromDate,
    toDate: source.toDate,
    locale,
    mode,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    agent: PROJECT_SITE_LOG_ADVISOR_AGENT,
    operation: PROJECT_SITE_LOG_ADVISOR_OPERATION,
    summary: payload.summary,
    stats: source.stats,
    highlights: payload.highlights,
    workCompletedSummary: payload.workCompletedSummary,
    weatherCrewImpact: payload.weatherCrewImpact,
    photoEvidenceSummary: payload.photoEvidenceSummary,
    clientUpdateDraft: payload.clientUpdateDraft,
    taskProposals: payload.taskProposals,
    verifiedFlagCodes: payload.verifiedFlagCodes,
    notice: noticeOverride ?? (fallbackReason ? fallbackNotice(locale, fallbackReason) : null),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectSiteLogAdvisorFallbackReason,
    noticeOverride?: string,
  ): ProjectSiteLogAdvisorResult =>
    buildResult(
      buildDeterministicProjectSiteLogAdvisor(input),
      'deterministic',
      reason,
      reason,
      noticeOverride,
    );

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectSiteLogAdvisor) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }
  if (source.logs.length > PROJECT_SITE_LOG_ADVISOR_PROMPT_LOGS_MAX) {
    return deterministicFallback(
      'unavailable',
      locale === 'en'
        ? `Showing deterministic weekly field report because this window has more than ${PROJECT_SITE_LOG_ADVISOR_PROMPT_LOGS_MAX} site logs.`
        : `Đang hiển thị báo cáo hiện trường theo quy tắc vì khoảng thời gian này có hơn ${PROJECT_SITE_LOG_ADVISOR_PROMPT_LOGS_MAX} nhật ký công trường.`,
    );
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectSiteLogAdvisor!(input);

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
      '[project-site-log-advisor-ai] site log advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
