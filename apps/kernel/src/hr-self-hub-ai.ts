// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 28B S28B-1 (#8929) Ly self-service payslip variance explainer
// (`hr.self_payslip_variance_explain`):
// reads `hr.self.hub.read`, strips ALL names, IDs, certificate_03_ref, and raw VND amounts before
// passing only alias `E1`, `YYYY-MM` labels, direction/percentage bands, driver codes, and readiness
// counts to `@ludy/agent`, runs `explainSelfPayslipVarianceWithLy` under `guardAiMeter` + `withAiScope`,
// records zero-PII audit via `hr.self.hub.ai_audit`, and degrades deterministically when AI is off/killed/over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicSelfPayslipVarianceBrief,
  explainSelfPayslipVarianceWithLy,
  withAiScope,
  type AiMeter,
  type HrSelfPayslipVarianceDeterministicBrief,
  type HrSelfPayslipVariancePromptInput,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrSelfHubAiAuditCommandInput,
  HrSelfHubAiMode,
  HrSelfHubAiStatusResult,
  HrSelfHubReadInput,
  HrSelfHubReadResult,
  HrSelfPayslipVarianceExplainInput,
  HrSelfPayslipVarianceExplainResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrSelfHubAi {
  reader: Partial<Pick<InboxReader, 'hrSelfPayslipVarianceExplain'>> | null;
  budget: DraftBudget;
}

export interface HrSelfHubAiPorts {
  readHub: (input: HrSelfHubReadInput) => Promise<HrSelfHubReadResult>;
  recordAudit: (input: HrSelfHubAiAuditCommandInput) => Promise<unknown>;
  readAiStatus: () => Promise<HrSelfHubAiStatusResult>;
}

export function hrSelfHubAi(
  reader: HrSelfHubAi['reader'],
  budget: DraftBudget,
): HrSelfHubAi {
  return { reader, budget };
}

class HrSelfHubAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrSelfHubAiStoppedError';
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

function addForbiddenMoneyVariants(
  set: Set<string>,
  raw: string | null | undefined,
  allowedCompactHaystack: string,
): void {
  if (!raw) return;
  const trimmed = raw.trim().replace(/^-/, '');
  const intPart = trimmed.split('.')[0] ?? '';
  if (intPart.length < 4 || /^0+$/.test(intPart)) return;
  if (allowedCompactHaystack.includes(intPart)) return;
  set.add(intPart);
  if (trimmed !== intPart && !allowedCompactHaystack.includes(trimmed.replace(/[.,]/g, ''))) {
    set.add(trimmed);
  }
  const groupedDot = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const groupedComma = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (groupedDot !== intPart) set.add(groupedDot);
  if (groupedComma !== intPart) set.add(groupedComma);
}

function collectForbiddenFromHub(hub: HrSelfHubReadResult): string[] {
  const forbidden = new Set<string>();
  const pv = hub.payslipVariance;
  const allowedCompactHaystack = [
    String(hub.taxYear),
    pv?.current?.month ?? '',
    pv?.previous?.month ?? '',
    pv?.netChangePct ?? '',
    pv?.grossChangePct ?? '',
  ]
    .join('|')
    .replace(/[\s.,\-_]/g, '');

  if (pv?.current) {
    forbidden.add(pv.current.lineId);
    forbidden.add(pv.current.runId);
    addForbiddenMoneyVariants(forbidden, pv.current.gross, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.baseWage, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.allowances, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.overtimeAndNight, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.bonusAndRetro, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.employeeInsurance, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.pit, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.deductions, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.expenseReimbursement, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.current.net, allowedCompactHaystack);
  }
  if (pv?.previous) {
    forbidden.add(pv.previous.lineId);
    forbidden.add(pv.previous.runId);
    addForbiddenMoneyVariants(forbidden, pv.previous.gross, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.baseWage, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.allowances, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.overtimeAndNight, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.bonusAndRetro, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.employeeInsurance, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.pit, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.deductions, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.expenseReimbursement, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.previous.net, allowedCompactHaystack);
  }
  if (pv?.deltas) {
    addForbiddenMoneyVariants(forbidden, pv.deltas.gross, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.baseWage, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.allowances, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.overtimeAndNight, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.bonusAndRetro, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.employeeInsurance, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.pit, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.deductions, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.expenseReimbursement, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, pv.deltas.net, allowedCompactHaystack);
  }
  if (hub.pitSummary) {
    if (hub.pitSummary.certificate03Ref && hub.pitSummary.certificate03Ref.trim().length >= 3) {
      forbidden.add(hub.pitSummary.certificate03Ref.trim());
    }
    addForbiddenMoneyVariants(forbidden, hub.pitSummary.grossYtd, allowedCompactHaystack);
    addForbiddenMoneyVariants(
      forbidden,
      hub.pitSummary.employeeInsuranceYtd,
      allowedCompactHaystack,
    );
    addForbiddenMoneyVariants(forbidden, hub.pitSummary.taxableIncomeYtd, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, hub.pitSummary.pitWithheldYtd, allowedCompactHaystack);
    addForbiddenMoneyVariants(forbidden, hub.pitSummary.netYtd, allowedCompactHaystack);
  }
  if (hub.onboardingProfile?.latestOnboarding) {
    forbidden.add(hub.onboardingProfile.latestOnboarding.id);
  }
  return [...forbidden];
}

