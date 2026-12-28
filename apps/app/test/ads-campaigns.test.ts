// SPDX-License-Identifier: AGPL-3.0-only
// The campaign builder's small rules (W1c, #2295): the address params, the form a draft is edited in and its way back to the plan, the format problems found
// before a save, the largest amount a plan can spend (exact), what a Social post pre-fills, which fields still count as drafted by the AI coworker, and the
// words for every finding of local validation and every refusal of the AI coworker, in both languages.
import { describe, expect, it } from 'vitest';
import type { AdsCampaignPlanDraft, AdsLaunchObjectView, AdsLaunchView, AdsPlanIssue } from '@ludy/kernel-contract';
import { translatorFor } from '../src/i18n/runtime.ts';
import {
  badLocationIndex,
  cutAt,
  defaultCallToAction,
  draftedFields,
  emptyForm,
  flightDays,
  formForDay,
  formFromPost,
  formProblems,
  formToPlan,
  isDirty,
  issueText,
  launchObjectLevelText,
  launchObjectStatusText,
  launchObjectStatusVariant,
  launchReasonText,
  maxSpendHint,
  maxSpendOf,
  parseCampaignsSearch,
  parseInterests,
  planToForm,
  refusalText,
  reviewReasonText,
  statesReadNote,
  startFromPost,
  variantCounters,
} from '../src/lib/ads-campaigns.ts';

const ID = '3f2b8c1e-4d5a-4e6f-8a9b-0c1d2e3f4a5b';

const plan = (over: Partial<AdsCampaignPlanDraft> = {}): AdsCampaignPlanDraft => ({
  name: 'Khai trương chi nhánh',
  objective: 'traffic',
  dailyBudget: '100000',
  startOn: '2026-11-10',
  endOn: '2026-11-16',
  targeting: { locations: [{ country: 'VN', region: 'Hà Nội' }], ageMin: 22, ageMax: 45, gender: 'all', interests: ['cà phê', 'ẩm thực'] },
  linkUrl: 'https://example.com/khai-truong',
  pageConnectionId: null,
  sourcePostId: null,
  mediaFileId: null,
  variants: [{ headline: 'Khai trương', primaryText: 'Mời bạn ghé thử.', callToAction: 'learn_more' }],
  ...over,
});

describe('parseCampaignsSearch', () => {
  it('keeps a draft and an account id, lower-cased, and drops anything else', () => {
    expect(parseCampaignsSearch({ draft: ID.toUpperCase(), account: ID })).toEqual({ draft: ID, account: ID });
    expect(parseCampaignsSearch({ draft: 'nope', account: 5, other: 'x' })).toEqual({});
  });

  it('keeps a start day picked on the Social calendar, and ask only with it (W5 slice 2, #6575)', () => {
    expect(parseCampaignsSearch({ start: '2027-03-10' })).toEqual({ start: '2027-03-10' });
    expect(parseCampaignsSearch({ start: '2027-03-10', ask: true })).toEqual({ start: '2027-03-10', ask: true });
    expect(parseCampaignsSearch({ start: '2027-03-10', ask: 'true' })).toEqual({ start: '2027-03-10', ask: true });
    expect(parseCampaignsSearch({ start: '2027-03-10', ask: 1 })).toEqual({ start: '2027-03-10', ask: true });
    expect(parseCampaignsSearch({ start: '2027-03-10', ask: '1' })).toEqual({ start: '2027-03-10', ask: true });
    expect(parseCampaignsSearch({ start: '2027-03-10', ask: '0' })).toEqual({ start: '2027-03-10' });
    expect(parseCampaignsSearch({ ask: true })).toEqual({});
  });

  it('drops a start that is not a calendar day, so the screen falls back to a new plan', () => {
    for (const start of ['2027-02-30', '10/03/2027', '2027-3-1', '', 20270310, null]) expect(parseCampaignsSearch({ start, ask: true })).toEqual({});
  });
});

describe('formForDay', () => {
  it('fills in only the first day of a new plan', () => {
    const form = formForDay('2027-03-10');
    expect(form.startOn).toBe('2027-03-10');
    expect(form.endOn).toBe('');
    expect(form.dailyBudget).toBe('');
    expect(form.name).toBe('');
    expect(form.objective).toBe('traffic');
    expect({ ...form, startOn: '' }).toEqual(emptyForm('traffic'));
  });
});

