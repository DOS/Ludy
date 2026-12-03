// SPDX-License-Identifier: AGPL-3.0-only
// Whether an on-demand AI trigger can work right now (issue #6146, DESIGN.md 5.6): one read of the org's AI meter, the
// same read `AiMeter` and the org shell make (same query key, so the cache is shared and no button fetches by itself).
// `unknown` (not loaded, or the read failed) never blocks: the core and the server's own refusal stay the authority.
import { useQuery } from '@tanstack/react-query';
import type { AiMeter } from '@ludy/kernel-contract';
import { orpc } from './api.ts';

export type AiAvailabilityStatus = 'unknown' | 'ready' | 'off' | 'budgetStop';

export type AiAvailability = { status: AiAvailabilityStatus; resetAt: string | null };

/** The status the meter gives: no model on this system (off), a budget that covers the module spent (budgetStop), else ready. */
export function resolveAiAvailability(meter: Pick<AiMeter, 'aiOn' | 'state' | 'resetAt'> | undefined): AiAvailability {
  if (!meter) return { status: 'unknown', resetAt: null };
  if (meter.aiOn === false) return { status: 'off', resetAt: null };
  if (meter.state === 'stop') return { status: 'budgetStop', resetAt: meter.resetAt };
  return { status: 'ready', resetAt: null };
}

/** `module`: the module whose trigger this is, so a budget set for it counts too ('hr', 'projects', 'conversation'). */
export function useAiAvailability(module?: string): AiAvailability {
  const meter = useQuery({
    ...orpc.ai.meter.queryOptions({ input: module ? { module } : {} }),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  return resolveAiAvailability(meter.data);
}
