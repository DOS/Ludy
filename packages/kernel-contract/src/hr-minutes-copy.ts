// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice B, O1): shared contract constants for attaching published interview or 1:1
// meeting minutes to an HR candidate or employee record.
//
// Legal sign-off gate (owner decision O1, #issuecomment-7351157432): HR_MINUTES_APPROVED_NOTICE_VERSIONS
// starts strictly empty and frozen. Each approved notice version may only be added via a reviewed pull
// request citing the recorded lawyer sign-off (#5916), keeping self-hosted defaults locked safe with zero
// external dependencies.

export const HR_MINUTES_COPY_NOTICE_VERSION = '2026-12-hrm-v1';

export const HR_MINUTES_APPROVED_NOTICE_VERSIONS: readonly string[] = Object.freeze([] as const);

export function isHrMinutesNoticeVersionApproved(
  version: string,
  approved: readonly string[] = HR_MINUTES_APPROVED_NOTICE_VERSIONS,
): boolean {
  return approved.includes(version);
}

export const HR_MINUTES_COPY_KINDS = ['interview', 'one_on_one'] as const;
export type HrMinutesCopyKind = (typeof HR_MINUTES_COPY_KINDS)[number];

export const HR_MINUTES_COPY_LANGUAGES = ['vi', 'en'] as const;
export type HrMinutesCopyLanguage = (typeof HR_MINUTES_COPY_LANGUAGES)[number];

export const HR_MINUTES_COPY_FEATURES = ['manual', 'meetings.summary', 'meetings.live_notes'] as const;
export type HrMinutesCopyFeature = (typeof HR_MINUTES_COPY_FEATURES)[number];

export const HR_MINUTES_COPY_CONSENT_METHODS = ['told_at_start', 'in_invite', 'in_writing', 'in_call_chat'] as const;
export type HrMinutesCopyConsentMethod = (typeof HR_MINUTES_COPY_CONSENT_METHODS)[number];
