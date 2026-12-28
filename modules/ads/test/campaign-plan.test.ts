// SPDX-License-Identifier: AGPL-3.0-only
// The pure rules of a campaign plan (W1, #2295): the days of a flight, the largest amount it can spend (decimal), what local validation says against
// the caps in force and the switches, and the hash that binds a submitted plan.
import { describe, expect, it } from 'vitest';
import { zAdsCampaignPlan, type AdsCampaignPlanDraft } from '@ludy/kernel-contract';
import { canonicalJson, completePlan, daysByMonth, flightDays, maxSpendOf, planHash, validatePlan, type PlanContext } from '../src/campaign-plan.ts';

const account = '0190c4a1-0000-7000-8000-000000000001';
const page = '0190c4a1-0000-7000-8000-0000000000aa';
const plan: AdsCampaignPlanDraft = {
  name: 'Khuyến mãi cuối tuần',
  objective: 'traffic',
  dailyBudget: '100000',
  startOn: '2026-11-12',
  endOn: '2026-11-18',
  targeting: { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all', interests: ['Cà phê'] },
  linkUrl: 'https://example.com/khuyen-mai',
  pageConnectionId: page,
  sourcePostId: null,
  mediaFileId: null,
  variants: [{ headline: 'Giảm 20% cuối tuần', primaryText: 'Ghé quán hôm nay để nhận ưu đãi.', callToAction: 'learn_more' }],
};
const context: PlanContext = {
  today: '2026-11-10',
  currency: 'VND',
  caps: [
    { scope: 'account', adAccountId: account, period: 'daily', amount: '200000', currency: 'VND' },
    { scope: 'org', adAccountId: null, period: 'monthly', amount: '5000000', currency: 'VND' },
  ],
  adAccountId: account,
  writeEnabled: true,
  accountWriteEnabled: true,
  launchesBlocked: false,
  pageOk: null,
};
const codes = (draft: AdsCampaignPlanDraft, over: Partial<PlanContext> = {}) => validatePlan(draft, { ...context, ...over }).issues.map((i) => `${i.severity}:${i.code}`);

describe('the flight of a plan', () => {
  it('counts the start and the end day, and nothing for a missing or reversed flight', () => {
    expect(flightDays('2026-11-12', '2026-11-12')).toBe(1);
    expect(flightDays('2026-11-12', '2026-11-18')).toBe(7);
    expect(flightDays('2026-02-27', '2026-03-02')).toBe(4);
    expect(flightDays('2028-02-27', '2028-03-02')).toBe(5);
    expect(flightDays('2026-11-18', '2026-11-12')).toBeNull();
    expect(flightDays(null, '2026-11-12')).toBeNull();
    expect(flightDays('2026-11-12', undefined)).toBeNull();
  });

  it('splits a flight by calendar month', () => {
    expect([...daysByMonth('2026-11-28', '2026-12-02')]).toEqual([['2026-11', 3], ['2026-12', 2]]);
    expect([...daysByMonth('2026-12-30', '2027-01-01')]).toEqual([['2026-12', 2], ['2027-01', 1]]);
  });

  it('works out the largest amount in decimal, never as a float', () => {
    expect(maxSpendOf('100000', 7)).toBe('700000');
    expect(maxSpendOf('10.10', 3)).toBe('30.3');
    expect(maxSpendOf('0.10', 3)).toBe('0.3');
    expect(maxSpendOf('33.33', 90)).toBe('2999.7');
  });
});

describe('local validation of a plan', () => {
  it('has nothing to say about a complete plan inside its caps, and says its largest amount', () => {
    const result = validatePlan(plan, context);
    expect(result).toEqual({ issues: [], maxSpend: '700000', days: 7 });
  });

  it('lists what is still missing, in the order the builder asks for it, and every ad wants its Page (#3864)', () => {
    const bare: AdsCampaignPlanDraft = { name: 'Mới', objective: 'traffic' };
    const missing = (draft: AdsCampaignPlanDraft) => validatePlan(draft, context).issues.filter((i) => i.code === 'missing_field').map((i) => i.field);
    expect(missing(bare)).toEqual(['dailyBudget', 'startOn', 'endOn', 'targeting', 'variants', 'linkUrl', 'pageConnectionId']);
    expect(missing({ ...bare, objective: 'engagement' })).toEqual(['dailyBudget', 'startOn', 'endOn', 'targeting', 'variants', 'linkUrl', 'pageConnectionId']);
    expect(missing({ ...bare, objective: 'messenger' })).toEqual(['dailyBudget', 'startOn', 'endOn', 'targeting', 'variants', 'pageConnectionId']);
    expect(validatePlan(bare, context).maxSpend).toBeNull();
  });

  it('refuses a Traffic or Engagement plan with no Page, as a launch would (page_required), and one whose Page is not an org connection (#3864)', () => {
    for (const objective of ['traffic', 'engagement'] as const) {
      expect(codes({ ...plan, objective, pageConnectionId: null })).toEqual(['error:missing_field']);
      expect(codes({ ...plan, objective }, { pageOk: false })).toEqual(['error:page_not_found']);
      expect(codes({ ...plan, objective }, { pageOk: true })).toEqual([]);
    }
    // The Page is part of the plan: with one, the plan is complete (the launch job needs it); without, it is not a submission.
    expect(completePlan({ ...plan, pageConnectionId: null })?.pageConnectionId).toBeNull();
  });

  it('refuses a flight that starts in the past, ends before it starts or is too long, and allows the account’s today', () => {
    expect(codes({ ...plan, startOn: '2026-11-10', endOn: '2026-11-12' })).toEqual([]);
    expect(codes({ ...plan, startOn: '2026-11-09' })).toContain('error:start_in_past');
    expect(codes({ ...plan, startOn: '2026-11-20', endOn: '2026-11-12' })).toContain('error:end_before_start');
    expect(codes({ ...plan, startOn: '2026-11-12', endOn: '2027-03-01' })).toContain('error:flight_too_long');
    // The account's own today decides, not the server's: a plan starting the 10th is late where it is already the 11th.
    expect(codes({ ...plan, startOn: '2026-11-10' }, { today: '2026-11-11' })).toContain('error:start_in_past');
  });

  it('keeps a whole-unit currency to whole units and a cent currency to cents', () => {
    expect(codes({ ...plan, dailyBudget: '100000.50' })).toContain('error:budget_decimals');
    expect(codes({ ...plan, dailyBudget: '10.50' }, { currency: 'USD', caps: [{ scope: 'org', adAccountId: null, period: 'daily', amount: '20.00', currency: 'USD' }, { scope: 'org', adAccountId: null, period: 'monthly', amount: '1000.00', currency: 'USD' }] })).toEqual([]);
    expect(codes({ ...plan, dailyBudget: '1000.5' }, { currency: 'JPY', caps: [{ scope: 'org', adAccountId: null, period: 'daily', amount: '5000', currency: 'JPY' }, { scope: 'org', adAccountId: null, period: 'monthly', amount: '100000', currency: 'JPY' }] })).toContain('error:budget_decimals');
  });

  it('refuses a plan with no cap in force, a cap in another currency, or an unknown currency', () => {
    expect(codes(plan, { caps: [] })).toEqual(['error:no_cap']);
    // One cap is enough, a daily one or a monthly one, the account's or the org's; the plan is judged against every cap that exists.
    expect(codes(plan, { caps: [{ scope: 'org', adAccountId: null, period: 'daily', amount: '200000', currency: 'VND' }] })).toEqual([]);
    expect(codes(plan, { caps: [{ scope: 'account', adAccountId: account, period: 'monthly', amount: '5000000', currency: 'VND' }] })).toEqual([]);
    expect(codes(plan, { caps: [{ scope: 'org', adAccountId: null, period: 'daily', amount: '50000', currency: 'VND' }] })).toEqual(['error:daily_cap_exceeded']);
    expect(codes(plan, { caps: [{ scope: 'org', adAccountId: null, period: 'daily', amount: '20.00', currency: 'USD' }] })).toEqual(['error:cap_currency']);
    // The cap of another account does not apply.
    expect(codes(plan, { caps: [{ scope: 'account', adAccountId: '0190c4a1-0000-7000-8000-000000000002', period: 'daily', amount: '200000', currency: 'VND' }] })).toEqual(['error:no_cap']);
    expect(codes(plan, { currency: null })).toContain('error:account_currency_unknown');
  });

  it('compares the daily budget with the daily caps of the account and the org, and each month of the flight with the monthly caps, in decimal', () => {
    const caps: PlanContext['caps'] = [
      { scope: 'account', adAccountId: account, period: 'daily', amount: '100000', currency: 'VND' },
      { scope: 'org', adAccountId: null, period: 'monthly', amount: '1000000', currency: 'VND' },
    ];
    // Exactly at the daily cap and at the monthly cap: allowed (a cap is a ceiling).
    expect(codes({ ...plan, dailyBudget: '100000', startOn: '2026-11-12', endOn: '2026-11-21' }, { caps })).toEqual([]);
    expect(codes({ ...plan, dailyBudget: '100001', startOn: '2026-11-12', endOn: '2026-11-12' }, { caps })).toEqual(['error:daily_cap_exceeded']);
    // 11 days at 100 000 in November is over the 1 000 000 monthly cap.
    expect(codes({ ...plan, dailyBudget: '100000', startOn: '2026-11-12', endOn: '2026-11-22' }, { caps })).toEqual(['error:monthly_cap_exceeded']);
    // A flight over two months is judged month by month: 5 days in November and 5 in December are each inside.
    expect(codes({ ...plan, dailyBudget: '100000', startOn: '2026-11-26', endOn: '2026-12-05' }, { caps })).toEqual([]);
  });

  it('refuses to submit while running ads is off for the org or the account or launches are blocked', () => {
    expect(codes(plan, { writeEnabled: false })).toEqual(['error:writing_off']);
    expect(codes(plan, { accountWriteEnabled: false })).toEqual(['error:account_not_enabled']);
    expect(codes(plan, { launchesBlocked: true })).toEqual(['error:launches_blocked']);
  });

  it('only warns about long texts, repeated interests and a Messenger ad with another button', () => {
    const long = { headline: 'H'.repeat(41), primaryText: 'P'.repeat(126), callToAction: 'learn_more' as const };
    expect(codes({ ...plan, variants: [long] })).toEqual(['warning:headline_long', 'warning:primary_text_long']);
    expect(codes({ ...plan, targeting: { ...(plan.targeting as NonNullable<typeof plan.targeting>), interests: ['Cà phê', 'cà phê'] } })).toEqual(['warning:interests_repeated']);
    expect(codes({ ...plan, objective: 'messenger', linkUrl: null, pageConnectionId: '0190c4a1-0000-7000-8000-0000000000aa' }, { pageOk: true })).toEqual(['warning:messenger_call_to_action']);
    expect(codes({ ...plan, objective: 'messenger', linkUrl: null, pageConnectionId: '0190c4a1-0000-7000-8000-0000000000aa' }, { provider: 'meta_ads', pageOk: true })).toEqual(['error:messenger_call_to_action']);
    expect(
      codes(
        {
          ...plan,
          objective: 'messenger',
          linkUrl: null,
          pageConnectionId: '0190c4a1-0000-7000-8000-0000000000aa',
          variants: [{ headline: 'Nhắn tin ngay', primaryText: 'Tư vấn trực tiếp qua Messenger.', callToAction: 'send_message' }],
        },
        { provider: 'meta_ads', pageOk: true },
      ),
    ).toEqual([]);
    expect(codes({ ...plan, objective: 'messenger', linkUrl: 'http://shop.example', pageConnectionId: '0190c4a1-0000-7000-8000-0000000000aa' }, { pageOk: true })).toContain('error:link_unsafe');
    expect(codes({ ...plan, objective: 'messenger', linkUrl: null, pageConnectionId: '0190c4a1-0000-7000-8000-0000000000aa' }, { pageOk: false })).toContain('error:page_not_found');
  });
});

describe('the complete plan and its hash', () => {
  it('is the draft once it has everything, and nothing before', () => {
    const complete = completePlan(plan);
    expect(complete).not.toBeNull();
    expect(zAdsCampaignPlan.safeParse(complete).success).toBe(true);
    expect(completePlan({ ...plan, dailyBudget: null })).toBeNull();
    expect(completePlan({ ...plan, variants: [] })).toBeNull();
    expect(completePlan({ name: 'Mới', objective: 'traffic' })).toBeNull();
  });

  it('does not depend on how the object was built, and changes with any field, the account or the currency', () => {
    const complete = completePlan(plan);
    if (!complete) throw new Error('the plan is complete');
    // The same plan with every object's keys in the reverse order.
    const reversed = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(reversed) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversed(v)])) : value;
    const rebuilt = reversed(complete) as typeof complete;
    const hash = planHash(complete, account, 'VND');
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(planHash(rebuilt, account.toUpperCase(), 'VND')).toBe(hash);
    expect(planHash({ ...complete, dailyBudget: '100001' }, account, 'VND')).not.toBe(hash);
    expect(planHash({ ...complete, endOn: '2026-11-19' }, account, 'VND')).not.toBe(hash);
    expect(planHash({ ...complete, variants: [{ ...complete.variants[0]!, headline: 'Khác' }] }, account, 'VND')).not.toBe(hash);
    expect(planHash(complete, '0190c4a1-0000-7000-8000-000000000002', 'VND')).not.toBe(hash);
    expect(planHash(complete, account, 'USD')).not.toBe(hash);
  });

  it('writes the same canonical text for the same value in any key order', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(canonicalJson({ a: [{ c: 2, d: 1 }], b: 1 }));
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
    // An undefined array element is null, as JSON.stringify has it: the output is always valid JSON.
    expect(canonicalJson([undefined, 1])).toBe('[null,1]');
    expect(JSON.parse(canonicalJson({ list: [undefined] }))).toEqual({ list: [null] });
  });
});

