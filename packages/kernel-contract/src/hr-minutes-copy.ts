// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice B/C, O1): shared contract constants and schemas for attaching published interview
// or 1:1 meeting minutes to an HR candidate or employee record.
//
// Legal sign-off gate (owner decision O1, #issuecomment-7351157432): HR_MINUTES_APPROVED_NOTICE_VERSIONS
// starts strictly empty and frozen. Each approved notice version may only be added via a reviewed pull
// request citing the recorded lawyer sign-off (#5916), keeping self-hosted defaults locked safe with zero
// external dependencies.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const HR_MINUTES_COPY_NOTICE_VERSION = '2026-12-hrm-v1';

export const HR_MINUTES_APPROVED_NOTICE_VERSIONS: readonly string[] = Object.freeze([] as const);

export function isHrMinutesNoticeVersionApproved(version: string): boolean {
  return HR_MINUTES_APPROVED_NOTICE_VERSIONS.includes(version);
}

export const HR_MINUTES_COPY_KINDS = ['interview', 'one_on_one'] as const;
export type HrMinutesCopyKind = (typeof HR_MINUTES_COPY_KINDS)[number];

export const HR_MINUTES_COPY_LANGUAGES = ['vi', 'en'] as const;
export type HrMinutesCopyLanguage = (typeof HR_MINUTES_COPY_LANGUAGES)[number];

export const HR_MINUTES_COPY_FEATURES = ['manual', 'meetings.summary', 'meetings.live_notes'] as const;
export type HrMinutesCopyFeature = (typeof HR_MINUTES_COPY_FEATURES)[number];

export const HR_MINUTES_COPY_CONSENT_METHODS = ['told_at_start', 'in_invite', 'in_writing', 'in_call_chat'] as const;
export type HrMinutesCopyConsentMethod = (typeof HR_MINUTES_COPY_CONSENT_METHODS)[number];

export const HR_MINUTES_COPY_SOURCE_STATUSES = ['current', 'republished', 'redacted', 'erased', 'unknown'] as const;
export type HrMinutesCopySourceStatus = (typeof HR_MINUTES_COPY_SOURCE_STATUSES)[number];

const noNul = (value: string): boolean => !value.includes('\u0000');

export const zHrMinutesAttachSwitchGet = z.strictObject({});
export const zHrMinutesAttachSwitch = z.strictObject({
  enabled: z.boolean(),
});
export const zHrMinutesAttachSwitchState = z.strictObject({
  enabled: z.boolean(),
  legalSignOffReady: z.boolean(),
});
export type HrMinutesAttachSwitchState = z.infer<typeof zHrMinutesAttachSwitchState>;

export const zHrMinutesCopyActionItem = z.strictObject({
  title: z.string().max(300),
  who: z.string().max(200),
  when: z.string().max(200),
});
export type HrMinutesCopyActionItem = z.infer<typeof zHrMinutesCopyActionItem>;

export const zMeetingsAttachHrInput = z.strictObject({
  meetingId: zId,
  kind: z.enum(HR_MINUTES_COPY_KINDS),
  targetId: zId,
  consentMethod: z.enum(HR_MINUTES_COPY_CONSENT_METHODS),
  consentNoticeVersion: z.string().trim().min(1).max(20).refine(noNul, 'Control character NUL is not allowed'),
  consentSubjectName: z.string().trim().min(1).max(200).refine(noNul, 'Control character NUL is not allowed'),
  confirmed: z.literal(true),
  confirmRepeat: z.boolean().optional(),
});
export type MeetingsAttachHrInput = z.infer<typeof zMeetingsAttachHrInput>;

export const zMeetingsAttachHrResult = z.strictObject({
  copyId: zId,
  linkId: zId,
  meetingId: zId,
  kind: z.enum(HR_MINUTES_COPY_KINDS),
  targetId: zId,
  minutesKey: z.string().regex(/^[0-9a-f]{64}$/),
  replaced: z.boolean(),
});
export type MeetingsAttachHrResult = z.infer<typeof zMeetingsAttachHrResult>;

export const zMeetingsDetachHrInput = z.strictObject({
  meetingId: zId,
  copyId: zId,
});
export type MeetingsDetachHrInput = z.infer<typeof zMeetingsDetachHrInput>;

export const zMeetingsDetachHrResult = z.strictObject({
  meetingId: zId,
  copyId: zId,
  detached: z.boolean(),
});
export type MeetingsDetachHrResult = z.infer<typeof zMeetingsDetachHrResult>;

export const zMeetingsHrLinksInput = z.strictObject({
  meetingId: zId,
});
export const zMeetingsHrLinkItem = z.strictObject({
  id: zId,
  copyId: zId,
  createdAt: z.string(),
});
export type MeetingsHrLinkItem = z.infer<typeof zMeetingsHrLinkItem>;