describe('the form and its plan', () => {
  it('turns a plan into a form and back to the same plan', () => {
    const p = plan({ sourcePostId: ID });
    expect(formToPlan(planToForm(p))).toEqual(p);
  });

  it('leaves a text with nothing typed out, and the audience whole or null', () => {
    const form = { ...emptyForm('messenger'), name: 'Tin nhắn' };
    const out = formToPlan(form);
    expect(out.variants).toEqual([]);
    expect(out.dailyBudget).toBeNull();
    expect(out.targeting).toMatchObject({ locations: [{ country: 'VN' }], ageMin: 18, ageMax: 65, gender: 'all', interests: [] });
    expect(formToPlan({ ...form, ageMin: '' }).targeting).toBeNull();
  });

  it('starts a Messenger form on the Send message button and the others on their own', () => {
    expect(emptyForm('messenger').variants[0]?.callToAction).toBe('send_message');
    expect(emptyForm('engagement').variants[0]?.callToAction).toBe('no_button');
    expect(emptyForm('traffic').variants[0]?.callToAction).toBe('learn_more');
  });

  it('is dirty only when the form differs from the plan it came from', () => {
    const p = plan();
    const form = planToForm(p);
    expect(isDirty(form, p)).toBe(false);
    expect(isDirty({ ...form, name: 'Tên khác' }, p)).toBe(true);
    expect(isDirty({ ...form, name: `  ${form.name}  ` }, p)).toBe(false);
  });

  it('leaves the link out of a Messenger plan and keeps the Page for every objective, whatever the form still holds (#3864)', () => {
    const form = { ...planToForm(plan()), pageConnectionId: ID };
    for (const objective of ['traffic', 'engagement', 'messenger'] as const) {
      expect(formToPlan({ ...form, objective }), objective).toMatchObject({ pageConnectionId: ID });
    }
    expect(formToPlan(form)).toMatchObject({ linkUrl: 'https://example.com/khai-truong' });
    expect(formToPlan({ ...form, objective: 'engagement' })).toMatchObject({ linkUrl: 'https://example.com/khai-truong' });
    expect(formToPlan({ ...form, objective: 'messenger' })).toMatchObject({ linkUrl: null });
    // No Page chosen is no Page in the plan (null), which the server's validation then asks for; a switch of objective keeps the Page that was chosen.
    expect(formToPlan({ ...form, pageConnectionId: '' })).toMatchObject({ pageConnectionId: null });
    const traffic = plan({ pageConnectionId: ID });
    expect(planToForm(traffic).pageConnectionId).toBe(ID);
    expect(isDirty(planToForm(traffic), traffic)).toBe(false);
    expect(isDirty({ ...planToForm(traffic), pageConnectionId: '' }, traffic)).toBe(true);
    expect(formToPlan({ ...planToForm(traffic), objective: 'messenger' }).pageConnectionId).toBe(ID);
  });

  it('splits interests on commas and new lines and keeps a repeat for the server to warn about', () => {
    expect(parseInterests(' cà phê, ẩm thực\n du lịch ,, cà phê ')).toEqual(['cà phê', 'ẩm thực', 'du lịch', 'cà phê']);
  });
});

