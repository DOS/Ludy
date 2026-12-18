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

// Why a recording cannot start yet, or null. An unknown consent method counts as none.
export function consentBlocker(input: ConsentInput): ConsentBlocker {
  const method = (CONSENT_METHODS as readonly string[]).includes(input.consentMethod) ? input.consentMethod : '';
  return startBlocker({ title: input.title, consentMethod: method, consentAgreed: input.consentAgreed });
}

// Resolve the consent payload sent on start: standard orgs default to 1-click ToS/verbal consent; strict orgs require
// an explicit written consent method and confirmation checkbox (#9906).
export function resolveStartConsent(input: ConsentInput, strictOrg: boolean): ConsentInput {
  if (!strictOrg) {
    return {
      title: input.title,
      consentMethod: DEFAULT_STANDARD_CONSENT_METHOD,
      consentAgreed: true,
    };
  }
  return {
    title: input.title,
    consentMethod: isWrittenConsentMethod(input.consentMethod) ? input.consentMethod : '',
    consentAgreed: input.consentAgreed,
  };
}

// Popup start gate: standard orgs block only on missing title (1-click recording); strict orgs block until a written
// method is chosen and the consent confirmation checkbox is ticked.
export function startFormBlocker(input: ConsentInput, strictOrg: boolean): ConsentBlocker {
  return consentBlocker(resolveStartConsent(input, strictOrg));
}
