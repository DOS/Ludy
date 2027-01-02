// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestration for Wave 41-2 Vy -> eSign non-confidential operational dispatch (#14017).
// - Verifies whole-org human owner/admin readiness via sign.vy_ops.readiness BEFORE taking a DraftBudget ticket
//   or calling any model.
// - Never sends envelope titles, IDs, signer names/emails/phones, amounts, hr_contract, or meeting_minutes to AI.
// - Runs metered('sign.vy_ops_dispatch', ...) strictly outside DB transactions under DraftBudget + withAiScope,
//   re-checking kill switches after completion, and falls back deterministically when AI is off/busy/budget/failed.
// - Executes sign.vy_ops.dispatch deterministically through Runtime.execute().
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  deterministicSignVyOpsPlanFallback,
  hasSingleSignVyOpsTopic,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type SignVyOpsPlanFacts,
  type SignVyOpsPlanResponse,
} from '@ludy/agent';
import {
  SIGN_VY_OPS_DISPATCH_COMMAND,
  SIGN_VY_OPS_READINESS_QUERY,
  vietnamToday,
  type SignVyOpsDispatchResult,
  type SignVyOpsDispatchRpcInput,
  type SignVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter } from './ai-meter.ts';

class SignVyOpsAiStoppedError extends Error {
  constructor() {
    super('AI kill switch stopped eSign Vy ops dispatch planning');
    this.name = 'SignVyOpsAiStoppedError';
  }
}

export interface SignVyOpsAi {
  readonly reader: Pick<InboxReader, 'planSignVyOpsDispatch'> | null;
  readonly budget: DraftBudget;
}

export interface RunSignVyOpsDispatchRpcOptions {
  readonly meter?: AiMeter | null | undefined;
}

export function signVyOpsAi(reader: SignVyOpsAi['reader'], budget: DraftBudget): SignVyOpsAi {
  return { reader, budget };
}

