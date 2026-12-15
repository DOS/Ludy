// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 29 S29-1 (#9076) Ly L1 Team Manager Coverage Advisor
// (`hr.team_manager_coverage_advise`):
// executes `hr.team.manager_console.read`, strips ALL UUIDs, department names, employee names,
// employee codes, delegator names, free-text request summaries, and salaries before passing ONLY
// anonymized D1..D14 coverage buckets, M1..Mk OT utilization aliases, and aggregate L1 queue counts
// to `@ludy/agent`, runs `adviseTeamManagerCoverageWithLy` under `guardAiMeter` + `withAiScope`,
// records zero-PII audit via `hr.team.manager_console.ai_audit`, and degrades deterministically when
// AI is off/killed/over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  adviseTeamManagerCoverageWithLy,
  buildDeterministicTeamManagerCoverageBrief,
  withAiScope,
  type AiMeter,
  type HrTeamManagerCoverageDeterministicBrief,
  type HrTeamManagerCoveragePromptInput,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrTeamManagerConsoleAiAuditCommandInput,
  HrTeamManagerConsoleAiStatusInput,
  HrTeamManagerConsoleAiStatusResult,
  HrTeamManagerConsoleReadInput,
  HrTeamManagerConsoleResult,
  HrTeamManagerCoverageAdviseInput,
  HrTeamManagerCoverageAdviseResult,
  HrTeamManagerAiMode,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrTeamManagerConsoleAi {
  reader: Partial<Pick<InboxReader, 'hrTeamManagerCoverageAdvise'>> | null;
  budget: DraftBudget;
}

export interface HrTeamManagerConsoleAiPorts {
  readConsole: (input: HrTeamManagerConsoleReadInput) => Promise<HrTeamManagerConsoleResult>;
  recordAudit: (input: HrTeamManagerConsoleAiAuditCommandInput) => Promise<unknown>;
  readAiStatus: (
    input: HrTeamManagerConsoleAiStatusInput,
  ) => Promise<HrTeamManagerConsoleAiStatusResult>;
}

export function hrTeamManagerConsoleAi(
  reader: HrTeamManagerConsoleAi['reader'],
  budget: DraftBudget,
): HrTeamManagerConsoleAi {
  return { reader, budget };
}

class HrTeamManagerConsoleAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrTeamManagerConsoleAiStoppedError';
  }
}

function isRateLimitError(error: unknown): boolean {
  return (
    (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as { status?: unknown }).status === 429 ||
        (error as { statusCode?: unknown }).statusCode === 429 ||
        (error as { code?: unknown }).code === 'RATE_LIMITED'))
  );
}

function addForbiddenString(
  set: Set<string>,
  raw: string | null | undefined,
  allowedCompactHaystack: string,
): void {
  if (!raw) return;
  const trimmed = raw.trim();
  if (trimmed.length < 3) return;
  const compact = trimmed.replace(/[\s.,\-_]/g, '');
  if (allowedCompactHaystack.includes(compact)) return;
  set.add(trimmed);
}