describe('formProblems', () => {
  it('finds nothing in a complete form and each format problem under its field', () => {
    expect(formProblems(planToForm(plan()))).toEqual({});
    const form = planToForm(plan());
    expect(formProblems({ ...form, name: ' ' }).name).toBe('nameNeeded');
    expect(formProblems({ ...form, dailyBudget: '0' }).dailyBudget).toBe('budgetFormat');
    expect(formProblems({ ...form, dailyBudget: '10.1234' }).dailyBudget).toBe('budgetFormat');
    // Vietnamese and English money (#3641): grouped and decimal forms are fine, and the plan carries the canonical decimal string.
    for (const ok of ['100.000', '100,000', '5.000.000', '100000,5']) expect(formProblems({ ...form, dailyBudget: ok }).dailyBudget, ok).toBeUndefined();
    expect(formToPlan({ ...form, dailyBudget: '5.000.000' }).dailyBudget).toBe('5000000');
    expect(formToPlan({ ...form, dailyBudget: '100000,5' }).dailyBudget).toBe('100000.5');
    expect(formProblems({ ...form, dailyBudget: '' }).dailyBudget).toBeUndefined();
    expect(formProblems({ ...form, locations: [{ country: 'Vietnam', region: '' }] }).locations).toBe('countryFormat');
    expect(formProblems({ ...form, ageMin: '17' }).age).toBe('ageFormat');
    expect(formProblems({ ...form, ageMax: '66' }).age).toBe('ageFormat');
    expect(formProblems({ ...form, linkUrl: 'http://example.com' }).linkUrl).toBe('linkFormat');
    expect(formProblems({ ...form, linkUrl: 'javascript:alert(1)' }).linkUrl).toBe('linkFormat');
    expect(formProblems({ ...form, linkUrl: 'https://127.0.0.1/admin' }).linkUrl).toBe('linkFormat');
    expect(formProblems({ ...form, linkUrl: 'https://localhost/admin' }).linkUrl).toBe('linkFormat');
    expect(formProblems({ ...form, linkUrl: 'not a link' }).linkUrl).toBe('linkFormat');
    expect(formProblems({ ...form, interests: Array.from({ length: 21 }, (_, i) => `s${i}`).join(',') }).interests).toBe('interestsFormat');
    expect(formProblems({ ...form, variants: [{ headline: 'Chỉ có tiêu đề', primaryText: '', callToAction: 'learn_more' }] }).variants).toBe('variantIncomplete');
  });

  it('does not check a link a Messenger ad does not have, so a save is never held back by a field that is not there', () => {
    const form = { ...planToForm(plan()), linkUrl: 'http://khong-an-toan.example', objective: 'messenger' as const };
    expect(formProblems(form).linkUrl).toBeUndefined();
    expect(formProblems({ ...form, objective: 'traffic' }).linkUrl).toBe('linkFormat');
  });

  it('refuses an audience without a country instead of dropping what else was typed, and names the row at fault', () => {
    const form = planToForm(plan());
    expect(formProblems({ ...form, locations: [{ country: '', region: '' }] }).locations).toBe('locationNeeded');
    expect(formProblems({ ...form, locations: [{ country: 'VN', region: '' }, { country: 'Viet', region: '' }] }).locations).toBe('countryFormat');
    expect(badLocationIndex({ locations: [{ country: 'VN', region: '' }, { country: 'Viet', region: '' }] })).toBe(1);
    expect(badLocationIndex({ locations: [{ country: '', region: '' }] })).toBe(0);
  });

  it('counts a text the way the server does, in UTF-16 units: an emoji is two', () => {
    const form = planToForm(plan());
    // 100 emoji are 200 units: over the 100 an interest may hold, though only 100 characters.
    expect(formProblems({ ...form, interests: '😀'.repeat(100) }).interests).toBe('interestsFormat');
    expect(formProblems({ ...form, interests: '😀'.repeat(50) }).interests).toBeUndefined();
  });

  it('leaves the age order and the dates to the server: they are issues, not format problems', () => {
    const form = planToForm(plan());
    expect(formProblems({ ...form, ageMin: '50', ageMax: '30' })).toEqual({});
    expect(formProblems({ ...form, startOn: '2026-11-20', endOn: '2026-11-01' })).toEqual({});
  });
});

describe('the largest amount a plan can spend', () => {
  it('is the daily budget times the days of the flight, first and last day included, exactly', () => {
    expect(flightDays('2026-11-10', '2026-11-16')).toBe(7);
    expect(flightDays('2026-11-10', '2026-11-10')).toBe(1);
    expect(flightDays('2026-11-10', '2026-11-09')).toBeNull();
    expect(flightDays('', '2026-11-09')).toBeNull();
    expect(maxSpendOf({ dailyBudget: '100000', startOn: '2026-11-10', endOn: '2026-11-16' })).toEqual({ amount: '700000', days: 7 });
    expect(maxSpendOf({ dailyBudget: '12.34', startOn: '2026-11-10', endOn: '2026-11-12' })).toEqual({ amount: '37.02', days: 3 });
    // A number JS floats would get wrong: 0.1 a day for 3 days.
    expect(maxSpendOf({ dailyBudget: '0.10', startOn: '2026-11-10', endOn: '2026-11-12' })).toEqual({ amount: '0.3', days: 3 });
  });

  it('says why it cannot be told: something is missing, or the dates and the budget are all there but the flight is not 1 to 90 days', () => {
    expect(maxSpendHint({ dailyBudget: '', startOn: '2026-11-10', endOn: '2026-11-12' })).toBe('none');
    expect(maxSpendHint({ dailyBudget: '100000', startOn: '', endOn: '2026-11-12' })).toBe('none');
    expect(maxSpendHint({ dailyBudget: '100000', startOn: '2026-11-12', endOn: '2026-11-10' })).toBe('dates');
    expect(maxSpendHint({ dailyBudget: '100000', startOn: '2026-11-01', endOn: '2027-03-01' })).toBe('dates');
  });

  it('cannot be told while a figure is missing, or the flight is backwards or longer than the most', () => {
    expect(maxSpendOf({ dailyBudget: '', startOn: '2026-11-10', endOn: '2026-11-12' })).toBeNull();
    expect(maxSpendOf({ dailyBudget: '100000', startOn: '', endOn: '2026-11-12' })).toBeNull();
    expect(maxSpendOf({ dailyBudget: '100000', startOn: '2026-11-12', endOn: '2026-11-10' })).toBeNull();
    expect(maxSpendOf({ dailyBudget: '100000', startOn: '2026-11-01', endOn: '2027-03-01' })).toBeNull();
    expect(maxSpendOf({ dailyBudget: '0', startOn: '2026-11-10', endOn: '2026-11-12' })).toBeNull();
  });
});