export async function runSignVyOpsDispatchRpc(
  ai: SignVyOpsAi,
  runtime: Pick<Runtime, 'query' | 'execute'>,
  input: SignVyOpsDispatchRpcInput,
  ctx: { actor: Actor; orgId: string },
  options: RunSignVyOpsDispatchRpcOptions = {},
): Promise<SignVyOpsDispatchResult> {
  if (ctx.actor.type === 'agent') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đăng nhập trực tiếp mới được điều phối tác vụ ký kết',
      { rule: 'member_vy_sealed_closed' },
    );
  }
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được điều phối tác vụ ký kết');
  }
  if (ctx.actor.mcp) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Kết nối MCP không được phép điều phối tác vụ vận hành ký kết',
      { rule: 'mcp_sealed_closed' },
    );
  }

  const language = input.language ?? 'vi';
  const todayIso = vietnamToday(new Date());

  // Always check active whole-org owner/admin role, expectedOwnerUserId (403/409), app flag, and kill switch FIRST.
  const readiness = await runtime.query<SignVyOpsReadinessResult>(
    SIGN_VY_OPS_READINESS_QUERY,
    input.expectedOwnerUserId !== undefined ? { expectedOwnerUserId: input.expectedOwnerUserId } : {},
    ctx,
  );

  if (!readiness.appEnabled) {
    throw new DomainError('MODULE_OFF', 404, readiness.actionHintVi);
  }

  let selectedKind = input.kind ?? null;
  let selectedWindowDays: 30 | 90 =
    input.windowDays ?? (selectedKind === 'dossier_readiness_and_playbook_pack' ? 90 : 30);
  let selectedHorizonDays = input.horizonDays ?? 30;
  let rationale: string | null = null;
  let aiState: SignVyOpsDispatchResult['ai'] = 'off';
  let fallback = false;
  let tainted = false;

  if (!selectedKind) {
    const taskText = (input.taskText ?? '').trim();
    if (!taskText) {
      throw new DomainError(
        'INVALID_INPUT',
        400,
        'Vui lòng chọn một gói vận hành ký kết hoặc nhập yêu cầu ngắn để Vy điều phối',
      );
    }

    const facts: SignVyOpsPlanFacts = {
      taskText,
      language,
      todayIso,
    };

    let planned: SignVyOpsPlanResponse;
    if (!ai.reader || !options.meter || readiness.aiStopped || !hasSingleSignVyOpsTopic(taskText)) {
      planned = {
        ai: 'off',
        plan: deterministicSignVyOpsPlanFallback(facts),
        fallback: true,
        tainted: false,
      };
    } else if (readiness.aiBudgetSpent) {
      planned = {
        ai: 'budget',
        plan: deterministicSignVyOpsPlanFallback(facts),
        fallback: true,
        tainted: false,
      };
    } else {
      const ticket = ai.budget.take(ctx.orgId, ctx.actor.userId);
      if (!ticket.allowed) {
        planned = {
          ai: 'failed',
          plan: deterministicSignVyOpsPlanFallback(facts),
          fallback: true,
          tainted: false,
        };
        aiState = 'busy';
      } else {
        let stoppedDuringCall = false;
        try {
          const callPlanner = () => ai.reader!.planSignVyOpsDispatch(facts);
          planned = await withAiScope(
            {
              orgId: ctx.orgId,
              meter: guardAiMeter(options.meter, {
                isStopped: async () => {
                  const live = await runtime.query<SignVyOpsReadinessResult>(
                    SIGN_VY_OPS_READINESS_QUERY,
                    {},
                    ctx,
                  );
                  if (!live.appEnabled || live.aiStopped) {
                    stoppedDuringCall = true;
                    return true;
                  }
                  return false;
                },
                stoppedError: () => new SignVyOpsAiStoppedError(),
                checkStoppedAfterAdmit: true,
                onAdmitRejected: () => ticket.refund?.(),
              }),
            },
            callPlanner,
          );

          if (stoppedDuringCall) {
            ticket.refund?.();
            planned = {
              ai: 'off',
              plan: deterministicSignVyOpsPlanFallback(facts),
              fallback: true,
              tainted: false,
            };
          } else {
            const post = await runtime.query<SignVyOpsReadinessResult>(
              SIGN_VY_OPS_READINESS_QUERY,
              {},
              ctx,
            );
            if (!post.appEnabled || post.aiStopped) {
              ticket.refund?.();
              planned = {
                ai: 'off',
                plan: deterministicSignVyOpsPlanFallback(facts),
                fallback: true,
                tainted: false,
              };
            }
          }
        } catch (error: unknown) {
          if (error instanceof AiMeterMissingError) throw error;
          if (error instanceof DomainError) throw error;
          ticket.refund?.();
          if (error instanceof SignVyOpsAiStoppedError || stoppedDuringCall) {
            planned = {
              ai: 'off',
              plan: deterministicSignVyOpsPlanFallback(facts),
              fallback: true,
              tainted: false,
            };
          } else if (error instanceof AiBudgetExhaustedError) {
            planned = {
              ai: 'budget',
              plan: deterministicSignVyOpsPlanFallback(facts),
              fallback: true,
              tainted: false,
            };
          } else {
            planned = {
              ai: 'failed',
              plan: deterministicSignVyOpsPlanFallback(facts),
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
      throw new DomainError('SIGN_VY_OPS_NO_MATCH', 422, planned.plan.rationale);
    }

    selectedKind = planned.plan.kind;
    selectedWindowDays = input.windowDays ?? planned.plan.windowDays;
    selectedHorizonDays = input.horizonDays ?? planned.plan.horizonDays;
    const windowOverridden =
      input.windowDays !== undefined && input.windowDays !== planned.plan.windowDays;
    const horizonOverridden =
      input.horizonDays !== undefined && input.horizonDays !== planned.plan.horizonDays;
    // Omit planner rationale when explicit caller overrides change window/horizon so copy never disagrees with the pack.
    rationale = windowOverridden || horizonOverridden ? null : planned.plan.rationale;
    if (aiState !== 'busy') aiState = planned.ai;
    fallback = planned.fallback;
    tainted = planned.tainted;
  }

  // Keep the command's hashed input deterministic across free-text retries so AI-used -> AI-failed
  // replays with the same idempotencyKey never trigger IDEMPOTENCY_MISMATCH.
  const isPromptDispatch = !input.kind;
  const result = await runtime.execute<SignVyOpsDispatchResult>(
    SIGN_VY_OPS_DISPATCH_COMMAND,
    {
      kind: selectedKind,
      windowDays: selectedWindowDays,
      horizonDays: selectedHorizonDays,
      stageTasks: input.stageTasks ?? false,
      language,
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.expectedOwnerUserId !== undefined ? { expectedOwnerUserId: input.expectedOwnerUserId } : {}),
      taintedAiInput: isPromptDispatch,
    },
    input.idempotencyKey ? { ...ctx, idempotencyKey: input.idempotencyKey } : ctx,
  );

  return {
    ...result,
    rationale,
    ai: aiState,
    fallback,
    tainted: isPromptDispatch ? tainted : result.tainted,
  };
}
