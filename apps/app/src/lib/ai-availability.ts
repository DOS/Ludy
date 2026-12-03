// SPDX-License-Identifier: AGPL-3.0-only
// Whether an on-demand AI trigger can work right now (issue #6146, DESIGN.md 5.6): one read of the org's AI meter, the
// same read `AiMeter` and the org shell make (same query key, so the cache is shared and no button fetches by itself).
// `unknown` (not loaded, or the read failed) never blocks: the core and the server's own refusal stay the authority.
import { useQuery } from '@tanstack/react-query';
import type { AiMeter } from '@ludy/kernel-contract';
import { orpc } from './api.ts';

export type AiAvailabilityStatus = 'unknown' | 'ready' | 'off' | 'budgetStop';

// `percent`: how much of the budget is used (null when none is set or the meter is unknown); a screen that says "budget low" reads it, a trigger never shows it.
export type AiAvailability = { status: AiAvailabilityStatus; resetAt: string | null; percent: number | null };

/** The status the meter gives: no model on this system (off), a budget that covers the module spent (budgetStop), else ready. */
export function resolveAiAvailability(meter: Pick<AiMeter, 'aiOn' | 'state' | 'resetAt'> & { percent?: number | null } | undefined): AiAvailability {
  if (!meter) return { status: 'unknown', resetAt: null, percent: null };
  const percent = meter.percent ?? null;
  if (meter.aiOn === false) return { status: 'off', resetAt: null, percent };
  if (meter.state === 'stop') return { status: 'budgetStop', resetAt: meter.resetAt, percent };
  return { status: 'ready', resetAt: null, percent };
}

/** `module`: the module whose trigger this is, so a budget set for it counts too ('hr', 'projects', 'conversation'). */
// `enabled: false` reads nothing (a screen that already read the meter, or one that has its own reason, passes it).
export function useAiAvailability(module?: string, options: { enabled?: boolean } = {}): AiAvailability {
  const meter = useQuery({
    ...orpc.ai.meter.queryOptions({ input: module ? { module } : {} }),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
    enabled: options.enabled ?? true,
  });
  return resolveAiAvailability(meter.data);
}
