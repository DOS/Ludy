// SPDX-License-Identifier: AGPL-3.0-only
// What a request to open the way to spend says, in the reader's language (ADR-0043, issue #2294). The Ads screen's "waiting for
// approval" list and the Inbox card of an ads proposal word the same change the same way, from the structured change the server
// read from the proposal's payload (ads.write.state, ads.proposal.change), never from the Vietnamese title the proposal was
// written with. The amounts are decimal strings and go through the money formatter, never a number.
import type { AdsChange } from '@ludy/kernel-contract';
import type { Translate } from '../i18n/runtime.ts';
import { toUnits } from './decimal.ts';

// The change in one sentence, and the sentence that says what follows from it (for a cap, from which amount to which).
export interface AdsChangeText {
  title: string;
  detail: string;
}

// The plan fields the AI coworker may have drafted, in words (an unknown one is shown as it is). Each key is spelled out: a computed key would make the
// typed translator's key type unmanageable for the compiler.
function aiFieldText(field: string, t: Translate): string {
  switch (field) {
    case 'name':
      return t('ads.change.aiField.name');
    case 'dailyBudget':
      return t('ads.change.aiField.dailyBudget');
    case 'startOn':
      return t('ads.change.aiField.startOn');
    case 'endOn':
      return t('ads.change.aiField.endOn');
    case 'targeting':
      return t('ads.change.aiField.targeting');
    case 'linkUrl':
      return t('ads.change.aiField.linkUrl');
    case 'variants':
      return t('ads.change.aiField.variants');
    default:
      return field;
  }
}

// `canLaunch` is the server's answer for a plan to launch (ads.proposal: #3675). Only an explicit false changes the words: this deployment has no launch writer, so an
// approved plan holds its amount and nothing is created. Unknown (null, or a screen that does not ask) keeps the sentence of a launch that will happen.
export function adsChangeText(change: AdsChange, t: Translate, money: (amount: string, currency: string) => string, date: (day: string) => string = (day) => day, canLaunch: boolean | null = null): AdsChangeText {
  switch (change.change) {
    case 'write_enable':
      return { title: t('ads.change.writeEnable'), detail: t('ads.change.writeEnableDetail') };
    case 'account_enable':
      return { title: t('ads.change.accountEnable', { name: change.adAccountName }), detail: t('ads.change.accountEnableDetail') };
    case 'launches_unblock':
      return { title: t('ads.change.launchesUnblock'), detail: t('ads.change.launchesUnblockDetail') };
    case 'cap_set': {
      const period = change.period === 'daily' ? t('ads.write.capDaily') : t('ads.write.capMonthly');
      const amount = money(change.amount, change.currency);
      const title = change.scope === 'account' ? t('ads.change.capSetAccount', { period, name: change.adAccountName ?? '' }) : t('ads.change.capSetOrg', { period });
      // The cap in force when it was asked for, in its own currency (it may differ from the new one).
      const detail = change.previous === null ? t('ads.change.capFirst', { amount }) : t('ads.change.capFromTo', { previous: money(change.previous, change.previousCurrency ?? change.currency), amount });
      return { title, detail };
    }
    case 'campaign_launch':
      // The plan's name and account, and what the approver signs: the largest amount, the days and the daily budget, in the account's currency.
      // A plan the AI coworker drafted says so, with the fields it drafted that nobody has changed since (AI output is tainted: DESIGN.md 2).
      const spend = t(canLaunch === false ? 'ads.change.campaignLaunchHeldDetail' : 'ads.change.campaignLaunchDetail', { amount: money(change.amount, change.currency), days: change.days, daily: money(change.plan.dailyBudget, change.currency), from: date(change.plan.startOn) });
      const drafted = change.aiFields.map((field) => aiFieldText(field, t));
      const ai = change.origin === 'ai' ? (drafted.length > 0 ? t('ads.change.campaignAi', { fields: drafted.join(', ') }) : t('ads.change.campaignAiEdited')) : '';
      return {
        title: t('ads.change.campaignLaunch', { name: visibleBidi(change.plan.name), account: visibleBidi(change.adAccountName) }),
        detail: ai === '' ? spend : `${spend} ${ai}`,
      };
    // What can start or raise spend on a running ad (W4, #3835): each names the largest amount the launch can spend before and with the change (the one number the approver
    // signs), the daily budget and the dates, from the structured change, never from a title.
    case 'object_resume': {
      const names = { name: visibleBidi(change.objectName), campaign: visibleBidi(change.campaignName), account: visibleBidi(change.adAccountName) };
      const amounts = { previous: money(change.previousAmount, change.currency), amount: money(change.amount, change.currency), daily: money(change.dailyBudget, change.currency), until: date(change.endOn) };
      // A resume may not add to the largest amount (the launch already holds it): then it is said as staying, not as a move from one figure to the same one.
      const same = toUnits(change.previousAmount) === toUnits(change.amount);
      return { title: t('ads.change.objectResume', names), detail: t(same ? 'ads.change.objectResumeSameDetail' : 'ads.change.objectResumeDetail', { name: names.name, ...amounts }) };
    }
    case 'budget_raise':
      return {
        title: t('ads.change.budgetRaise', { campaign: visibleBidi(change.campaignName), account: visibleBidi(change.adAccountName), from: money(change.fromBudget, change.currency), to: money(change.toBudget, change.currency) }),
        detail: t('ads.change.budgetRaiseDetail', { previous: money(change.previousAmount, change.currency), amount: money(change.amount, change.currency), to: money(change.toBudget, change.currency), until: date(change.endOn) }),
      };
    case 'schedule_extend':
      return {
        title: t('ads.change.scheduleExtend', { campaign: visibleBidi(change.campaignName), account: visibleBidi(change.adAccountName), from: date(change.fromEndOn), to: date(change.toEndOn) }),
        detail: t('ads.change.scheduleExtendDetail', { previous: money(change.previousAmount, change.currency), amount: money(change.amount, change.currency), daily: money(change.dailyBudget, change.currency), until: date(change.toEndOn) }),
      };
    case 'autopilot_policy':
      return {
        title: t('ads.change.autopilotPolicy', { account: visibleBidi(change.adAccountName) }),
        detail: change.autoPauseEnabled
          ? `${t('ads.change.autopilotPolicyDetail', {
              weeklyCap: money(change.weeklyCap, change.currency),
              monthlyCap: money(change.monthlyCap, change.currency),
              maxZeroResultSpend: money(change.maxZeroResultSpend, change.currency),
              maxShiftPct: change.maxShiftPct,
            })} ${t('ads.autopilot.autoPauseCapDisclaimer')}`
          : t('ads.change.autopilotPolicyDetailNoAutoPause', {
              weeklyCap: money(change.weeklyCap, change.currency),
              monthlyCap: money(change.monthlyCap, change.currency),
              maxShiftPct: change.maxShiftPct,
            }),
      };
  }
}

