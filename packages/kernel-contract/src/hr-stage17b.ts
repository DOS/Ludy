// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for HR Stage 17B (#7795, S17-2):
// Public Pre-boarding Portal (`/-/preboard#<token>`) with 1-time capability token, PDPL consent,
// SubjectVault sealed PII, 0-LLM ID OCR draft extraction, and 1-click HR approval to payroll_employee.
import { z } from 'zod';
import {
  HR_RELATIONS,
  zHrAccountNumber,
  zHrBankCode,
  zHrBirthDate,
  zHrIdentityNumber,
  zHrInsuranceNumber,
  zHrJobTitle,
  zHrTaxCode,
} from './hr.ts';
import { HR_ID_OCR_ALLOWED_MIMES, HR_ID_OCR_MAX_BASE64_CHARS } from './hr-bulk.ts';
import { zId, zLocalDate } from './schemas.ts';

const zInstant = z.iso.datetime({ offset: true });
const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_PREBOARDING_PAGE_PATH = '/-/preboard';
export const HR_PREBOARDING_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const HR_PREBOARDING_INVITE_STATUSES = ['pending', 'submitted', 'approved', 'rejected', 'revoked'] as const;
export type HrPreboardingInviteStatus = (typeof HR_PREBOARDING_INVITE_STATUSES)[number];
export const HR_PREBOARDING_PDPL_NOTICE_VERSION = '2026-pdpl-v1';
export const HR_PREBOARDING_EXPIRES_DEFAULT_HOURS = 24 * 7;
export const HR_PREBOARDING_EXPIRES_MAX_HOURS = 24 * 30;

const zPreboardingName = z.string().trim().min(1).max(200).refine(noNul, 'no NUL character');
const zPreboardingEmail = z.string().trim().email().max(320);
const zPreboardingPhone = z.string().trim().min(6).max(40).regex(/^[+0-9][0-9\s().-]{4,38}$/, 'phone number');
const zPreboardingAddress = z.string().trim().min(1).max(500).refine(noNul, 'no NUL character');
const zPreboardingWelcomeNote = z.string().trim().min(1).max(2000).refine(noNul, 'no NUL character');

// Dependent metadata stored in preboarding_invite.dependents_json without unsealed ID/tax numbers.
export const zHrPreboardingDependentInput = z.strictObject({
  fullName: zPreboardingName,
  relationship: z.enum(HR_RELATIONS),
  birthDate: zHrBirthDate.optional(),
});
export type HrPreboardingDependentInput = z.infer<typeof zHrPreboardingDependentInput>;

export const zHrPreboardingDependentView = z.strictObject({
  fullName: z.string(),
  relationship: z.enum(HR_RELATIONS),
  birthDate: zLocalDate.nullable(),
});
export type HrPreboardingDependentView = z.infer<typeof zHrPreboardingDependentView>;

export const zHrPreboardingInviteCreate = z.strictObject({
  candidateId: zId.optional(),
  jobOfferId: zId.optional(),
  employeeId: zId.optional(),
  displayName: zPreboardingName.optional(),
  email: zPreboardingEmail.optional(),
  phone: zPreboardingPhone.optional(),
  expectedStartDate: zLocalDate.optional(),
  welcomeNote: zPreboardingWelcomeNote.optional(),
  expiresInHours: z
    .number()
    .int()
    .min(1)
    .max(HR_PREBOARDING_EXPIRES_MAX_HOURS)
    .default(HR_PREBOARDING_EXPIRES_DEFAULT_HOURS),
});
export type HrPreboardingInviteCreate = z.input<typeof zHrPreboardingInviteCreate>;

export const zHrPreboardingInviteCreated = z.strictObject({
  inviteId: zId,
  token: z.string().regex(HR_PREBOARDING_TOKEN_PATTERN),
  path: z.string(),
  expiresAt: zInstant,
  status: z.literal('pending'),
});
export type HrPreboardingInviteCreated = z.infer<typeof zHrPreboardingInviteCreated>;

export const zHrPreboardingInviteList = z.strictObject({
  status: z.enum(HR_PREBOARDING_INVITE_STATUSES).optional(),
  candidateId: zId.optional(),
  jobOfferId: zId.optional(),
});
export type HrPreboardingInviteList = z.input<typeof zHrPreboardingInviteList>;

export const zHrPreboardingInviteSummary = z.strictObject({
  id: zId,
  legalEntityId: zId,
  candidateId: zId.nullable(),
  jobOfferId: zId.nullable(),
  employeeId: zId.nullable(),
  status: z.enum(HR_PREBOARDING_INVITE_STATUSES),
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  jobTitle: z.string().nullable(),
  expectedStartDate: zLocalDate.nullable(),
  welcomeNote: z.string().nullable(),
  bankCode: z.string().nullable(),
  hasNationalId: z.boolean(),
  hasTaxCode: z.boolean(),
  hasInsuranceNumber: z.boolean(),
  hasBankAccount: z.boolean(),
  dependentsCount: z.number().int().nonnegative(),
  pdplConsentAt: zInstant.nullable(),
  pdplNoticeVersion: z.string().nullable(),
  expiresAt: zInstant,
  submittedAt: zInstant.nullable(),
  reviewedAt: zInstant.nullable(),
  createdAt: zInstant,
});
export type HrPreboardingInviteSummary = z.infer<typeof zHrPreboardingInviteSummary>;