describe('starting from a post', () => {
  const post = { id: ID, title: 'Khai trương chi nhánh mới', body: 'Chúng tôi khai trương chi nhánh mới vào thứ Bảy này. Mời bạn ghé thử cà phê mới của quán, có nhiều ưu đãi dành riêng cho khách đến sớm trong tuần lễ khai trương.', linkUrl: 'https://example.com/khai-truong' };

  it('takes the title and the words for the request, the soft-limited texts for the ad, the link and the post id', () => {
    const start = startFromPost(post);
    expect(start.sourcePostId).toBe(ID);
    expect(start.name).toBe('Khai trương chi nhánh mới');
    expect(start.brief).toBe(`${post.title}\n\n${post.body}`);
    expect(start.headline).toBe('Khai trương chi nhánh mới');
    expect(start.primaryText.length).toBeLessThanOrEqual(125);
    expect(start.primaryText.endsWith('…')).toBe(true);
    expect(start.linkUrl).toBe('https://example.com/khai-truong');
  });

  it('uses the first line when the post has no title, keeps a request within its limit and drops a link that is not https', () => {
    const start = startFromPost({ id: ID, title: null, body: `Dòng đầu\n${'x'.repeat(2000)}`, linkUrl: 'http://example.com' });
    expect(start.name).toBe('Dòng đầu');
    expect(start.headline).toBe('Dòng đầu');
    expect(start.brief.length).toBeLessThanOrEqual(1000);
    expect(start.linkUrl).toBe('');
  });

  it('makes a new form with the post id as an opaque reference and never the post text outside the texts', () => {
    const form = formFromPost(startFromPost(post), 'engagement');
    expect(form.sourcePostId).toBe(ID);
    expect(form.objective).toBe('engagement');
    expect(form.variants[0]?.callToAction).toBe('no_button');
    expect(formToPlan(form).sourcePostId).toBe(ID);
  });

  it('counts the request in UTF-16 units and never cuts an emoji in two', () => {
    const start = startFromPost({ id: ID, title: null, body: `${'a'.repeat(998)}😀😀😀 sau`, linkUrl: null });
    expect(start.brief.length).toBeLessThanOrEqual(1000);
    // A lone half of a pair cannot be encoded: this throws if one was left.
    expect(() => encodeURIComponent(start.brief)).not.toThrow();
    expect(cutAt('😀😀😀😀', 4)).toBe('😀…');
  });

  it('cuts at a word with an ellipsis and leaves a short text alone', () => {
    expect(cutAt('một hai ba bốn năm', 12)).toBe('một hai ba…');
    expect(cutAt('  ngắn  ', 12)).toBe('ngắn');
  });
});

describe('the fields still drafted by the AI coworker', () => {
  const draft = { plan: plan(), aiFields: ['name', 'dailyBudget', 'targeting', 'variants'] };

  it('are all of them while the form is as drafted', () => {
    expect(draftedFields(planToForm(draft.plan), draft)).toEqual(['name', 'dailyBudget', 'targeting', 'variants']);
  });

  it('leave out a field the AI coworker left empty: there is nothing of its there', () => {
    const empty = { plan: plan({ linkUrl: null }), aiFields: ['name', 'linkUrl'] };
    expect(draftedFields(planToForm(empty.plan), empty)).toEqual(['name']);
  });

  it('lose a field the person changed, and only that one', () => {
    const form = { ...planToForm(draft.plan), dailyBudget: '200000' };
    expect(draftedFields(form, draft)).toEqual(['name', 'targeting', 'variants']);
    const edited = { ...planToForm(draft.plan), variants: [{ headline: 'Khác', primaryText: 'Chữ khác.', callToAction: 'learn_more' as const }] };
    expect(draftedFields(edited, draft)).toEqual(['name', 'dailyBudget', 'targeting']);
  });
});