function collectForbiddenFromConsole(consoleData: HrTeamManagerConsoleResult): string[] {
  const forbidden = new Set<string>();
  const [y, m, d] = consoleData.asOfDate.split('-');
  const allowedCompactHaystack = [
    consoleData.asOfDate,
    `${y ?? ''}${m ?? ''}${d ?? ''}`,
    ...consoleData.coverageStrip.map((day) => day.dayAlias),
  ].join('|');

  if (consoleData.selectedDepartmentId) {
    forbidden.add(consoleData.selectedDepartmentId);
  }
  for (const dept of consoleData.departments) {
    forbidden.add(dept.id);
    forbidden.add(dept.legalEntityId);
    addForbiddenString(forbidden, dept.name, allowedCompactHaystack);
    if (dept.delegatorUserId) forbidden.add(dept.delegatorUserId);
    addForbiddenString(forbidden, dept.delegatorName, allowedCompactHaystack);
  }
  for (const item of consoleData.pendingQueue) {
    forbidden.add(item.id);
    forbidden.add(item.employeeId);
    forbidden.add(item.departmentId);
    addForbiddenString(forbidden, item.employeeCode, allowedCompactHaystack);
    addForbiddenString(forbidden, item.departmentName, allowedCompactHaystack);
    addForbiddenString(forbidden, item.delegatorName, allowedCompactHaystack);
    for (const part of item.employeeName.split('->')) {
      addForbiddenString(forbidden, part, allowedCompactHaystack);
    }
  }
  for (const watch of consoleData.otCapWatch) {
    forbidden.add(watch.employeeId);
    forbidden.add(watch.departmentId);
    addForbiddenString(forbidden, watch.employeeName, allowedCompactHaystack);
    addForbiddenString(forbidden, watch.employeeCode, allowedCompactHaystack);
    addForbiddenString(forbidden, watch.departmentName, allowedCompactHaystack);
  }
  return [...forbidden];
}