describe('multi-platform campaign validation (W6d, #9085)', () => {
  const usdCaps: PlanContext['caps'] = [
    { scope: 'org', adAccountId: null, period: 'daily', amount: '100.00', currency: 'USD' },
    { scope: 'org', adAccountId: null, period: 'monthly', amount: '5000.00', currency: 'USD' },
  ];
  const baseNoPage: AdsCampaignPlanDraft = {
    ...plan,
    pageConnectionId: null,
    dailyBudget: '10.00',
  };

  it('allows Google Ads, TikTok Ads and X Ads without a Facebook Page while preserving Page requirement on Meta and Sandbox', () => {
    for (const provider of ['google_ads', 'googlewrite_ads', 'tiktok_ads', 'tiktokwrite_ads', 'x_ads', 'xwrite_ads'] as const) {
      expect(codes({ ...baseNoPage, variants: [{ headline: 'Summer Sale', primaryText: 'Shop now today.', callToAction: 'learn_more' }] }, { provider, currency: 'USD', caps: usdCaps }), provider).toEqual([]);
    }
    for (const provider of ['meta_ads', 'metawrite_ads', 'sandbox_ads', 'sandboxwrite_ads'] as const) {
      expect(codes({ ...baseNoPage }, { provider, currency: 'USD', caps: usdCaps }), provider).toEqual(['error:missing_field']);
    }
  });

  it('requires a credential-free https destination link on non-Meta platforms even if objective is not messenger', () => {
    expect(codes({ ...baseNoPage, linkUrl: null }, { provider: 'google_ads', currency: 'USD', caps: usdCaps })).toContain('error:missing_field');
    expect(codes({ ...baseNoPage, linkUrl: 'http://example.com' }, { provider: 'tiktok_ads', currency: 'USD', caps: usdCaps })).toContain('error:link_unsafe');
    expect(codes({ ...baseNoPage, linkUrl: 'https://user:pass@example.com/offer' }, { provider: 'x_ads', currency: 'USD', caps: usdCaps })).toContain('error:link_unsafe');
    expect(codes({ ...plan, linkUrl: 'http://example.com' }, { provider: 'meta_ads' })).toContain('error:link_unsafe');
  });

  it('enforces Google Ads objectives, soft 30/90 copy warnings, no media upload, CTA restrictions and Int64 micro bounds', () => {
    const gCaps: PlanContext['caps'] = [
      { scope: 'org', adAccountId: null, period: 'daily', amount: '9999999999999', currency: 'VND' },
    ];
    expect(codes({ ...baseNoPage, objective: 'engagement' }, { provider: 'google_ads', currency: 'USD', caps: usdCaps })).toContain('error:objective_unsupported');
    expect(codes({ ...baseNoPage, objective: 'messenger' }, { provider: 'google_ads', currency: 'USD', caps: usdCaps })).toContain('error:objective_unsupported');
    expect(codes({ ...baseNoPage, mediaFileId: '0190c4a1-0000-7000-8000-0000000000cc' }, { provider: 'google_ads', currency: 'USD', caps: usdCaps })).toContain('error:media_unsupported');
    expect(codes({ ...baseNoPage, variants: [{ headline: 'Ok', primaryText: 'Short body', callToAction: 'send_message' }] }, { provider: 'google_ads', currency: 'USD', caps: usdCaps })).toContain(
      'error:call_to_action_unsupported',
    );

    // 30 / 90 are allowed silently; 31 / 91 warn (writer truncates cleanly).
    expect(
      codes({ ...baseNoPage, variants: [{ headline: 'H'.repeat(30), primaryText: 'P'.repeat(90), callToAction: 'no_button' }] }, { provider: 'google_ads', currency: 'USD', caps: usdCaps }),
    ).toEqual([]);
    expect(
      codes({ ...baseNoPage, variants: [{ headline: 'H'.repeat(31), primaryText: 'P'.repeat(91), callToAction: 'no_button' }] }, { provider: 'google_ads', currency: 'USD', caps: usdCaps }),
    ).toEqual(['warning:headline_long', 'warning:primary_text_long']);

    // Currency & decimal / micro limits.
    expect(codes({ ...baseNoPage, dailyBudget: '10000' }, { provider: 'google_ads', currency: 'IDR', caps: [{ scope: 'org', adAccountId: null, period: 'daily', amount: '50000', currency: 'IDR' }] })).toContain(
      'error:currency_unsupported',
    );
    expect(codes({ ...baseNoPage, dailyBudget: '9223372036854' }, { provider: 'google_ads', currency: 'VND', caps: gCaps })).toEqual([]);
    expect(codes({ ...baseNoPage, dailyBudget: '9223372036855' }, { provider: 'google_ads', currency: 'VND', caps: gCaps })).toContain('error:budget_too_high');
    const highUsd: PlanContext['caps'] = [{ scope: 'org', adAccountId: null, period: 'daily', amount: '9999999999999.99', currency: 'USD' }];
    expect(codes({ ...baseNoPage, dailyBudget: '9223372036854.77' }, { provider: 'google_ads', currency: 'USD', caps: highUsd })).toEqual([]);
    expect(codes({ ...baseNoPage, dailyBudget: '9223372036854.78' }, { provider: 'google_ads', currency: 'USD', caps: highUsd })).toContain('error:budget_too_high');
  });

  it('enforces TikTok Ads hard 100-char limits, supported CTAs, media support, and IDR 0-decimal rounding', () => {
    const idrCaps: PlanContext['caps'] = [{ scope: 'org', adAccountId: null, period: 'daily', amount: '500000', currency: 'IDR' }];
    expect(
      codes(
        {
          ...baseNoPage,
          mediaFileId: '0190c4a1-0000-7000-8000-0000000000dd',
          dailyBudget: '100000',
          variants: [{ headline: 'H'.repeat(100), primaryText: 'P'.repeat(100), callToAction: 'shop_now' }],
        },
        { provider: 'tiktok_ads', currency: 'IDR', caps: idrCaps },
      ),
    ).toEqual([]);
    expect(codes({ ...baseNoPage, dailyBudget: '100000.50' }, { provider: 'tiktok_ads', currency: 'IDR', caps: idrCaps })).toContain('error:budget_decimals');
    expect(codes({ ...baseNoPage, objective: 'engagement' }, { provider: 'tiktok_ads', currency: 'USD', caps: usdCaps })).toContain('error:objective_unsupported');
    expect(codes({ ...baseNoPage, variants: [{ headline: 'Hi', primaryText: 'P'.repeat(101), callToAction: 'learn_more' }] }, { provider: 'tiktok_ads', currency: 'USD', caps: usdCaps })).toContain(
      'error:primary_text_too_long',
    );
    for (const badCta of ['send_message', 'no_button'] as const) {
      expect(codes({ ...baseNoPage, variants: [{ headline: 'Hi', primaryText: 'Body', callToAction: badCta }] }, { provider: 'tiktok_ads', currency: 'USD', caps: usdCaps }), badCta).toContain(
        'error:call_to_action_unsupported',
      );
    }
    expect(codes({ ...baseNoPage, dailyBudget: '1000' }, { provider: 'tiktok_ads', currency: 'CLP', caps: [{ scope: 'org', adAccountId: null, period: 'daily', amount: '5000', currency: 'CLP' }] })).toContain(
      'error:currency_unsupported',
    );
  });

  it('enforces X Ads objectives, combined 280-char tweet limit, X age buckets, no media, and CLP 0-decimal / micro ceiling', () => {
    const targeting = (ageMin: number, ageMax: number) => ({ locations: [{ country: 'VN' }], ageMin, ageMax, gender: 'all' as const, interests: [] });
    // Traffic and engagement are supported; messenger is refused.
    expect(codes({ ...baseNoPage, objective: 'engagement' }, { provider: 'x_ads', currency: 'USD', caps: usdCaps })).toEqual([]);
    expect(codes({ ...baseNoPage, objective: 'messenger' }, { provider: 'x_ads', currency: 'USD', caps: usdCaps })).toContain('error:objective_unsupported');
    expect(codes({ ...baseNoPage, mediaFileId: '0190c4a1-0000-7000-8000-0000000000ee' }, { provider: 'x_ads', currency: 'USD', caps: usdCaps })).toContain('error:media_unsupported');
    expect(codes({ ...baseNoPage, variants: [{ headline: 'Hi', primaryText: 'Body', callToAction: 'send_message' }] }, { provider: 'x_ads', currency: 'USD', caps: usdCaps })).toContain(
      'error:call_to_action_unsupported',
    );

    // Combined length: 25 chars reserved + headline + primaryText <= 280.
    expect(codes({ ...baseNoPage, variants: [{ headline: 'H'.repeat(55), primaryText: 'P'.repeat(200), callToAction: 'no_button' }] }, { provider: 'x_ads', currency: 'USD', caps: usdCaps })).toEqual([]);
    expect(codes({ ...baseNoPage, variants: [{ headline: 'H'.repeat(56), primaryText: 'P'.repeat(200), callToAction: 'no_button' }] }, { provider: 'x_ads', currency: 'USD', caps: usdCaps })).toContain(
      'error:x_post_too_long',
    );

    // X age bucket floors: [18, 21, 25, 35, 50].
    for (const [min, max] of [
      [19, 20],
      [22, 24],
      [26, 34],
      [36, 49],
      [51, 65],
    ] as const) {
      expect(codes({ ...baseNoPage, targeting: targeting(min, max) }, { provider: 'x_ads', currency: 'USD', caps: usdCaps }), `${min}-${max}`).toContain('error:age_bucket_unsupported');
    }
    for (const [min, max] of [
      [18, 20],
      [20, 22],
      [25, 30],
      [35, 40],
      [50, 65],
    ] as const) {
      expect(codes({ ...baseNoPage, targeting: targeting(min, max) }, { provider: 'x_ads', currency: 'USD', caps: usdCaps }), `${min}-${max}`).toEqual([]);
    }

    // X zero-decimal currency (CLP) and micro ceiling.
    const clpCaps: PlanContext['caps'] = [{ scope: 'org', adAccountId: null, period: 'daily', amount: '50000', currency: 'CLP' }];
    expect(codes({ ...baseNoPage, dailyBudget: '1000.5' }, { provider: 'x_ads', currency: 'CLP', caps: clpCaps })).toContain('error:budget_decimals');
    expect(codes({ ...baseNoPage, dailyBudget: '1000' }, { provider: 'x_ads', currency: 'CLP', caps: clpCaps })).toEqual([]);
  });

  it('reports budget_decimals cleanly instead of throwing on malformed dailyBudget strings', () => {
    const usdCaps: PlanContext['caps'] = [{ scope: 'org', adAccountId: null, period: 'daily', amount: '100', currency: 'USD' }];
    for (const bad of ['not-a-number', '10..5', '   ', 'Infinity', 'NaN']) {
      const res = validatePlan({ ...baseNoPage, dailyBudget: bad }, { ...context, provider: 'google_ads', currency: 'USD', caps: usdCaps });
      expect(res.maxSpend, bad).toBeNull();
      expect(res.issues.map((i) => `${i.severity}:${i.code}`), bad).toContain('error:budget_decimals');
    }
  });

  it('blocks private IP, localhost, internal host, and javascript destination URLs and lints prohibited claims and VND floor (#13370)', () => {
    for (const unsafeUrl of [
      'javascript:alert(1)',
      'https://localhost/landing',
      'https://127.0.0.1/landing',
      'https://10.0.0.1/landing',
      'https://192.168.1.5/landing',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/landing',
      'https://[::127.0.0.1]/landing',
      'https://[64:ff9b::127.0.0.1]/landing',
      'https://service.internal/landing',
    ]) {
      expect(codes({ ...plan, linkUrl: unsafeUrl }), unsafeUrl).toContain('error:link_unsafe');
    }

    expect(
      codes({
        ...plan,
        variants: [{ headline: 'Cam kết lãi 100%', primaryText: 'MUA NGAY HÔM NAY KẺO LỠ!!!', callToAction: 'learn_more' }],
      }),
    ).toEqual(['warning:policy_prohibited_claim', 'warning:policy_excessive_caps']);

    for (const claim of ['Đặc trị dứt điểm nám da', 'Đầu tư lãi suất 100% mỗi tháng', 'Cam kết không bao giờ thua lỗ']) {
      expect(
        codes({
          ...plan,
          variants: [{ headline: 'Ưu đãi tháng này', primaryText: claim, callToAction: 'learn_more' }],
        }),
        claim,
      ).toContain('warning:policy_prohibited_claim');
    }

    expect(codes({ ...plan, dailyBudget: '24999' })).toContain('warning:vnd_budget_below_floor');
    expect(codes({ ...plan, dailyBudget: '25000' })).not.toContain('warning:vnd_budget_below_floor');
  });
});
