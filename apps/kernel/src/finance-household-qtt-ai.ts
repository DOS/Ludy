// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's plain-words explanation of the 02/CNKD-TNCN-QTT worksheet (#5293), on the API side. finance.household.qtt runs in the member's own transaction and computes every figure;
// the model call then runs here, outside any transaction, through the AI budget meter (the request's AI scope names the org and the member). Only deterministic numeric, enum and period date fields
// from the worksheet reach the model (zero PII: never household name, tax code or representative name). Its text is checked against those facts (packages/agent household-qtt.ts) before it returns.
//
// The explanation is read-only: nothing here stores text, changes the books or files anything. When there is no model, the AI budget is spent, the member's calls are too frequent, the call fails or
// its answer is refused, the answer names the state (`ai`) with no text and the worksheet and Excel export continue working identically. An answer is kept for a while by its facts so reopening or
// revisiting the worksheet does not pay for the same explanation twice. Failures log only a code or error name, never figures or model text.
import { AiBudgetExhaustedError, householdQttFactsText, type HouseholdQttFacts, type InboxReader } from '@ludy/agent';
import type { HouseholdQtt, HouseholdQttExplanation } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface HouseholdQttAi {
  reader: Pick<InboxReader, 'householdQttNote'> | null;
  budget: DraftBudget;
  kept: Map<string, { text: string; at: number }>;
}

export const HOUSEHOLD_QTT_KEEP_MS = 30 * 60 * 1000;
export const HOUSEHOLD_QTT_KEEP_MAX = 200;

export function householdQttAi(reader: HouseholdQttAi['reader'], budget: DraftBudget): HouseholdQttAi {
  return { reader, budget, kept: new Map() };
}

/** Extracts strictly non-PII worksheet facts from the deterministic finance.household.qtt result. */
export function householdQttFacts(sheet: HouseholdQtt, language: 'vi' | 'en'): HouseholdQttFacts {
  const byCode = new Map(sheet.lines.map((l) => [l.code, l.amount]));
  const num = (code: string): string => byCode.get(code) ?? '0';
  return {
    language,
    year: sheet.period.year,
    from: sheet.period.from,
    to: sheet.period.to,
    ended: sheet.period.ended,
    revenue: num('09'),
    revenueOther: byCode.get('09a') ?? null,
    revenuePlatformWithheld: num('09b'),
    revenueNoPayment: num('09c'),
    costsTotal: num('10'),
    costs: {
      materialsGoods: num('10a'),
      wagesInsurance: num('10b'),
      depreciation: num('10c'),
      outsideServices: num('10d'),
      interest: num('10đ'),
      other: num('10e'),
    },
    taxableIncome: byCode.get('11') ?? null,
    rate: sheet.rate && (byCode.get('12') ?? null) !== null ? { percent: sheet.rate.percent, revenueOver: sheet.rate.revenueOver } : null,
    tax: byCode.get('13') ?? null,
    withheld: sheet.entered.withheld,
    prepaid: sheet.entered.prepaid,
    payable: byCode.get('17') ?? null,
    exempt: byCode.get('18') ?? null,
    due: byCode.get('19') ?? null,
    overpaid: byCode.get('20') ?? null,
    threshold: sheet.threshold,
    unmappedCosts: sheet.unmappedCosts,
    holds: sheet.holds,
    notes: sheet.notes,
    commentary: sheet.commentary,
    reduction: sheet.reduction
      ? {
          percent: sheet.reduction.percent,
          ceiling: sheet.reduction.ceiling,
          applies: sheet.reduction.applies,
          cut: sheet.reduction.cut,
          beforeTax: sheet.reduction.before.tax,
          beforePayable: sheet.reduction.before.payable,
          beforeExempt: sheet.reduction.before.exempt,
          beforeDue: sheet.reduction.before.due,
          beforeOverpaid: sheet.reduction.before.overpaid,
          afterTax: sheet.reduction.after.tax,
          afterPayable: sheet.reduction.after.payable,
          afterExempt: sheet.reduction.after.exempt,
          afterDue: sheet.reduction.after.due,
          afterOverpaid: sheet.reduction.after.overpaid,
        }
      : null,
  };
}

export async function explainHouseholdQtt(
  ai: HouseholdQttAi,
  orgId: string,
  userId: string,
  legalEntityId: string,
  sheet: HouseholdQtt,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<HouseholdQttExplanation> {
  const answer = (state: HouseholdQttExplanation['ai'], text: string | null = null): HouseholdQttExplanation => ({ ai: state, text });
  if (!ai.reader) return answer('off');
  const facts = householdQttFacts(sheet, language);
  const key = `${orgId}\n${legalEntityId}\n${language}\n${householdQttFactsText(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < HOUSEHOLD_QTT_KEEP_MS) return answer('used', hit.text);
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.householdQttNote(facts);
    if (result.kind === 'none') {
      console.error(`[finance-household-qtt-ai] note refused: ${result.code}`);
      return answer('failed');
    }
    if (ai.kept.size >= HOUSEHOLD_QTT_KEEP_MAX) ai.kept.delete(ai.kept.keys().next().value as string);
    ai.kept.delete(key);
    ai.kept.set(key, { text: result.text, at: now() });
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[finance-household-qtt-ai] note failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