export async function runHrTeamManagerCoverageAdviseWithLy(
  ai: HrTeamManagerConsoleAi,
  ports: HrTeamManagerConsoleAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrTeamManagerCoverageAdviseInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions | undefined,
): Promise<HrTeamManagerCoverageAdviseResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ quản lý hoặc người được ủy quyền đã đăng nhập mới sử dụng được cố vấn độ phủ nhóm',
    );
  }

  const lang = input.lang ?? 'vi';
  const consoleData = await ports.readConsole({
    ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
    ...(input.asOfDate !== undefined ? { asOfDate: input.asOfDate } : {}),
  });

  if (!consoleData.managesTeam) {
    const noTeamMsg =
      lang === 'vi'
        ? 'Bạn hiện chưa quản lý hoặc chưa được ủy quyền duyệt cấp 1 cho bộ phận nào.'
        : 'You do not currently manage any department or hold an active L1 approval delegation.';
    return {
      ai: 'off',
      tainted: true,
      managesTeam: false,
      asOfDate: consoleData.asOfDate,
      selectedDepartmentId: null,
      summary: noTeamMsg,
      highlights: [],
      nextActions: [],
      deterministicSummary: noTeamMsg,
    };
  }

  const scopedDepts =
    consoleData.selectedDepartmentId !== null
      ? consoleData.departments.filter((d) => d.id === consoleData.selectedDepartmentId)
      : consoleData.departments;

  // Strip ALL UUIDs, department names, employee names/codes, delegator names, and request summaries.
  const promptInput: HrTeamManagerCoveragePromptInput = {
    language: lang,
    source: {
      asOfDate: consoleData.asOfDate,
      departmentCount: scopedDepts.length,
      delegatedDepartmentCount: scopedDepts.filter((d) => d.viaDelegation).length,
      pendingCount: consoleData.kpis.pendingCount,
      cleanBatchEligibleCount: consoleData.kpis.cleanBatchEligibleCount,
      selfBlockedCount: consoleData.pendingQueue.filter((i) => i.isSelfBlocked).length,
      overlapFlaggedCount: consoleData.pendingQueue.filter((i) => i.hasCoverageOverlap).length,
      otCapFlaggedCount: consoleData.pendingQueue.filter((i) => i.exceedsOtCap).length,
      byKind: {
        leaveRequestCount: consoleData.pendingQueue.filter((i) => i.kind === 'leave_request')
          .length,
        overtimeRequestCount: consoleData.pendingQueue.filter(
          (i) => i.kind === 'overtime_request',
        ).length,
        attendanceCorrectionCount: consoleData.pendingQueue.filter(
          (i) => i.kind === 'attendance_correction',
        ).length,
        shiftSwapCount: consoleData.pendingQueue.filter((i) => i.kind === 'shift_swap').length,
      },
      highRiskDaysCount: consoleData.kpis.highRiskDaysCount,
      watchDaysCount: consoleData.kpis.watchDaysCount,
      otCapWatchCount: consoleData.kpis.otCapWatchCount,
      otCapExceededCount: consoleData.otCapWatch.filter((w) => w.status === 'exceeded').length,
      coverageDays: consoleData.coverageStrip.map((day) => ({
        dayAlias: day.dayAlias,
        activeHeadcount: day.activeHeadcount,
        approvedAbsenceCount: day.approvedAbsenceCount,
        pendingLeaveCount: day.pendingLeaveCount,
        coveragePct: day.coveragePct,
        projectedCoveragePct: day.projectedCoveragePct,
        riskLevel: day.riskLevel,
      })),
      otWatchAliases: consoleData.otCapWatch.slice(0, 30).map((watch, idx) => ({
        memberAlias: `M${idx + 1}`,
        utilizationPct: watch.utilizationPct,
        status: watch.status,
      })),
    },
  };

  let deterministic: HrTeamManagerCoverageDeterministicBrief;
  try {
    deterministic = buildDeterministicTeamManagerCoverageBrief(promptInput);
  } catch {
    deterministic = {
      summary:
        lang === 'vi'
          ? `Không thể tạo tóm tắt tự động độ phủ nhóm tính từ ${consoleData.asOfDate}.`
          : `Unable to generate deterministic team coverage summary as of ${consoleData.asOfDate}.`,
      highlights: [],
      nextActions: [],
      usedAi: false,
    };
  }

  const finish = async (
    aiMode: HrTeamManagerAiMode,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrTeamManagerCoverageAdviseResult> => {
    try {
      await ports.recordAudit({
        asOfDate: consoleData.asOfDate,
        departmentCount: scopedDepts.length,
        pendingCount: consoleData.kpis.pendingCount,
        highRiskDaysCount: consoleData.kpis.highRiskDaysCount,
        otCapWatchCount: consoleData.kpis.otCapWatchCount,
        aiMode,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-team-manager-console-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiMode,
      tainted: true,
      managesTeam: true,
      asOfDate: consoleData.asOfDate,
      selectedDepartmentId: consoleData.selectedDepartmentId,
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
    };
  };

  try {
    const deterministicOutcome = await adviseTeamManagerCoverageWithLy(promptInput, {
      aiEnabled: false,
    });
    deterministic = deterministicOutcome.deterministic;
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) {
      return finish('error', null, null, null);
    }
    throw error;
  }

  const reader = ai.reader;
  const ask = reader?.hrTeamManagerCoverageAdvise;
  if (input.withAi === false || !reader || !ask) {
    return finish('off', null, null, null);
  }

  const statusInput: HrTeamManagerConsoleAiStatusInput =
    consoleData.selectedDepartmentId !== null
      ? { departmentId: consoleData.selectedDepartmentId }
      : {};
  const aiStatus = await ports.readAiStatus(statusInput);
  if (aiStatus.aiStopped) {
    return finish('off', null, null, null);
  }
  if (aiStatus.aiBudgetSpent) {
    return finish('over_budget', null, null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('over_budget', null, null, null);
  }

  const forbidden = collectForbiddenFromConsole(consoleData);

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: async () => (await ports.readAiStatus(statusInput)).aiStopped,
      stoppedError: () => new HrTeamManagerConsoleAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, promptInput, { forbidden }),
    );

    if ((await ports.readAiStatus(statusInput)).aiStopped) {
      throw new HrTeamManagerConsoleAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrTeamManagerConsoleAiStoppedError) {
      return finish('off', null, null, null);
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('error', null, null, null);
    }
    if (
      error instanceof AiBudgetExhaustedError ||
      (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED')
    ) {
      return finish('over_budget', null, null, null);
    }
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (
      error instanceof DomainError &&
      (error.status === 401 || error.status === 403 || error.status === 404)
    ) {
      throw error;
    }
    if (isRateLimitError(error)) {
      return finish('error', null, null, null);
    }
    return finish('error', null, null, null);
  } finally {
    ticket.release();
  }
}
