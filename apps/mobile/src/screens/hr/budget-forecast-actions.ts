// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for Stage 39D Mobile Payroll Budget Forecast (owner/admin only)
// and Salary-Isolated Headcount Slots (L1 department & branch managers) (issue #11138).

import type { LudyClient } from '@ludy/client';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  buildHrBudgetBriefInput,
  buildHrBudgetForecastInput,
  buildHrHeadcountSlotsInput,
  canViewBudgetForecast,
  classifyBudgetForecastError,
  toSalaryIsolatedHeadcountSlots,
  type BudgetForecastFailureReason,
  type HrBudgetBriefResult,
  type HrBudgetForecastResult,
  type HrBudgetHorizonMonths,
  type HrHeadcountSlotListResult,
} from './budget-forecast-model.ts';

export interface HrBudgetActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export type HrBudgetOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: BudgetForecastFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrBudgetOutcome<T> {
  const classified = classifyBudgetForecastError(error);
  if (classified.reason === 'kernel-step-up' || classified.reason === 'auth') {
    onKernelError?.(error);
  }
  return {
    ok: false,
    reason: classified.reason,
    code: classified.code,
    status: classified.status,
    message: classified.message,
  };
}

/**
 * Loads the 3/6/12-month payroll budget forecast, Finance revenue bridge, 60-day cash cliffs,
 * and Ly deterministic checks. Strictly gated to owner/admin; never queries for member or viewer.
 */
export async function loadHrBudgetForecast(
  deps: HrBudgetActionDeps,
  role: OrgRole,
  input?: {
    legalEntityId?: string | null;
    startMonth?: string | null;
    horizonMonths?: HrBudgetHorizonMonths | number | null;
  },
): Promise<HrBudgetOutcome<HrBudgetForecastResult>> {
  if (!canViewBudgetForecast(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const value = await deps.client.hr.budget.forecast.get(buildHrBudgetForecastInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

/**
 * Requests optional metered Ly budget forecast brief (pseudonymized D1..Dn / B1..Bn only).
 * Strictly gated to owner/admin; never queries for member or viewer.
 */
export async function requestHrBudgetBrief(
  deps: HrBudgetActionDeps,
  role: OrgRole,
  params: {
    legalEntityId?: string | null;
    startMonth?: string | null;
    horizonMonths?: HrBudgetHorizonMonths | number | null;
    lang: Locale;
  },
): Promise<HrBudgetOutcome<HrBudgetBriefResult>> {
  if (!canViewBudgetForecast(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const value = await deps.client.hr.budget.brief(buildHrBudgetBriefInput(params));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

/**
 * Loads strictly non-monetary headcount slots via hr.budget.headcount.slots for L1 department
 * and branch managers (and admins). Defensively projects output to strip any unexpected fields
 * so zero VND, salary, or budget-cap values can ever enter cache or UI.
 */
export async function loadHrHeadcountSlots(
  deps: HrBudgetActionDeps,
  input?: {
    legalEntityId?: string | null;
    fiscalYear?: number | null;
  },
): Promise<HrBudgetOutcome<HrHeadcountSlotListResult>> {
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  try {
    const raw = await deps.client.hr.budget.headcount.slots(buildHrHeadcountSlotsInput(input));
    return { ok: true, value: toSalaryIsolatedHeadcountSlots(raw) };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}
