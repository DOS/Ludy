// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestration for Wave 40-4 Vy -> HR PDPL-safe operational dispatch (#13968).
// - Verifies human owner/admin readiness via hr.vy_ops.readiness BEFORE taking a DraftBudget ticket
//   or calling any model.
// - Never sends salaries, CCCDs, employee names, or hr_contract text to AI.
// - Runs metered('hr.vy_ops_dispatch', ...) strictly outside DB transactions under DraftBudget + withAiScope,
//   re-checking kill switches after completion, and falls back deterministically when AI is off/busy/budget/failed.
// - Executes hr.vy_ops.dispatch deterministically through Runtime.execute().
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  deterministicHrVyOpsPlanFallback,
  withAiScope,
  type AiMeter,
  type HrVyOpsPlanFacts,
  type HrVyOpsPlanResponse,
  type InboxReader,
} from '@ludy/agent';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  isHrVyOpsCertHorizonBucket,
  vietnamToday,
  type HrVyOpsDispatchResult,
  type HrVyOpsDispatchRpcInput,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter } from './ai-meter.ts';

class HrVyOpsAiStoppedError extends Error {
  constructor() {
    super('AI kill switch stopped HR Vy ops dispatch planning');
    this.name = 'HrVyOpsAiStoppedError';
  }
}

export interface HrVyOpsAi {
  readonly reader: Pick<InboxReader, 'planHrVyOpsDispatch'> | null;
  readonly budget: DraftBudget;
}

export interface RunHrVyOpsDispatchRpcOptions {
  readonly meter?: AiMeter | null | undefined;
}

export function hrVyOpsAi(reader: HrVyOpsAi['reader'], budget: DraftBudget): HrVyOpsAi {
  return { reader, budget };
}