const ISSUES: AdsPlanIssue[] = [
  { code: 'missing_field', severity: 'error', field: 'dailyBudget', params: {} },
  { code: 'end_before_start', severity: 'error', field: 'endOn', params: {} },
  { code: 'start_in_past', severity: 'error', field: 'startOn', params: { today: '2026-11-03' } },
  { code: 'flight_too_long', severity: 'error', field: 'endOn', params: { days: 120, max: 90 } },
  { code: 'age_range', severity: 'error', field: 'targeting', params: {} },
  { code: 'interests_repeated', severity: 'warning', field: 'targeting', params: {} },
  { code: 'headline_long', severity: 'warning', field: 'variants', params: { variant: 2, soft: 40 } },
  { code: 'primary_text_long', severity: 'warning', field: 'variants', params: { variant: 1, soft: 125 } },
  { code: 'messenger_call_to_action', severity: 'warning', field: 'variants', params: { variant: 1 } },
  { code: 'page_not_found', severity: 'error', field: 'pageConnectionId', params: {} },
  { code: 'account_currency_unknown', severity: 'error', field: null, params: {} },
  { code: 'budget_decimals', severity: 'error', field: 'dailyBudget', params: { currency: 'VND', decimals: 0 } },
  { code: 'cap_currency', severity: 'error', field: 'dailyBudget', params: { currency: 'VND' } },
  { code: 'no_cap', severity: 'error', field: null, params: {} },
  { code: 'daily_cap_exceeded', severity: 'error', field: 'dailyBudget', params: { scope: 'org' } },
  { code: 'monthly_cap_exceeded', severity: 'error', field: 'dailyBudget', params: { scope: 'org', month: '2026-11' } },
  { code: 'writing_off', severity: 'error', field: null, params: {} },
  { code: 'account_not_enabled', severity: 'error', field: null, params: {} },
  { code: 'launches_blocked', severity: 'error', field: null, params: {} },
];
const REFUSALS = ['AI_OFF', 'AI_BUDGET', 'RATE_LIMITED', 'AI_ERROR', 'INVALID', 'EMPTY', 'FIGURES', 'LINK', 'EXPIRED'];

describe.each(['en', 'vi'] as const)('the words in %s', (locale) => {
  const t = translatorFor(locale);

  it('say every finding of local validation in a sentence, never as its code', () => {
    for (const issue of ISSUES) {
      const sentence = issueText(issue, t);
      expect(sentence, issue.code).not.toBe(issue.code);
      expect(sentence, issue.code).not.toMatch(/[{}]/);
      expect(sentence.length, issue.code).toBeGreaterThan(10);
    }
  });

  it('say every refusal of the AI coworker, and the general line for one this build does not know', () => {
    const lines = REFUSALS.map((code) => refusalText(code, t));
    expect(new Set(lines).size).toBe(REFUSALS.length);
    for (const line of lines) expect(line).not.toMatch(/[{}]/);
    expect(refusalText('SOMETHING_NEW', t)).toBe(refusalText(null, t));
    // The meter's refusal says the AI budget of the month is used up and that the rest keeps working.
    expect(refusalText('AI_BUDGET', t)).toMatch(locale === 'en' ? /budget/i : /ngân sách/i);
  });

  it('name the numbers a finding is about', () => {
    expect(issueText(ISSUES[3]!, t)).toContain('90');
    expect(issueText(ISSUES[3]!, t)).toContain('120');
    expect(issueText(ISSUES[2]!, t)).toContain('2026-11-03');
    expect(issueText(ISSUES[6]!, t)).toContain('40');
    expect(issueText(ISSUES[0]!, t)).not.toBe(issueText({ ...ISSUES[0]!, field: 'startOn' }, t));
  });

  it('show a day and a month the way the reader writes them, not as stored', () => {
    const date = (day: string) => day.split('-').reverse().join('/');
    expect(issueText(ISSUES[2]!, t, date)).toContain('03/11/2026');
    expect(issueText(ISSUES[2]!, t)).toContain('2026-11-03');
    expect(issueText(ISSUES[15]!, t)).toContain('11/2026');
    expect(issueText(ISSUES[15]!, t)).not.toContain('2026-11');
  });

  it('show a code this build does not know as it is, so a newer server never hides a finding', () => {
    expect(issueText({ code: 'brand_new_rule', severity: 'error', field: null, params: {} }, t)).toBe('brand_new_rule');
  });

  it('say every launch stop or failure reason in plain words, and keep an unknown code visible', () => {
    const reasons = [
      'platform_refused',
      'token_expired',
      'cannot_run_ads',
      'targeting_unknown',
      'zone_unknown',
      'page_inactive',
      'cap_lowered',
      'reconcile_unclear',
      'object_missing',
      'step_failed',
      'page_required',
      'objective_unsupported',
      'currency_unsupported',
      'media_unsupported',
      'flight_over',
      'plan_changed',
    ];
    for (const r of reasons) {
      const text = launchReasonText(r, t);
      expect(text, r).not.toBe(r);
      expect(text, r).not.toMatch(/[{}]/);
      expect(text.length, r).toBeGreaterThan(8);
    }
    expect(launchReasonText('future_server_reason', t)).toBe('future_server_reason');
    expect(launchReasonText(null, t)).toBe('-');
    for (const lvl of ['campaign', 'ad_set', 'creative', 'ad'] as const) {
      expect(launchObjectLevelText(lvl, t)).not.toMatch(/[{}]/);
    }
  });
});

