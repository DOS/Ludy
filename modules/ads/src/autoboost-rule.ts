// SPDX-License-Identifier: AGPL-3.0-only
// The pure rules of an automatic Boost (ads W6, issue #6511): the hash that freezes what an owner approved, the objective a goal stands for, and the arithmetic of one
// boost. No database, no model, no clock. The database recomputes the hash (ludy_ads.autoboost_rule_guard) and compares it with the approved proposal's, so the two
// spellings below must stay equal: every value in the order and the text form the guard concatenates (numbers without trailing zeros, ids in lower case).
import { Decimal } from 'decimal.js';
import type { AdsAutoboostRule, AdsBoostGoal } from '@ludy/kernel-contract';
import { sha256Hex } from '@ludy/kernel-runtime';
import { OBJECTIVE_OF_GOAL } from './boost-plan.ts';
import { currencyDecimals } from './domain.ts';

export const GOAL_OF_OBJECTIVE = { traffic: 'traffic', engagement: 'engagement', messenger: 'messages' } as const satisfies Record<string, AdsBoostGoal>;

// A decimal as text the way PostgreSQL's trim_scale(x)::text writes it: plain digits, no exponent, no trailing zeros after the point.
const plain = (value: string): string => new Decimal(value).toFixed();

// The hash of the frozen values: the version, the account, the currency, the cap, the daily budget, the days, the objective, the audience, the Page, the threshold, the window.
export function autoboostRuleHash(rule: AdsAutoboostRule): string {
  const text = [
    'ads.autoboost.v1',
    rule.adAccountId.toLowerCase(),
    rule.currency,
    plain(rule.monthlyCap),
    plain(rule.dailyBudget),
    String(rule.days),
    OBJECTIVE_OF_GOAL[rule.goal],
    rule.audience,
    rule.pageConnectionId.toLowerCase(),
    plain(rule.threshold),
    String(rule.withinDays),
  ].join('|');
  return `sha256:${sha256Hex(new TextEncoder().encode(text))}`;
}

// The most one boost can spend: exactly the daily budget times the days.
export const boostAmount = (dailyBudget: string, days: number): string => new Decimal(dailyBudget).mul(days).toFixed();

export type RuleProblem = 'daily_decimals' | 'cap_below_boost';

// What makes a rule unusable before anyone is asked: a daily budget in finer units than the currency has (the plan rounds a budget down, so the boost would not be the approved one),
// or a monthly cap that cannot hold even one boost.
export function ruleProblem(rule: Pick<AdsAutoboostRule, 'currency' | 'dailyBudget' | 'days' | 'monthlyCap'>): RuleProblem | null {
  if (new Decimal(rule.dailyBudget).decimalPlaces() > Math.min(currencyDecimals(rule.currency), 2)) return 'daily_decimals';
  if (new Decimal(rule.monthlyCap).lt(boostAmount(rule.dailyBudget, rule.days))) return 'cap_below_boost';
  return null;
}