// The requests that can start or raise spend on a running ad (W4, #3835): their card is approved like a launch (one at a time, with the second factor), never in a batch.
export const isAdsManageChange = (change: AdsChange): change is Extract<AdsChange, { change: 'object_resume' | 'budget_raise' | 'schedule_extend' }> =>
  change.change === 'object_resume' || change.change === 'budget_raise' || change.change === 'schedule_extend';

// One line of the Ads screen's list of waiting requests: the sentence, and for a cap the amounts too.
export function adsChangeLine(change: AdsChange, t: Translate, money: (amount: string, currency: string) => string, date?: (day: string) => string, canLaunch: boolean | null = null): string {
  const { title, detail } = adsChangeText(change, t, money, date, canLaunch);
  return change.change === 'cap_set' || change.change === 'campaign_launch' || change.change === 'autopilot_policy' || isAdsManageChange(change) ? `${title} ${detail}` : title;
}

// The characters that change how text is ordered or make part of it invisible: they are shown as a visible code, never applied, so that a hostile ad text
// cannot reorder the card around it, hide behind blanks or make a link read as another (the marks of right-to-left text, the embeddings and the overrides, the
// isolates, the soft hyphen, the zero-width space, the word joiner, the byte order mark, the line and paragraph separators and the tag characters). The
// zero-width joiner and non-joiner stay: emoji and some scripts need them.
const BIDI_CONTROLS = /[\u00ad\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
export function visibleBidi(text: string): string {
  return text.replace(BIDI_CONTROLS, (ch) => `\u27e8U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}\u27e9`);
}

// How much of an ad text the card shows before the expander: characters (code points, so a surrogate pair is never cut in two) and lines (a text of many
// short lines would otherwise stand as tall as the whole plan).
export const ADS_PREVIEW_CHARS = 160;
export const ADS_PREVIEW_LINES = 4;
export interface ClampedText {
  // The text with its control characters made visible, cut when longer than the limits, with the ellipsis; the whole text when short.
  shown: string;
  // The whole text when `shown` is cut, else null: the card puts it behind an expander.
  full: string | null;
}
export function clampText(text: string, limit: number = ADS_PREVIEW_CHARS): ClampedText {
  const whole = visibleBidi(text);
  const lines = whole.split(/\r\n|\r|\n/);
  const chars = Array.from(whole);
  if (chars.length <= limit && lines.length <= ADS_PREVIEW_LINES) return { shown: whole, full: null };
  const byLines = lines.slice(0, ADS_PREVIEW_LINES).join('\n');
  const kept = Array.from(byLines).slice(0, limit).join('').trimEnd();
  return { shown: `${kept}\u2026`, full: whole };
}

export interface AdsAdPreview {
  headline: ClampedText;
  primaryText: ClampedText;
  button: string;
  mediaFileId?: string;
}

// The whole plan an approver signs, in the reader's words, read from the stored plan alone: nothing here is computed by a model, and every text is data (the card
// puts it in a text node, never in markup). `null` for a change that carries no plan.
export interface AdsPlanView {
  // The largest amount the plan can spend, the days and the daily budget: the first and loudest line of the card.
  amount: string;
  spend: string;
  objective: string;
  schedule: string;
  audience: { locations: string; age: string; gender: string; interests: string };
  placements: string;
  // Where the ad leads: the link as text (never a live anchor), or the words for a conversation with the Page.
  destination: ClampedText;
  ads: AdsAdPreview[];
}

export interface AdsPlanFormat {
  money: (amount: string, currency: string) => string;
  date: (isoDate: string) => string;
  // A country by its ISO 3166-1 alpha-2 code in the reader's language; the code itself when the name is unknown.
  country: (code: string) => string;
}

function objectiveText(objective: string, t: Translate): string {
  switch (objective) {
    case 'traffic':
      return t('ads.campaigns.objective.traffic');
    case 'engagement':
      return t('ads.campaigns.objective.engagement');
    case 'messenger':
      return t('ads.campaigns.objective.messenger');
    default:
      return objective;
  }
}

function genderText(gender: string, t: Translate): string {
  switch (gender) {
    case 'male':
      return t('ads.campaigns.genders.male');
    case 'female':
      return t('ads.campaigns.genders.female');
    default:
      return t('ads.campaigns.genders.all');
  }
}

function buttonText(cta: string, t: Translate): string {
  switch (cta) {
    case 'learn_more':
      return t('ads.campaigns.cta.learn_more');
    case 'shop_now':
      return t('ads.campaigns.cta.shop_now');
    case 'sign_up':
      return t('ads.campaigns.cta.sign_up');
    case 'contact_us':
      return t('ads.campaigns.cta.contact_us');
    case 'send_message':
      return t('ads.campaigns.cta.send_message');
    case 'no_button':
      return t('ads.campaigns.cta.no_button');
    default:
      return cta;
  }
}

export function adsChangePlan(change: AdsChange, t: Translate, fmt: AdsPlanFormat): AdsPlanView | null {
  if (change.change !== 'campaign_launch') return null;
  const { plan } = change;
  const { targeting } = plan;
  const locations = targeting.locations.map((l) => visibleBidi(l.region ? `${l.region}, ${fmt.country(l.country)}` : fmt.country(l.country))).join('; ');
  const pageName = change.pageName?.trim();
  return {
    amount: fmt.money(change.amount, change.currency),
    spend: t('ads.change.plan.spend', { days: change.days, daily: fmt.money(plan.dailyBudget, change.currency) }),
    objective: objectiveText(plan.objective, t),
    schedule: t('ads.change.plan.scheduleValue', { from: fmt.date(plan.startOn), until: fmt.date(plan.endOn) }),
    audience: {
      locations,
      age: t('ads.change.plan.ageValue', { min: String(targeting.ageMin), max: String(targeting.ageMax) }),
      gender: genderText(targeting.gender, t),
      interests: targeting.interests.length > 0 ? targeting.interests.map(visibleBidi).join(', ') : t('ads.change.plan.interestsNone'),
    },
    // The first slice has automatic placements only (plan section 3.2): the platform chooses where the ad shows.
    placements: t('ads.change.plan.placementsAutomatic'),
    // A Messenger plan names the Page the chat opens with when the server read its name (#3344), with the characters that reorder text made visible like every other
    // plan text; a change without one (an older server, a Page no longer connected) keeps the general words.
    destination: plan.linkUrl === null ? { shown: pageName ? t('ads.change.plan.messengerPage', { name: visibleBidi(pageName) }) : t('ads.change.plan.messenger'), full: null } : clampText(plan.linkUrl),
    ads: plan.variants.map((v) => {
      const resolvedMedia = v.mediaFileId === undefined ? plan.mediaFileId : v.mediaFileId;
      const mediaFileId = resolvedMedia ?? undefined;
      return {
        headline: clampText(v.headline),
        primaryText: clampText(v.primaryText),
        button: buttonText(v.callToAction, t),
        ...(mediaFileId ? { mediaFileId } : {}),
      };
    }),
  };
}
