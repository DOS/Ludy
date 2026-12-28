// SPDX-License-Identifier: AGPL-3.0-only
// The consent gate of the meetings feature (ADR-0047 point 6, plan section 7). A recording starts only when the member
// named the meeting, chose how the participants were told and confirmed they agreed; creating the meeting is what stores
// that consent on the server, and no capture is opened before it. The same rule as the app's recorder (`startBlocker`),
// checked again in the background worker so a popup cannot skip it.
import { startBlocker } from '@ludy/meeting-recorder';

// `in_call_chat`: the recorder pasted the recording notice in the call's chat (A1, #3159).
// Every allowlist below is frozen and backed by a private Set snapshot, so mutating the exported array at runtime can
// never widen what the gate accepts (#10982).
export const CONSENT_METHODS = Object.freeze(['told_at_start', 'in_invite', 'in_writing', 'in_call_chat'] as const);
export type ConsentMethod = (typeof CONSENT_METHODS)[number];
// Default 1-click consent method under standard org policy (owner decision 2026-12-18, #9906).
export const DEFAULT_STANDARD_CONSENT_METHOD: ConsentMethod = 'told_at_start';
// Written methods accepted under strict org policy (A2, #3160).
export const WRITTEN_CONSENT_METHODS = Object.freeze(['in_invite', 'in_writing', 'in_call_chat'] as const) satisfies readonly ConsentMethod[];
export type WrittenConsentMethod = (typeof WRITTEN_CONSENT_METHODS)[number];

const CONSENT_METHOD_SET: ReadonlySet<string> = new Set<string>(CONSENT_METHODS);
const WRITTEN_CONSENT_METHOD_SET: ReadonlySet<string> = new Set<string>(WRITTEN_CONSENT_METHODS);

export function isConsentMethod(value: unknown): value is ConsentMethod {
  return typeof value === 'string' && CONSENT_METHOD_SET.has(value);
}

export function isWrittenConsentMethod(value: unknown): value is WrittenConsentMethod {
  return typeof value === 'string' && WRITTEN_CONSENT_METHOD_SET.has(value);
}

export const BUILT_IN_SUMMARY_TEMPLATES = Object.freeze(['general', 'briefing', 'customer', 'supplier', 'one_on_one'] as const);
export type BuiltInSummaryTemplate = (typeof BUILT_IN_SUMMARY_TEMPLATES)[number];
export const DEFAULT_SUMMARY_TEMPLATE: BuiltInSummaryTemplate = 'general';

export const MEETING_LANGUAGES = Object.freeze(['vi', 'en'] as const);
export type MeetingLanguage = (typeof MEETING_LANGUAGES)[number];
export const DEFAULT_MEETING_LANGUAGE: MeetingLanguage = 'vi';

export const MEETING_VISIBILITIES = Object.freeze(['attendees', 'org'] as const);
export type MeetingVisibility = (typeof MEETING_VISIBILITIES)[number];
export const DEFAULT_MEETING_VISIBILITY: MeetingVisibility = 'attendees';

const SUMMARY_TEMPLATE_SET: ReadonlySet<string> = new Set<string>(BUILT_IN_SUMMARY_TEMPLATES);
const MEETING_LANGUAGE_SET: ReadonlySet<string> = new Set<string>(MEETING_LANGUAGES);
const MEETING_VISIBILITY_SET: ReadonlySet<string> = new Set<string>(MEETING_VISIBILITIES);

export function isBuiltInSummaryTemplate(value: unknown): value is BuiltInSummaryTemplate {
  return typeof value === 'string' && SUMMARY_TEMPLATE_SET.has(value);
}

export function normalizeSummaryTemplate(raw: unknown): BuiltInSummaryTemplate {
  return isBuiltInSummaryTemplate(raw) ? raw : DEFAULT_SUMMARY_TEMPLATE;
}

export function isMeetingLanguage(value: unknown): value is MeetingLanguage {
  return typeof value === 'string' && MEETING_LANGUAGE_SET.has(value);
}

export function normalizeMeetingLanguage(raw: unknown): MeetingLanguage {
  return isMeetingLanguage(raw) ? raw : DEFAULT_MEETING_LANGUAGE;
}

export function isMeetingVisibility(value: unknown): value is MeetingVisibility {
  return typeof value === 'string' && MEETING_VISIBILITY_SET.has(value);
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
// Control and format characters, plus invisible fillers outside those classes that still render as nothing:
// Hangul fillers, Braille blank, Mongolian free variation selectors, combining grapheme joiner, variation
// selectors, line and paragraph separators, Unicode Tags, and lone UTF-16 surrogates (#10337, #10982, #11188).
const INVISIBLE_TITLE_CHARS_RE =
  /(?:[\p{Cc}\p{Cf}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\p{Variation_Selector})+/gu;
const WHITESPACE_RUN_RE = /\s+/gu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    // A revoked Proxy throws from Array.isArray: fail closed.
    return false;
  }
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    // A throwing own getter or Proxy trap reads as missing, so the gate fails closed.
    return undefined;
  }
}

// The title as a person sees it: lone surrogates stripped first (preventing surrogate fusion), whitespace runs folded
// before stripping controls so a tab or newline separates words instead of gluing them, invisible characters dropped,
// trimmed and NFC normalized. A plain NFC title comes back unchanged.
function visibleTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(WHITESPACE_RUN_RE, ' ')
    .replace(INVISIBLE_TITLE_CHARS_RE, '')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim()
    .normalize('NFC');
}

// Why a recording cannot start yet, or null. An unknown consent method counts as none.
export function consentBlocker(input: ConsentInput): ConsentBlocker {
  const raw: unknown = input;
  if (!isPlainRecord(raw)) return 'title';
  const title = visibleTitle(readOwn(raw, 'title'));
  const rawMethod = readOwn(raw, 'consentMethod');
  const method = isConsentMethod(rawMethod) ? rawMethod : '';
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
  // The title sent on start is the cleaned one, so a poisoned or NFD title never reaches the capture or the server.
  const title = visibleTitle(readOwn(raw, 'title'));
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