export const zMeetingsHrLinksResult = z.strictObject({
  enabled: z.boolean(),
  legalSignOffReady: z.boolean(),
  items: z.array(zMeetingsHrLinkItem),
});
export type MeetingsHrLinksResult = z.infer<typeof zMeetingsHrLinksResult>;

export const zMeetingsHrStatusInput = z.strictObject({
  items: z
    .array(
      z.strictObject({
        copyId: zId,
        meetingId: zId,
        minutesKey: z.string().regex(/^[0-9a-f]{64}$/),
        attachedAt: z.string(),
      }),
    )
    .max(100),
});
export const zMeetingsHrStatusItem = z.strictObject({
  copyId: zId,
  status: z.enum(HR_MINUTES_COPY_SOURCE_STATUSES),
});
export const zMeetingsHrStatusResult = z.strictObject({
  items: z.array(zMeetingsHrStatusItem),
});
export type MeetingsHrStatusResult = z.infer<typeof zMeetingsHrStatusResult>;

export const zHrMinutesCopyCreateInput = z.strictObject({
  kind: z.enum(HR_MINUTES_COPY_KINDS),
  targetId: zId,
  meetingId: zId,
  language: z.enum(HR_MINUTES_COPY_LANGUAGES),
  minutesKey: z.string().regex(/^[0-9a-f]{64}$/),
  summary: z.string().trim().min(1).max(8000).refine(noNul, 'Control character NUL is not allowed'),
  decisions: z.array(z.string().max(1000).refine(noNul, 'Control character NUL is not allowed')).max(50),
  actionItems: z.array(zHrMinutesCopyActionItem).max(200),
  feature: z.enum(HR_MINUTES_COPY_FEATURES),
  consentMethod: z.enum(HR_MINUTES_COPY_CONSENT_METHODS),
  consentConfirmedAt: z.string(),
  consentNoticeVersion: z.string().trim().min(1).max(20).refine(noNul, 'Control character NUL is not allowed'),
  consentSubjectName: z.string().trim().min(1).max(200).refine(noNul, 'Control character NUL is not allowed'),
  confirmRepeat: z.boolean().optional(),
});
export type HrMinutesCopyCreateInput = z.infer<typeof zHrMinutesCopyCreateInput>;

export const zHrMinutesCopyCreateResult = z.strictObject({
  copyId: zId,
  replaced: z.boolean(),
  replacedCopyId: zId.nullable(),
});
export type HrMinutesCopyCreateResult = z.infer<typeof zHrMinutesCopyCreateResult>;

export const zHrMinutesCopyListInput = z
  .strictObject({
    kind: z.enum(HR_MINUTES_COPY_KINDS).optional(),
    candidateId: zId.optional(),
    employeeId: zId.optional(),
  })
  .refine((v) => Boolean(v.candidateId) !== Boolean(v.employeeId), 'Specify exactly one of candidateId or employeeId');
export type HrMinutesCopyListInput = z.infer<typeof zHrMinutesCopyListInput>;

export const zHrMinutesCopyGetInput = z.strictObject({
  copyId: zId,
});
export type HrMinutesCopyGetInput = z.infer<typeof zHrMinutesCopyGetInput>;

export const zHrMinutesCopyDeleteInput = z.strictObject({
  copyId: zId,
});
export type HrMinutesCopyDeleteInput = z.infer<typeof zHrMinutesCopyDeleteInput>;

export const zHrMinutesCopyDeleteResult = z.strictObject({
  copyId: zId,
  deleted: z.boolean(),
});
export type HrMinutesCopyDeleteResult = z.infer<typeof zHrMinutesCopyDeleteResult>;

export const zHrMinutesCopyView = z.strictObject({
  id: zId,
  kind: z.enum(HR_MINUTES_COPY_KINDS),
  candidateId: zId.nullable(),
  employeeId: zId.nullable(),
  meetingId: zId,
  language: z.enum(HR_MINUTES_COPY_LANGUAGES),
  minutesKey: z.string(),
  summary: z.string(),
  decisions: z.array(z.string()),
  actionItems: z.array(zHrMinutesCopyActionItem),
  feature: z.enum(HR_MINUTES_COPY_FEATURES),
  consentMethod: z.enum(HR_MINUTES_COPY_CONSENT_METHODS),
  consentConfirmedBy: zId,
  consentConfirmedByName: z.string().nullable(),
  consentConfirmedAt: z.string(),
  consentNoticeVersion: z.string(),
  consentSubjectName: z.string(),
  erasedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  sourceStatus: z.enum(HR_MINUTES_COPY_SOURCE_STATUSES),
});
export type HrMinutesCopyView = z.infer<typeof zHrMinutesCopyView>;

export const zHrMinutesCopyListResult = z.strictObject({
  items: z.array(zHrMinutesCopyView),
});
export type HrMinutesCopyListResult = z.infer<typeof zHrMinutesCopyListResult>;