export const zHrPreboardingInviteRef = z.strictObject({
  inviteId: zId,
});
export type HrPreboardingInviteRef = z.input<typeof zHrPreboardingInviteRef>;

export const zHrPreboardingInviteDetail = zHrPreboardingInviteSummary.extend({
  address: z.string().nullable(),
  birthDate: zLocalDate.nullable(),
  nationalId: z.string().nullable(),
  taxCode: z.string().nullable(),
  insuranceNumber: z.string().nullable(),
  bankAccount: z.string().nullable(),
  dependents: z.array(zHrPreboardingDependentView),
});
export type HrPreboardingInviteDetail = z.infer<typeof zHrPreboardingInviteDetail>;

export const zHrPreboardingInviteApprove = z.strictObject({
  inviteId: zId,
  jobTitle: zHrJobTitle.optional(),
  departmentId: zId.optional(),
});
export type HrPreboardingInviteApprove = z.input<typeof zHrPreboardingInviteApprove>;

export const zHrPreboardingInviteApproveResult = z.strictObject({
  inviteId: zId,
  employeeId: zId,
  status: z.literal('approved'),
  createdEmployee: z.boolean(),
});
export type HrPreboardingInviteApproveResult = z.infer<typeof zHrPreboardingInviteApproveResult>;

export const zHrPreboardingInviteActionResult = z.strictObject({
  inviteId: zId,
  status: z.enum(HR_PREBOARDING_INVITE_STATUSES),
});
export type HrPreboardingInviteActionResult = z.infer<typeof zHrPreboardingInviteActionResult>;

export const zHrPublicPreboardingViewAsk = z.strictObject({
  token: z.string().regex(HR_PREBOARDING_TOKEN_PATTERN),
});
export type HrPublicPreboardingViewAsk = z.infer<typeof zHrPublicPreboardingViewAsk>;

export const zHrPublicPreboardingView = z.strictObject({
  orgName: z.string(),
  legalEntityName: z.string(),
  jobTitle: z.string().nullable(),
  welcomeNote: z.string().nullable(),
  expectedStartDate: zLocalDate.nullable(),
  displayName: z.string().nullable(),
  expiresAt: zInstant,
});
export type HrPublicPreboardingView = z.infer<typeof zHrPublicPreboardingView>;

export const zHrPublicPreboardingSubmitAsk = z
  .strictObject({
    token: z.string().regex(HR_PREBOARDING_TOKEN_PATTERN),
    pdplConsentAccepted: z.boolean(),
    pdplNoticeVersion: z.string().trim().min(1).max(64).default(HR_PREBOARDING_PDPL_NOTICE_VERSION),
    displayName: zPreboardingName,
    email: zPreboardingEmail.optional(),
    phone: zPreboardingPhone.optional(),
    address: zPreboardingAddress.optional(),
    birthDate: zHrBirthDate.optional(),
    nationalId: zHrIdentityNumber.optional(),
    taxCode: zHrTaxCode.optional(),
    insuranceNumber: zHrInsuranceNumber.optional(),
    bankCode: zHrBankCode.optional(),
    bankAccount: zHrAccountNumber.optional(),
    dependents: z.array(zHrPreboardingDependentInput).max(10).optional(),
  })
  .refine((v) => (v.bankCode === undefined) === (v.bankAccount === undefined), {
    message: 'bankCode and bankAccount must be provided together',
    path: ['bankAccount'],
  });
export type HrPublicPreboardingSubmitAsk = z.input<typeof zHrPublicPreboardingSubmitAsk>;

export const zHrPublicPreboardingSubmitResult = z.strictObject({
  submittedAt: zInstant,
  status: z.literal('submitted'),
});
export type HrPublicPreboardingSubmitResult = z.infer<typeof zHrPublicPreboardingSubmitResult>;

export const zHrPublicPreboardingOcrInput = z.strictObject({
  token: z.string().regex(HR_PREBOARDING_TOKEN_PATTERN),
  mimeType: z.enum(HR_ID_OCR_ALLOWED_MIMES),
  fileBase64: z.string().min(1).max(HR_ID_OCR_MAX_BASE64_CHARS),
  fileName: z.string().trim().min(1).max(200).optional(),
});
export type HrPublicPreboardingOcrInput = z.infer<typeof zHrPublicPreboardingOcrInput>;
