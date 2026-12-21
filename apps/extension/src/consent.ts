// SPDX-License-Identifier: AGPL-3.0-only
// The consent gate of the meetings feature (ADR-0047 point 6, plan section 7). A recording starts only when the member
// named the meeting, chose how the participants were told and confirmed they agreed; creating the meeting is what stores
// that consent on the server, and no capture is opened before it. The same rule as the app's recorder (`startBlocker`),
// checked again in the background worker so a popup cannot skip it.
import { startBlocker } from '@ludy/meeting-recorder';

// `in_call_chat`: the recorder pasted the recording notice in the call's chat (A1, #3159).
export const CONSENT_METHODS = ['told_at_start', 'in_invite', 'in_writing', 'in_call_chat'] as const;
export type ConsentMethod = (typeof CONSENT_METHODS)[number];
// Default 1-click consent method under standard org policy (owner decision 2026-12-18, #9906).
export const DEFAULT_STANDARD_CONSENT_METHOD: ConsentMethod = 'told_at_start';
// Written methods accepted under strict org policy (A2, #3160).
export const WRITTEN_CONSENT_METHODS = ['in_invite', 'in_writing', 'in_call_chat'] as const satisfies readonly ConsentMethod[];
export type WrittenConsentMethod = (typeof WRITTEN_CONSENT_METHODS)[number];

export function isWrittenConsentMethod(value: unknown): value is WrittenConsentMethod {
  return typeof value === 'string' && (WRITTEN_CONSENT_METHODS as readonly string[]).includes(value);
}

export const BUILT_IN_SUMMARY_TEMPLATES = ['general', 'briefing', 'customer', 'supplier', 'one_on_one'] as const;
export type BuiltInSummaryTemplate = (typeof BUILT_IN_SUMMARY_TEMPLATES)[number];
export const DEFAULT_SUMMARY_TEMPLATE: BuiltInSummaryTemplate = 'general';

export const MEETING_LANGUAGES = ['vi', 'en'] as const;
export type MeetingLanguage = (typeof MEETING_LANGUAGES)[number];
export const DEFAULT_MEETING_LANGUAGE: MeetingLanguage = 'vi';

export const MEETING_VISIBILITIES = ['attendees', 'org'] as const;
export type MeetingVisibility = (typeof MEETING_VISIBILITIES)[number];
export const DEFAULT_MEETING_VISIBILITY: MeetingVisibility = 'attendees';

export function isBuiltInSummaryTemplate(value: unknown): value is BuiltInSummaryTemplate {
  return typeof value === 'string' && (BUILT_IN_SUMMARY_TEMPLATES as readonly string[]).includes(value);
}

export function normalizeSummaryTemplate(raw: unknown): BuiltInSummaryTemplate {
  return isBuiltInSummaryTemplate(raw) ? raw : DEFAULT_SUMMARY_TEMPLATE;
}

export function isMeetingLanguage(value: unknown): value is MeetingLanguage {
  return typeof value === 'string' && (MEETING_LANGUAGES as readonly string[]).includes(value);
}

export function normalizeMeetingLanguage(raw: unknown): MeetingLanguage {
  return isMeetingLanguage(raw) ? raw : DEFAULT_MEETING_LANGUAGE;
}

export function isMeetingVisibility(value: unknown): value is MeetingVisibility {
  return typeof value === 'string' && (MEETING_VISIBILITIES as readonly string[]).includes(value);
}

export function normalizeMeetingVisibility(raw: unknown): MeetingVisibility {
  return isMeetingVisibility(raw) ? raw : DEFAULT_MEETING_VISIBILITY;
}

export interface ConsentInput {
  title: string;
  consentMethod: string;
  consentAgreed: boolean;
}

export type ConsentBlocker = ReturnType<typeof startBlocker>;

const LONE_SURROGATE_RE = /\p{Cs}+/gu;
const INVISIBLE_TITLE_CHARS_RE =
  /(?:[\p{Cc}\p{Cf}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\p{Variation_Selector})+/gu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function visibleTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(INVISIBLE_TITLE_CHARS_RE, '')
    .normalize('NFC')
    .trim();
}

// Why a recording cannot start yet, or null. An unknown consent method counts as none.
export function consentBlocker(input: ConsentInput): ConsentBlocker {
  const raw: unknown = input;
  if (!isPlainRecord(raw)) return 'title';
  const title = visibleTitle(readOwn(raw, 'title'));
  const rawMethod = readOwn(raw, 'consentMethod');
  const method = typeof rawMethod === 'string' && (CONSENT_METHODS as readonly string[]).includes(rawMethod) ? rawMethod : '';
  const agreed = readOwn(raw, 'consentAgreed') === true;
  return startBlocker({ title, consentMethod: method, consentAgreed: agreed });
}

// Resolve the consent payload sent on start: standard orgs default to 1-click ToS/verbal consent only when strictOrg is
// explicitly false; any other value fails closed to strict written consent and explicit boolean confirmation (#9906, #10337).
export function resolveStartConsent(input: ConsentInput, strictOrg: boolean): ConsentInput {
  const raw: unknown = input;
  if (!isPlainRecord(raw)) {
    return {
      title: '',
      consentMethod: '',
      consentAgreed: false,
    };
  }
  const rawTitle = readOwn(raw, 'title');
  const title = typeof rawTitle === 'string' ? rawTitle : '';
  if (strictOrg === false) {
    return {
      title,
      consentMethod: DEFAULT_STANDARD_CONSENT_METHOD,
      consentAgreed: true,
    };
  }
  const rawMethod = readOwn(raw, 'consentMethod');
  const rawAgreed = readOwn(raw, 'consentAgreed');
  return {
    title,
    consentMethod: isWrittenConsentMethod(rawMethod) ? rawMethod : '',
    consentAgreed: rawAgreed === true,
  };
}

// Popup start gate: standard orgs block only on missing title (1-click recording); strict orgs block until a written
// method is chosen and the consent confirmation checkbox is ticked.
export function startFormBlocker(input: ConsentInput, strictOrg: boolean): ConsentBlocker {
  return consentBlocker(resolveStartConsent(input, strictOrg));
}
