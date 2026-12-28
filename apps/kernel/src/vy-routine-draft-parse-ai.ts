// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestration for Vy natural-language routine draft parsing ('vy.routine_draft_parse', #13556, Refs #13366).
// Pure preview: performs ZERO DB writes. Checks active org membership & vy.use plus 4-level kill switches and AI budget
// via a short read-only Runtime query, runs the metered parser OUTSIDE any DB transaction under DraftBudget + withAiScope,
// and falls back deterministically whenever AI is unconfigured, disabled, kill-switched, rate-limited, or over budget.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  parseVyRoutineDraftDeterministic,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import {
  validateRoutineSchedule,
  zVyRoutineDraftParseResult,
  type VyRoutineDraftAiState,
  type VyRoutineDraftParseInput,
  type VyRoutineDraftParseResult,
} from '@ludy/kernel-contract';
import type { VyRoutineDraftParseGate } from '@ludy/kernel';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter } from './ai-meter.ts';

class VyRoutineDraftStoppedError extends Error {
  constructor() {
    super('AI kill switch or permission guard stopped routine draft parsing');
    this.name = 'VyRoutineDraftStoppedError';
  }
}

export interface VyRoutineDraftParseAi {
  readonly reader: Pick<InboxReader, 'parseVyRoutineDraft'> | null;
  readonly budget: DraftBudget;
}

export interface ParseVyRoutineDraftRpcOptions {
  readonly meter?: AiMeter | null | undefined;
}

export function vyRoutineDraftParseAi(
  reader: VyRoutineDraftParseAi['reader'],
  budget: DraftBudget,
): VyRoutineDraftParseAi {
  return { reader, budget };
}

function buildValidatedDeterministic(
  input: VyRoutineDraftParseInput,
  aiState: Exclude<VyRoutineDraftAiState, 'used'>,
): VyRoutineDraftParseResult {
  const det = parseVyRoutineDraftDeterministic(
    input,
    aiState === 'budget' ? 'budget' : aiState === 'off' ? 'off' : 'fallback',
  );
  return zVyRoutineDraftParseResult.parse({
    ...det,
    aiState,
    source: 'deterministic',
    tainted: true,
  });
}

export async function parseVyRoutineDraftRpc(
  ai: VyRoutineDraftParseAi,
  runtime: Pick<Runtime, 'query'>,
  input: VyRoutineDraftParseInput,
  ctx: { actor: Actor; orgId: string },
  options: ParseVyRoutineDraftRpcOptions = {},
): Promise<VyRoutineDraftParseResult> {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được thao tác này');
  }

  // Always check active membership, vy.use permission, 4-level kill switches, and AI budget first.
  const gate = await runtime.query<VyRoutineDraftParseGate>('kernel.vy.routine.draft_parse_gate', {}, ctx);

  // When AI is unconfigured, caller is read-only (viewer), or kill switch is active, return deterministic preview without taking a DraftBudget ticket.
  if (!ai.reader || !gate.canCreateRoutine || gate.aiStopped) {
    return buildValidatedDeterministic(input, 'off');
  }
  if (gate.aiBudgetSpent) {
    return buildValidatedDeterministic(input, 'budget');
  }

  const ticket = ai.budget.take(ctx.orgId, ctx.actor.userId);
  if (!ticket.allowed) {
    return buildValidatedDeterministic(input, 'busy');
  }

  let stoppedDuringCall = false;
  try {
    const runReader = () => ai.reader!.parseVyRoutineDraft(input);
    const parsed = options.meter
      ? await withAiScope(
          {
            orgId: ctx.orgId,
            meter: guardAiMeter(options.meter, {
              isStopped: async () => {
                const liveGate = await runtime.query<VyRoutineDraftParseGate>(
                  'kernel.vy.routine.draft_parse_gate',
                  {},
                  ctx,
                );
                if (!liveGate.canCreateRoutine || liveGate.aiStopped) {
                  stoppedDuringCall = true;
                  return true;
                }
                return false;
              },
              stoppedError: () => new VyRoutineDraftStoppedError(),
              checkStoppedAfterAdmit: true,
              onAdmitRejected: () => ticket.refund?.(),
            }),
          },
          runReader,
        )
      : await runReader();

    if (stoppedDuringCall) {
      ticket.refund?.();
      return buildValidatedDeterministic(input, 'off');
    }

    // Re-verify kill switch and role right after model completion so a mid-flight stop discards AI output.
    const postGate = await runtime.query<VyRoutineDraftParseGate>('kernel.vy.routine.draft_parse_gate', {}, ctx);
    if (!postGate.canCreateRoutine || postGate.aiStopped) {
      ticket.refund?.();
      return buildValidatedDeterministic(input, 'off');
    }

    if (parsed.source === 'deterministic') {
      if (parsed.aiState === 'budget') {
        ticket.refund?.();
        return buildValidatedDeterministic(input, 'budget');
      }
      return buildValidatedDeterministic(input, parsed.aiState === 'off' ? 'off' : 'fallback');
    }

    // Re-validate cron and timezone against @ludy/kernel-contract before returning AI preview.
    const scheduleCheck = validateRoutineSchedule(parsed.scheduleKind, parsed.cronExpr, parsed.timezone);
    if (!scheduleCheck.ok) {
      return buildValidatedDeterministic(input, 'fallback');
    }

    return zVyRoutineDraftParseResult.parse({
      ...parsed,
      cronExpr: scheduleCheck.normalizedCron,
      source: 'ai',
      aiState: 'used',
      tainted: true,
    });
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) throw error;
    if (error instanceof DomainError) throw error;
    if (error instanceof VyRoutineDraftStoppedError || stoppedDuringCall) {
      ticket.refund?.();
      return buildValidatedDeterministic(input, 'off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return buildValidatedDeterministic(input, 'budget');
    }
    ticket.refund?.();
    console.error(
      '[vy-routine-draft-parse-ai] draft parse failed',
      error instanceof Error ? error.name : typeof error,
    );
    return buildValidatedDeterministic(input, 'fallback');
  } finally {
    ticket.release();
  }
}
