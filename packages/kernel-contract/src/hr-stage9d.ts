// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for HR Stage 9D (S9-4, #6012):
// 1) 1-time time-limited candidate interview slot-picker links (`ludy_hr.interview_booking_link`, SHA-256 token_hash only)
// 2) PDPL-consented returning-applicant detection (`erased_at IS NULL`, same org + legal entity)
// 3) Returning delta comparison metadata for Ly's `hr.recruiting_brief` (never auto-rejects).
import { z } from 'zod';
import { zTimeZone } from './calendar.ts';
import { zId } from './schemas.ts';

const zInstant = z.iso.datetime({ offset: true });
const zLocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const HR_INTERVIEW_BOOKING_PAGE_PATH = '/-/interview';
export const HR_INTERVIEW_BOOKING_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const HR_INTERVIEW_BOOKING_LINK_STATUSES = ['active', 'booked', 'cancelled', 'expired'] as const;
export type HrInterviewBookingLinkStatus = (typeof HR_INTERVIEW_BOOKING_LINK_STATUSES)[number];

export const HR_INTERVIEW_BOOKING_MIN_SLOTS = 3;
export const HR_INTERVIEW_BOOKING_MAX_SLOTS = 5;

const zBookingSlot = z
  .strictObject({
    startIso: zInstant,
    endIso: zInstant,
  })
  .refine((v) => Date.parse(v.endIso) > Date.parse(v.startIso), {
    message: 'endIso must be after startIso',
    path: ['endIso'],
  });

export const zHrInterviewBookingLinkCreate = z
  .strictObject({
    candidateId: zId,
    interviewerUserId: zId.optional(),
    slots: z.array(zBookingSlot).min(HR_INTERVIEW_BOOKING_MIN_SLOTS).max(HR_INTERVIEW_BOOKING_MAX_SLOTS),
    timeZone: zTimeZone.optional(),
    expiresInHours: z.number().int().min(1).max(24 * 14).default(72),
  })
  .refine(
    (v) => {
      const seen = new Set<string>();
      for (const s of v.slots) {
        const key = `${Date.parse(s.startIso)}:${Date.parse(s.endIso)}`;
        if (seen.has(key)) return false;
        seen.add(key);
      }
      return true;
    },
    { message: 'slots must be unique', path: ['slots'] },
  );
export type HrInterviewBookingLinkCreate = z.input<typeof zHrInterviewBookingLinkCreate>;

export const zHrInterviewBookingLinkCreated = z.strictObject({
  linkId: zId,
  candidateId: zId,
  interviewerUserId: zId,
  token: z.string().regex(HR_INTERVIEW_BOOKING_TOKEN_PATTERN),
  path: z.string(),
  timeZone: zTimeZone,
  expiresAt: zInstant,
  slots: z.array(zBookingSlot),
});
export type HrInterviewBookingLinkCreated = z.infer<typeof zHrInterviewBookingLinkCreated>;

export const zHrInterviewBookingLinkItem = z.strictObject({
  id: zId,
  candidateId: zId,
  jobOpeningId: zId.nullable(),
  interviewerUserId: zId.nullable(),
  interviewerName: z.string().nullable(),
  slots: z.array(zBookingSlot),
  timeZone: zTimeZone,
  status: z.enum(HR_INTERVIEW_BOOKING_LINK_STATUSES),
  expiresAt: zInstant,
  chosenStartsAt: zInstant.nullable(),
  chosenEndsAt: zInstant.nullable(),
  bookedEventId: zId.nullable(),
  bookedAt: zInstant.nullable(),
  cancelledAt: zInstant.nullable(),
  createdAt: zInstant,
});
export type HrInterviewBookingLinkItem = z.infer<typeof zHrInterviewBookingLinkItem>;

export const zHrInterviewBookingLinkCancel = z.strictObject({
  candidateId: zId,
  linkId: zId,
});
export type HrInterviewBookingLinkCancel = z.infer<typeof zHrInterviewBookingLinkCancel>;