export async function runHrSelfPayslipVarianceExplainWithLy(
  ai: HrSelfHubAi,
  ports: HrSelfHubAiPorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrSelfPayslipVarianceExplainInput,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions | undefined,
): Promise<HrSelfPayslipVarianceExplainResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới sử dụng được tính năng giải thích biến động phiếu lương',
    );
  }

  const lang = input.lang ?? 'vi';
  const hub = await ports.readHub(
    input.taxYear !== undefined ? { taxYear: input.taxYear } : {},
  );

  if (!hub.linked || !hub.payslipVariance) {
    const unlinkedMsg =
      lang === 'vi'
        ? 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nên chưa có dữ liệu phiếu lương để giải thích.'
        : 'Your account is not linked to an employee profile yet, so no payslip variance data is available.';
    return {
      ai: 'off',
      tainted: true,
      linked: false,
      taxYear: hub.taxYear,
      hasComparison: false,
      currentMonth: null,
      previousMonth: null,
      direction: null,
      netChangePct: null,
      grossChangePct: null,
      drivers: [],
      summary: unlinkedMsg,
      highlights: [],
      nextActions: [],
      deterministicSummary: unlinkedMsg,
    };
  }

  const pv = hub.payslipVariance;
  // Strip ALL names, IDs, certificate_03_ref, and raw VND amounts before calling @ludy/agent.
  const promptInput: HrSelfPayslipVariancePromptInput = {
    language: lang,
    source: {
      alias: 'E1',
      taxYear: hub.taxYear,
      hasComparison: pv.hasComparison,
      currentMonth: pv.current?.month ?? null,
      previousMonth: pv.previous?.month ?? null,
      direction: pv.direction,
      netChangePct: pv.netChangePct,
      grossChangePct: pv.grossChangePct,
      drivers: pv.drivers,
      unconfirmedPayslipCount: pv.unconfirmedCount,
      disputedPayslipCount: pv.disputedCount,
      pendingActionCount: hub.readiness.pendingActionCount,
      readinessScorePct: hub.readiness.scorePct,
    },
  };

  let deterministic: HrSelfPayslipVarianceDeterministicBrief;
  try {
    deterministic = buildDeterministicSelfPayslipVarianceBrief(promptInput);
  } catch {
    deterministic = {
      summary:
        lang === 'vi'
          ? `Không thể tạo tóm tắt tự động biến động phiếu lương cho năm ${hub.taxYear}.`
          : `Unable to generate deterministic payslip variance summary for ${hub.taxYear}.`,
      highlights: [],
      nextActions: [],
      usedAi: false,
    };
  }

  const finish = async (
    aiMode: HrSelfHubAiMode,
    summary: string | null,
    highlights: string[] | null,
    nextActions: string[] | null,
  ): Promise<HrSelfPayslipVarianceExplainResult> => {
    try {
      await ports.recordAudit({
        taxYear: hub.taxYear,
        hasComparison: pv.hasComparison,
        aiMode,
        driverCount: pv.drivers.length,
      });
    } catch (error: unknown) {
      console.error(
        '[hr-self-hub-ai] audit write failed',
        error instanceof Error ? error.message : String(error),
      );
    }

    return {
      ai: aiMode,
      tainted: true,
      linked: true,
      taxYear: hub.taxYear,
      hasComparison: pv.hasComparison,
      currentMonth: pv.current?.month ?? null,
      previousMonth: pv.previous?.month ?? null,
      direction: pv.direction,
      netChangePct: pv.netChangePct,
      grossChangePct: pv.grossChangePct,
      drivers: [...pv.drivers],
      summary: summary ?? deterministic.summary,
      highlights:
        highlights !== null && highlights.length > 0 ? highlights : deterministic.highlights,
      nextActions:
        nextActions !== null && nextActions.length > 0 ? nextActions : deterministic.nextActions,
      deterministicSummary: deterministic.summary,
    };
  };

  try {
    const deterministicOutcome = await explainSelfPayslipVarianceWithLy(promptInput, {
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
  const ask = reader?.hrSelfPayslipVarianceExplain;
  if (input.withAi === false || !reader || !ask) {
    return finish('off', null, null, null);
  }

  const aiStatus = await ports.readAiStatus();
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

  const forbidden = collectForbiddenFromHub(hub);

  try {
    const baseMeter =
      meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: async () => (await ports.readAiStatus()).aiStopped,
      stoppedError: () => new HrSelfHubAiStoppedError(),
      checkStoppedAfterAdmit: true,
      onAdmitRejected: () => ticket.refund?.(),
    });
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(reader, promptInput, { forbidden }),
    );

    if ((await ports.readAiStatus()).aiStopped) {
      throw new HrSelfHubAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.status === 'over_budget') return finish('over_budget', null, null, null);
      if (out.status === 'off') return finish('off', null, null, null);
      return finish('error', null, null, null);
    }

    return finish('used', out.summary, out.highlights, out.nextActions);
  } catch (error: unknown) {
    if (error instanceof HrSelfHubAiStoppedError) {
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