export async function runHrVyOpsDispatchRpc(
  ai: HrVyOpsAi,
  runtime: Pick<Runtime, 'query' | 'execute'>,
  input: HrVyOpsDispatchRpcInput,
  ctx: { actor: Actor; orgId: string },
  options: RunHrVyOpsDispatchRpcOptions = {},
): Promise<HrVyOpsDispatchResult> {
  if (ctx.actor.type === 'agent') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đăng nhập trực tiếp mới được điều phối tác vụ nhân sự',
      { rule: 'member_vy_sealed_closed' },
    );
  }
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được điều phối tác vụ nhân sự');
  }
  if (ctx.actor.mcp) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Kết nối MCP không được phép điều phối tác vụ vận hành nhân sự',
      { rule: 'mcp_sealed_closed' },
    );
  }

  const language = input.language ?? 'vi';
  const todayIso = vietnamToday(new Date());
  const defaultMonth = input.month ?? todayIso.slice(0, 7);

  // Always check active owner/admin role, entity scope, expectedOwnerUserId (403/409), app flag, and kill switch FIRST.
  const readiness = await runtime.query<HrVyOpsReadinessResult>(
    HR_VY_OPS_READINESS_QUERY,
    {
      ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
      ...(input.expectedOwnerUserId !== undefined ? { expectedOwnerUserId: input.expectedOwnerUserId } : {}),
    },
    ctx,
  );

  if (!readiness.appEnabled) {
    throw new DomainError('MODULE_OFF', 404, readiness.actionHintVi);
  }

  const isFreeText = !input.kind;
  let selectedKind = input.kind ?? null;
  let selectedMonth: string | undefined =
    input.month ?? (selectedKind === 'pit_annual_reconcile_pack' ? undefined : defaultMonth);
  let selectedBaselineMonth: string | undefined = input.baselineMonth;
  let selectedHorizon = input.horizonDays ?? 30;
  let selectedJourneyFilter: 'all' | 'onboarding' | 'exit' = input.journeyFilter ?? 'all';
  let rationale: string | null = null;
  let aiState: HrVyOpsDispatchResult['ai'] = 'off';
  let fallback = false;
  let tainted = false;

  if (!selectedKind) {
    const taskText = (input.taskText ?? '').trim();
    if (!taskText) {
      throw new DomainError(
        'INVALID_INPUT',
        400,
        'Vui lòng chọn một gói vận hành nhân sự hoặc nhập yêu cầu ngắn để Vy điều phối',
      );
    }
    const facts: HrVyOpsPlanFacts = {
      taskText,
      language,
      todayIso,
      defaultMonth,
      ...(input.month !== undefined ? { explicitMonth: input.month } : {}),
    };

    if (
      input.horizonDays !== undefined &&
      !isHrVyOpsCertHorizonBucket(input.horizonDays) &&
      deterministicHrVyOpsPlanFallback(facts).kind === 'certificates_and_discipline_compliance_pack'
    ) {
      throw new DomainError(
        'INVALID_INPUT',
        400,
        'Số ngày rà soát chứng chỉ và kỷ luật chỉ hỗ trợ mốc cố định 30, 60 hoặc 90 ngày',
      );
    }

    let planned: HrVyOpsPlanResponse;
    if (!ai.reader || !options.meter || readiness.aiStopped) {
      planned = {
        ai: 'off',
        plan: deterministicHrVyOpsPlanFallback(facts),
        fallback: true,
        tainted: false,
      };
    } else if (readiness.aiBudgetSpent) {
      planned = {
        ai: 'budget',
        plan: deterministicHrVyOpsPlanFallback(facts),
        fallback: true,
        tainted: false,
      };
    } else {
      const ticket = ai.budget.take(ctx.orgId, ctx.actor.userId);
      if (!ticket.allowed) {
        planned = {
          ai: 'failed',
          plan: deterministicHrVyOpsPlanFallback(facts),
          fallback: true,
          tainted: false,
        };
        aiState = 'busy';
      } else {
        let stoppedDuringCall = false;
        let plannerCompleted = false;
        try {
          const callPlanner = () => ai.reader!.planHrVyOpsDispatch(facts);
          planned = options.meter
            ? await withAiScope(
                {
                  orgId: ctx.orgId,
                  meter: guardAiMeter(options.meter, {
                    isStopped: async () => {
                      const live = await runtime.query<HrVyOpsReadinessResult>(
                        HR_VY_OPS_READINESS_QUERY,
                        input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {},
                        ctx,
                      );
                      if (!live.appEnabled || live.aiStopped) {
                        stoppedDuringCall = true;
                        return true;
                      }
                      return false;
                    },
                    stoppedError: () => new HrVyOpsAiStoppedError(),
                    checkStoppedAfterAdmit: true,
                    onAdmitRejected: () => ticket.refund?.(),
                  }),
                },
                callPlanner,
              )
            : await callPlanner();
          plannerCompleted = true;

          if (stoppedDuringCall) {
            ticket.refund?.();
            planned = {
              ai: 'off',
              plan: deterministicHrVyOpsPlanFallback(facts),
              fallback: true,
              tainted: false,
            };
          } else {
            const post = await runtime.query<HrVyOpsReadinessResult>(
              HR_VY_OPS_READINESS_QUERY,
              input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {},
              ctx,
            );
            if (!post.appEnabled || post.aiStopped) {
              ticket.refund?.();
              planned = {
                ai: 'off',
                plan: deterministicHrVyOpsPlanFallback(facts),
                fallback: true,
                tainted: false,
              };
            }
          }
        } catch (error: unknown) {
          if (error instanceof AiMeterMissingError) throw error;
          if (!plannerCompleted) ticket.refund?.();
          if (error instanceof DomainError) throw error;
          if (error instanceof HrVyOpsAiStoppedError || stoppedDuringCall) {
            planned = {
              ai: 'off',
              plan: deterministicHrVyOpsPlanFallback(facts),
              fallback: true,
              tainted: false,
            };
          } else if (error instanceof AiBudgetExhaustedError) {
            planned = {
              ai: 'budget',
              plan: deterministicHrVyOpsPlanFallback(facts),
              fallback: true,
              tainted: false,
            };
          } else {
            planned = {
              ai: 'failed',
              plan: deterministicHrVyOpsPlanFallback(facts),
              fallback: true,
              tainted: false,
            };
          }
        } finally {
          ticket.release();
        }
      }
    }

    if (!planned.plan.kind) {
      throw new DomainError('HR_VY_OPS_NO_MATCH', 422, planned.plan.rationale);
    }

    selectedKind = planned.plan.kind;
    selectedMonth =
      input.month ??
      planned.plan.month ??
      (selectedKind === 'pit_annual_reconcile_pack' ? undefined : defaultMonth);
    const planBaseline =
      selectedKind === 'payroll_variance_review_pack' &&
      (input.month === undefined || planned.plan.month === input.month)
        ? (planned.plan.baselineMonth ?? undefined)
        : undefined;
    selectedBaselineMonth = input.baselineMonth ?? planBaseline;
    selectedHorizon = input.horizonDays ?? planned.plan.horizonDays;
    selectedJourneyFilter = input.journeyFilter ?? planned.plan.journeyFilter;
    const periodOverridden =
      (input.month !== undefined &&
        planned.plan.month !== null &&
        input.month !== planned.plan.month) ||
      (input.baselineMonth !== undefined &&
        input.baselineMonth !== (planned.plan.baselineMonth ?? undefined));
    rationale = periodOverridden ? null : planned.plan.rationale;
    if (aiState !== 'busy') aiState = planned.ai;
    fallback = planned.fallback;
    tainted = planned.tainted;
  }

  if (
    selectedKind === 'certificates_and_discipline_compliance_pack' &&
    !isHrVyOpsCertHorizonBucket(selectedHorizon)
  ) {
    throw new DomainError(
      'INVALID_INPUT',
      400,
      'Số ngày rà soát chứng chỉ và kỷ luật chỉ hỗ trợ mốc cố định 30, 60 hoặc 90 ngày',
    );
  }

  // Free-text prompts are always marked taintedAiInput: true so AI-used vs fallback retries
  // hash identically in Runtime.execute() and never fail with IDEMPOTENCY_MISMATCH (422).
  const commandTainted = isFreeText ? true : tainted;
  const result = await runtime.execute<HrVyOpsDispatchResult>(
    HR_VY_OPS_DISPATCH_COMMAND,
    {
      kind: selectedKind,
      ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
      ...(selectedMonth !== undefined ? { month: selectedMonth } : {}),
      ...(selectedBaselineMonth !== undefined ? { baselineMonth: selectedBaselineMonth } : {}),
      horizonDays: selectedHorizon,
      journeyFilter: selectedJourneyFilter,
      stageTasks: input.stageTasks ?? false,
      language,
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.expectedOwnerUserId !== undefined ? { expectedOwnerUserId: input.expectedOwnerUserId } : {}),
      taintedAiInput: commandTainted,
    },
    input.idempotencyKey ? { ...ctx, idempotencyKey: input.idempotencyKey } : ctx,
  );

  return {
    ...result,
    rationale,
    ai: aiState,
    fallback,
    tainted: result.tainted || commandTainted,
  };
}