export const zHrInterviewBookingLinkCancelled = z.strictObject({
  linkId: zId,
  candidateId: zId,
  status: z.literal('cancelled'),
});
export type HrInterviewBookingLinkCancelled = z.infer<typeof zHrInterviewBookingLinkCancelled>;

export const zHrPublicInterviewBookingViewAsk = z.strictObject({
  token: z.string().regex(HR_INTERVIEW_BOOKING_TOKEN_PATTERN),
});
export type HrPublicInterviewBookingViewAsk = z.infer<typeof zHrPublicInterviewBookingViewAsk>;

export const zHrPublicInterviewBookingView = z.strictObject({
  orgName: z.string(),
  openingTitle: z.string(),
  timeZone: zTimeZone,
  expiresAt: zInstant,
  slots: z.array(zBookingSlot),
});
export type HrPublicInterviewBookingView = z.infer<typeof zHrPublicInterviewBookingView>;

export const zHrPublicInterviewBookingConfirmAsk = z
  .strictObject({
    token: z.string().regex(HR_INTERVIEW_BOOKING_TOKEN_PATTERN),
    startsAt: zInstant,
    endsAt: zInstant,
  })
  .refine((v) => Date.parse(v.endsAt) > Date.parse(v.startsAt), {
    message: 'endsAt must be after startsAt',
    path: ['endsAt'],
  });
export type HrPublicInterviewBookingConfirmAsk = z.infer<typeof zHrPublicInterviewBookingConfirmAsk>;

export const zHrPublicInterviewBookingConfirmed = z.strictObject({
  openingTitle: z.string(),
  timeZone: zTimeZone,
  startsAt: zInstant,
  endsAt: zInstant,
  bookedAt: zInstant,
});
export type HrPublicInterviewBookingConfirmed = z.infer<typeof zHrPublicInterviewBookingConfirmed>;

export const HR_RETURNING_MATCH_MODES = ['email', 'phone', 'both'] as const;
export type HrReturningMatchMode = (typeof HR_RETURNING_MATCH_MODES)[number];

export const zHrReturningApplicationItem = z.strictObject({
  candidateId: zId,
  openingId: zId.nullable(),
  openingTitle: z.string().nullable(),
  stage: z.enum(['applied', 'screening', 'interview', 'offer', 'hired', 'rejected']),
  appliedAt: zInstant,
  yearsExperience: z.number().int().nullable(),
  matchedSkills: z.array(z.string()),
  scorecardCount: z.number().int().nonnegative(),
  latestRecommendation: z.enum(['strong_yes', 'yes', 'neutral', 'no']).nullable(),
  averageScore: z.string().nullable(),
  matchedBy: z.enum(HR_RETURNING_MATCH_MODES),
});
export type HrReturningApplicationItem = z.infer<typeof zHrReturningApplicationItem>;

export const zHrCandidateReturningHistory = z.strictObject({
  candidateId: zId,
  returningCount: z.number().int().nonnegative(),
  previousApplications: z.array(zHrReturningApplicationItem),
});
export type HrCandidateReturningHistory = z.infer<typeof zHrCandidateReturningHistory>;

export const zHrRecruitingReturningDelta = z.strictObject({
  previousApplicationsCount: z.number().int().positive(),
  previousStage: z.enum(['applied', 'screening', 'interview', 'offer', 'hired', 'rejected']),
  previousOpeningTitle: z.string().nullable(),
  previousAppliedDate: zLocalDate,
  newSkills: z.array(z.string()),
  removedSkills: z.array(z.string()),
  experienceDeltaYears: z.number().int().nullable(),
  previousScorecardCount: z.number().int().nonnegative(),
  previousAverageScore: z.string().nullable(),
  previousRecommendations: z.array(z.enum(['strong_yes', 'yes', 'neutral', 'no'])),
  deltaSummary: z.string(),
});
export type HrRecruitingReturningDelta = z.infer<typeof zHrRecruitingReturningDelta>;