describe('the status the platform reports for an object a launch made (#3301)', () => {
  const en = translatorFor('en');
  const vi = translatorFor('vi');
  const object = (effectiveStatus: string | null, reviewReason: string | null, level: AdsLaunchObjectView['level'] = 'ad'): AdsLaunchObjectView => ({ slot: 'ad_1', level, externalId: 'ad_1', name: 'x', effectiveStatus, reviewReason });
  const live = { state: 'live' } as AdsLaunchView;
  const launching = { state: 'launching' } as AdsLaunchView;

  it('words the statuses Ludy knows with the reason of a review, in both languages', () => {
    expect(launchObjectStatusText(object('PENDING_REVIEW', 'in_review'), launching, en)).toBe('In review (the platform is reviewing it)');
    expect(launchObjectStatusText(object('PENDING_REVIEW', 'in_review'), launching, vi)).toBe('Đang chờ duyệt (nền tảng đang xem xét)');
    expect(launchObjectStatusText(object('DISAPPROVED', 'feedback_personal_attributes'), live, en)).toBe('Rejected (review reason: personal attributes)');
    expect(launchObjectStatusText(object('WITH_ISSUES', 'issue_1359188'), live, en)).toBe('With issues (platform issue code 1359188)');
    expect(launchObjectStatusText(object('DISAPPROVED', 'issue_1487079'), live, vi)).toBe('Bị từ chối (mã vấn đề 1487079 của nền tảng)');
    expect(launchObjectStatusText(object('DELETED', 'deleted_at_platform'), live, en)).toBe('Deleted on the platform (no longer on the platform)');
    expect(launchObjectStatusText(object('ACTIVE', null), live, en)).toBe('Active');
    expect(launchObjectStatusText(object('PAUSED', null), live, vi)).toBe('Tạm dừng');
    for (const s of ['ACTIVE', 'PAUSED', 'ARCHIVED', 'PENDING_REVIEW', 'IN_PROCESS', 'PREAPPROVED', 'DISAPPROVED', 'WITH_ISSUES', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED', 'PENDING_BILLING_INFO', 'DELETED']) {
      for (const t of [en, vi]) {
        const text = launchObjectStatusText(object(s, null), live, t);
        expect(text, s).not.toBe(s);
        expect(text, s).not.toMatch(/[{}]/);
      }
    }
  });

  it('shows a status or a reason this build does not know as the text it is, never as markup, and falls back to the launch when nothing was read', () => {
    expect(launchObjectStatusText(object('SOMETHING_NEW', null), live, en)).toBe('SOMETHING_NEW');
    expect(reviewReasonText('a_new_code', en)).toBe('a_new_code');
    expect(reviewReasonText('feedback_a_b', en)).toBe('review reason: a b');
    expect(launchObjectStatusText(object(null, null), live, en)).toBe('Active');
    expect(launchObjectStatusText(object(null, null, 'creative'), live, en)).toBe('Paused');
    expect(launchObjectStatusText(object(null, null), launching, en)).toBe('Paused');
  });

  it('colours a rejected or troubled object red, one in review amber and a delivering one green', () => {
    expect(launchObjectStatusVariant(object('DISAPPROVED', 'x'), live)).toBe('destructive');
    expect(launchObjectStatusVariant(object('WITH_ISSUES', null), live)).toBe('destructive');
    expect(launchObjectStatusVariant(object('PENDING_REVIEW', 'in_review'), launching)).toBe('warning');
    expect(launchObjectStatusVariant(object('ACTIVE', null), live)).toBe('success');
    expect(launchObjectStatusVariant(object('ACTIVE', null), launching)).toBe('outline');
    expect(launchObjectStatusVariant(object('PAUSED', null), live)).toBe('outline');
    expect(launchObjectStatusVariant(object(null, null), live)).toBe('success');
    expect(launchObjectStatusVariant(object(null, null, 'creative'), live)).toBe('outline');
  });
});

describe('when Ludy last asked the platform (#3419)', () => {
  const en = translatorFor('en');
  const vi = translatorFor('vi');
  const at = (value: string) => `<${value}>`;
  const launchOf = (over: Partial<AdsLaunchView>) => ({ provider: 'meta_ads', statesReadAt: null, statesReadOk: null, ...over }) as AdsLaunchView;

  it('is no line for a launch never read', () => {
    expect(statesReadNote(launchOf({}), en, at)).toBeNull();
    expect(statesReadNote(launchOf({ statesReadAt: null, statesReadOk: true }), en, at)).toBeNull();
  });

  it('names the platform from the provider and the time, in both languages', () => {
    const ok = launchOf({ statesReadAt: '2026-11-15T03:04:00.000Z', statesReadOk: true });
    expect(statesReadNote(ok, en, at)).toEqual({ text: 'Asked Meta at <2026-11-15T03:04:00.000Z>', failed: false });
    expect(statesReadNote(ok, vi, at)).toEqual({ text: 'Đã hỏi Meta lúc <2026-11-15T03:04:00.000Z>', failed: false });
  });

  it('says a failed read and that the state shown is the last known one', () => {
    const failed = launchOf({ statesReadAt: '2026-11-15T03:04:00.000Z', statesReadOk: false });
    expect(statesReadNote(failed, en, at)).toEqual({ text: 'Could not ask Meta at <2026-11-15T03:04:00.000Z>; showing the last known state', failed: true });
    expect(statesReadNote(failed, vi, at)?.text).toContain('đang hiện trạng thái đã biết gần nhất');
  });

  it('says "the ad platform" for the sandbox and for a launch with no provider, never the provider id', () => {
    for (const provider of ['sandbox_ads', '']) {
      const note = statesReadNote(launchOf({ provider, statesReadAt: '2026-11-15T03:04:00.000Z', statesReadOk: true }), en, at);
      expect(note?.text).toBe('Asked the ad platform at <2026-11-15T03:04:00.000Z>');
      expect(statesReadNote(launchOf({ provider, statesReadAt: '2026-11-15T03:04:00.000Z', statesReadOk: true }), vi, at)?.text).toContain('nền tảng quảng cáo');
    }
  });
});

describe('multi-platform campaign builder helpers and copy (W6d, #9085)', () => {
  it('adapts default CTA, formToPlan, formProblems and startFromPost per provider', () => {
    expect(defaultCallToAction('traffic', 'google_ads')).toBe('no_button');
    expect(defaultCallToAction('traffic', 'x_ads')).toBe('no_button');
    expect(defaultCallToAction('traffic', 'tiktok_ads')).toBe('learn_more');
    expect(emptyForm(undefined, 'google_ads').variants[0]?.callToAction).toBe('no_button');
    expect(planToForm({ ...plan(), variants: [] }, 'google_ads').variants[0]?.callToAction).toBe('no_button');
    expect(planToForm({ ...plan(), variants: [] }, 'x_ads').variants[0]?.callToAction).toBe('no_button');

    // Non-Meta formToPlan clears any leftover pageConnectionId and keeps linkUrl even if objective changed.
    const raw = { ...planToForm(plan({ pageConnectionId: ID })), linkUrl: 'https://example.com/offer' };
    expect(formToPlan(raw, 'google_ads').pageConnectionId).toBeNull();
    expect(formToPlan(raw, 'tiktok_ads').pageConnectionId).toBeNull();
    expect(formToPlan({ ...raw, objective: 'messenger' }, 'x_ads').linkUrl).toBe('https://example.com/offer');

    // Credential-bearing or non-https links fail formProblems.
    expect(formProblems({ ...raw, linkUrl: 'https://user:pass@example.com/offer' }, 'google_ads').linkUrl).toBe('linkFormat');

    // Post pre-fill honors Google (30/90) and TikTok (100/100) limits.
    const longPost = { id: ID, title: 'T'.repeat(80), body: 'B'.repeat(200), linkUrl: 'https://example.com/p' };
    const googleStart = startFromPost(longPost, 'google_ads');
    expect(googleStart.headline.length).toBeLessThanOrEqual(30);
    expect(googleStart.primaryText.length).toBeLessThanOrEqual(90);
    const tiktokStart = startFromPost(longPost, 'tiktok_ads');
    expect(tiktokStart.headline.length).toBeLessThanOrEqual(100);
    expect(tiktokStart.primaryText.length).toBeLessThanOrEqual(100);
  });

  it('computes live per-variant and X combined tweet counters', () => {
    expect(variantCounters({ headline: 'H'.repeat(31), primaryText: 'P'.repeat(91) }, 'google_ads')).toEqual({
      headline: { count: 31, max: 30, hard: false, over: true },
      primaryText: { count: 91, max: 90, hard: false, over: true },
      combined: null,
    });
    expect(variantCounters({ headline: 'H'.repeat(101), primaryText: 'P'.repeat(100) }, 'tiktok_ads')).toEqual({
      headline: { count: 101, max: 100, hard: true, over: true },
      primaryText: { count: 100, max: 100, hard: true, over: false },
      combined: null,
    });
    expect(variantCounters({ headline: 'H'.repeat(56), primaryText: 'P'.repeat(200) }, 'x_ads')).toMatchObject({
      combined: { count: 281, max: 280, hard: true, over: true },
    });
  });

  it('translates every multi-platform validation issue, launch reason and synced platform status in EN and VI', () => {
    const newIssues: AdsPlanIssue[] = [
      { code: 'objective_unsupported', severity: 'error', field: 'objective', params: { objective: 'messenger', provider: 'google_ads' } },
      { code: 'media_unsupported', severity: 'error', field: 'mediaFileId', params: { provider: 'x_ads' } },
      { code: 'link_unsafe', severity: 'error', field: 'linkUrl', params: {} },
      { code: 'age_bucket_unsupported', severity: 'error', field: 'targeting', params: { ageMin: 26, ageMax: 34 } },
      { code: 'headline_too_long', severity: 'error', field: 'variants', params: { variant: 1, max: 100 } },
      { code: 'primary_text_too_long', severity: 'error', field: 'variants', params: { variant: 2, max: 100 } },
      { code: 'x_post_too_long', severity: 'error', field: 'variants', params: { variant: 1, count: 290, max: 280 } },
      { code: 'call_to_action_unsupported', severity: 'error', field: 'variants', params: { variant: 1, provider: 'tiktok_ads' } },
      { code: 'currency_unsupported', severity: 'error', field: null, params: { currency: 'CLP', provider: 'google_ads' } },
      { code: 'budget_too_high', severity: 'error', field: 'dailyBudget', params: { currency: 'USD', max: '9223372036854.77' } },
      { code: 'missing_field', severity: 'error', field: 'objective', params: {} },
      { code: 'missing_field', severity: 'error', field: 'mediaFileId', params: {} },
      { code: 'policy_prohibited_claim', severity: 'warning', field: 'variants', params: { variant: 1 } },
      { code: 'policy_excessive_caps', severity: 'warning', field: 'variants', params: { variant: 1 } },
      { code: 'vnd_budget_below_floor', severity: 'warning', field: 'dailyBudget', params: { floor: '25000', currency: 'VND' } },
    ];
    for (const locale of ['en', 'vi'] as const) {
      const t = translatorFor(locale);
      for (const item of newIssues) {
        const text = issueText(item, t);
        expect(text, `${locale}:${item.code}`).not.toBe(item.code);
        expect(text, `${locale}:${item.code}`).not.toMatch(/[{}]/);
        expect(text, `${locale}:${item.code}`).not.toContain('google_ads');
        expect(text, `${locale}:${item.code}`).not.toContain('tiktok_ads');
        expect(text, `${locale}:${item.code}`).not.toContain('x_ads');
      }
      expect(launchReasonText('link_url_required', t)).not.toBe('link_url_required');
      expect(launchReasonText('link_url_invalid', t)).not.toBe('link_url_invalid');
      expect(launchReasonText('call_to_action_unsupported', t)).not.toBe('call_to_action_unsupported');
      const live = { state: 'live' } as AdsLaunchView;
      for (const s of ['ENABLED', 'ELIGIBLE', 'LIMITED', 'NOT_ELIGIBLE', 'MISCONFIGURED', 'PENDING', 'DRAFT', 'ENDED', 'REMOVED', 'CAMPAIGN_STATUS_DELIVERY_OK', 'ADGROUP_STATUS_NOT_START', 'AD_STATUS_DELETE']) {
        const obj: AdsLaunchObjectView = { slot: 'ad_1', level: 'ad', externalId: '1', name: 'x', effectiveStatus: s, reviewReason: null };
        expect(launchObjectStatusText(obj, live, t), `${locale}:${s}`).not.toBe(s);
      }
      for (const reason of ['disapproved', 'area_of_interest_only', 'not_servable', 'campaign_paused', 'ad_group_paused', 'x_campaign_paused']) {
        const rendered = reviewReasonText(reason, t);
        expect(rendered, `${locale}:${reason}`).not.toBe(reason);
        expect(rendered, `${locale}:${reason}`).not.toMatch(/[{}]/);
      }
    }
    const live = { state: 'live' } as AdsLaunchView;
    expect(launchObjectStatusVariant({ slot: 'ad_1', level: 'ad', externalId: '1', name: 'x', effectiveStatus: 'ELIGIBLE', reviewReason: null }, live)).toBe('success');
    expect(launchObjectStatusVariant({ slot: 'ad_1', level: 'ad', externalId: '1', name: 'x', effectiveStatus: 'NOT_ELIGIBLE', reviewReason: null }, live)).toBe('destructive');
    expect(launchObjectStatusVariant({ slot: 'ad_1', level: 'ad', externalId: '1', name: 'x', effectiveStatus: 'LIMITED', reviewReason: null }, live)).toBe('warning');
  });
});
