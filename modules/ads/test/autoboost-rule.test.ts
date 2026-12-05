// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { zAdsAutoboostRule, type AdsAutoboostRule } from '@ludy/kernel-contract';
import { autoboostRuleHash, boostAmount, ruleProblem } from '../src/autoboost-rule.ts';

// The pure rules of the automated Boost (W6, #6511): the hash an approval freezes, the amount of one boost, and what makes a rule unusable. The database recomputes the hash
// (ludy_ads.autoboost_rule_guard) and ads-autoboost.db.test.ts checks the two agree on a stored rule; this pins the text the two spell.
const rule = (over: Partial<AdsAutoboostRule> = {}): AdsAutoboostRule => ({
  adAccountId: '11111111-1111-4111-8111-111111111111',
  goal: 'traffic',
  audience: 'vn_all',
  pageConnectionId: '33333333-3333-4333-8333-333333333333',
  currency: 'VND',
  monthlyCap: '1000000',
  dailyBudget: '100000',
  days: 3,
  threshold: '2',
  withinDays: 7,
  ...over,
});

describe('the automated Boost rule', () => {
  it('hashes the frozen values in a fixed order and text form', () => {
    expect(autoboostRuleHash(rule())).toBe('sha256:f9f98349875c1f4df1ce61459c4be4c77d2739101d4fa9bb2189b7299823a42a');
  });

  it('writes numbers without trailing zeros and ids in lower case, as the database does, and the goal as its objective', () => {
    const base = autoboostRuleHash(rule());
    expect(autoboostRuleHash(rule({ monthlyCap: '1000000.00', dailyBudget: '100000.0', threshold: '2.00' }))).toBe(base);
    expect(autoboostRuleHash(rule({ adAccountId: '11111111-1111-4111-8111-111111111111'.toUpperCase(), pageConnectionId: '33333333-3333-4333-8333-333333333333'.toUpperCase() }))).toBe(base);
    // Messages is the Messenger objective.
    expect(autoboostRuleHash(rule({ goal: 'messages' }))).not.toBe(base);
  });

  it('changes with every value the approval freezes', () => {
    const base = autoboostRuleHash(rule());
    const changed = [
      rule({ adAccountId: '99999999-9999-4999-8999-999999999999' }),
      rule({ currency: 'USD' }),
      rule({ monthlyCap: '1000001' }),
      rule({ dailyBudget: '100001' }),
      rule({ days: 4 }),
      rule({ goal: 'engagement' }),
      rule({ audience: 'hcm_hn' }),
      rule({ pageConnectionId: '99999999-9999-4999-8999-999999999999' }),
      rule({ threshold: '3' }),
      rule({ withinDays: 8 }),
    ].map(autoboostRuleHash);
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1);
  });

  it('computes one boost as exactly the daily budget times the days, in decimal', () => {
    expect(boostAmount('100000', 3)).toBe('300000');
    expect(boostAmount('0.1', 3)).toBe('0.3');
    expect(boostAmount('33333.33', 3)).toBe('99999.99');
  });

  it('names what makes a rule unusable: a daily budget finer than the currency, a cap that cannot hold one boost', () => {
    expect(ruleProblem(rule())).toBeNull();
    expect(ruleProblem(rule({ dailyBudget: '100000.5' }))).toBe('daily_decimals');
    expect(ruleProblem(rule({ currency: 'USD', dailyBudget: '10.25', monthlyCap: '1000' }))).toBeNull();
    expect(ruleProblem(rule({ currency: 'USD', dailyBudget: '10.255', monthlyCap: '1000' }))).toBe('daily_decimals');
    expect(ruleProblem(rule({ monthlyCap: '299999' }))).toBe('cap_below_boost');
    // The cap equal to one boost is usable.
    expect(ruleProblem(rule({ monthlyCap: '300000' }))).toBeNull();
  });

  it('reads the contract strictly: bounded days and threshold, a plain decimal cap', () => {
    expect(zAdsAutoboostRule.safeParse(rule()).success).toBe(true);
    for (const bad of [{ days: 0 }, { days: 15 }, { withinDays: 31 }, { threshold: '0.5' }, { threshold: '101' }, { monthlyCap: '-1' }, { monthlyCap: '1e6' }, { audience: 'everyone' }]) {
      expect(zAdsAutoboostRule.safeParse({ ...rule(), ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(zAdsAutoboostRule.safeParse({ ...rule(), extra: 1 }).success).toBe(false);
  });
});
