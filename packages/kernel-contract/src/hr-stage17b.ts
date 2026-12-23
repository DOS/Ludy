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
  zHrEmergencyContact,
  zHrIdentityNumber,
  zHrInsuranceNumber,
  zHrJobTitle,
  zHrTaxCode,
} from './hr.ts';
import { HR_ID_OCR_ALLOWED_MIMES, HR_ID_OCR_MAX_BASE64_CHARS } from './hr-bulk.ts';
import { zId, zLocalDate, zLocalizationPack } from './schemas.ts';

const zInstant = z.iso.datetime({ offset: true });
const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_PREBOARDING_PAGE_PATH = '/-/preboard';
export const HR_PREBOARDING_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const HR_PREBOARDING_INVITE_STATUSES = ['pending', 'submitted', 'approved', 'rejected', 'revoked'] as const;
export type HrPreboardingInviteStatus = (typeof HR_PREBOARDING_INVITE_STATUSES)[number];
export const HR_PREBOARDING_INVITE_KINDS = ['candidate', 'employee_self_onboarding'] as const;
export type HrPreboardingInviteKind = (typeof HR_PREBOARDING_INVITE_KINDS)[number];
export const HR_PREBOARDING_REQUESTABLE_FIELDS = [
  'birthDate',
  'phone',
  'address',
  'emergencyContact',
  'nationalId',
  'taxCode',
  'insuranceNumber',
  'bankPayout',
  'dependents',
] as const;
export type HrPreboardingRequestableField = (typeof HR_PREBOARDING_REQUESTABLE_FIELDS)[number];
export const HR_PREBOARDING_PDPL_NOTICE_VERSION = '2026-pdpl-v1';
export const HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION = '2026-global-privacy-v1';
export const HR_PREBOARDING_PRIVACY_NOTICE_VERSIONS = [
  HR_PREBOARDING_PDPL_NOTICE_VERSION,
  HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
] as const;
export type HrPreboardingPrivacyNoticeVersion = (typeof HR_PREBOARDING_PRIVACY_NOTICE_VERSIONS)[number];
export const HR_PREBOARDING_EXPIRES_DEFAULT_HOURS = 24 * 7;
export const HR_PREBOARDING_EXPIRES_MAX_HOURS = 24 * 30;

const zPreboardingName = z.string().trim().min(1).max(200).refine(noNul, 'no NUL character');
const zPreboardingEmail = z.string().trim().email().max(320);
const zPreboardingPhone = z.string().trim().min(6).max(40).regex(/^[+0-9][0-9\s().-]{4,38}$/, 'phone number');
const zPreboardingAddress = z.string().trim().min(1).max(500).refine(noNul, 'no NUL character');
const zPreboardingWelcomeNote = z.string().trim().min(1).max(2000).refine(noNul, 'no NUL character');
export const zHrPreboardingEmergencyContact = zHrEmergencyContact;
export const zHrPreboardingBankName = z.string().trim().min(1).max(120).refine(noNul, 'no NUL character');
export const zHrPreboardingBankRoutingCode = z
  .string()
  .trim()
  .min(2)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._/-]{1,39}$/, 'bank routing or SWIFT/BIC code');

export const zHrPreboardingExistingFieldFlags = z.strictObject({
  hasBirthDate: z.boolean(),
  hasPhone: z.boolean(),
  hasAddress: z.boolean(),
  hasEmergencyContact: z.boolean(),
  hasNationalId: z.boolean(),
  hasTaxCode: z.boolean(),
  hasInsuranceNumber: z.boolean(),
  hasBankPayout: z.boolean(),
});
export type HrPreboardingExistingFieldFlags = z.infer<typeof zHrPreboardingExistingFieldFlags>;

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
  inviteKind: z.enum(HR_PREBOARDING_INVITE_KINDS).optional(),
  requestedFields: z
    .array(z.enum(HR_PREBOARDING_REQUESTABLE_FIELDS))
    .max(HR_PREBOARDING_REQUESTABLE_FIELDS.length)
    .optional(),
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
  employeeId: zId.optional(),
  inviteKind: z.enum(HR_PREBOARDING_INVITE_KINDS).optional(),
});
export type HrPreboardingInviteList = z.input<typeof zHrPreboardingInviteList>;

export const zHrPreboardingInviteSummary = z.strictObject({
  id: zId,
  legalEntityId: zId,
  candidateId: zId.nullable(),
  jobOfferId: zId.nullable(),
  employeeId: zId.nullable(),
  status: z.enum(HR_PREBOARDING_INVITE_STATUSES),
  inviteKind: z.enum(HR_PREBOARDING_INVITE_KINDS).optional(),
  requestedFields: z.array(z.enum(HR_PREBOARDING_REQUESTABLE_FIELDS)).nullable().optional(),
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  jobTitle: z.string().nullable(),
  expectedStartDate: zLocalDate.nullable(),
  welcomeNote: z.string().nullable(),
  bankCode: z.string().nullable(),
  bankName: z.string().nullable().optional(),
  bankRoutingCode: z.string().nullable().optional(),
  hasEmergencyContact: z.boolean().optional(),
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
  emergencyContact: z.string().nullable().optional(),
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
  localizationPack: zLocalizationPack.optional(),
  baseCurrency: z.string().optional(),
  inviteKind: z.enum(HR_PREBOARDING_INVITE_KINDS).optional(),
  requestedFields: z.array(z.enum(HR_PREBOARDING_REQUESTABLE_FIELDS)).nullable().optional(),
  existingFieldFlags: zHrPreboardingExistingFieldFlags.optional(),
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
    pdplNoticeVersion: z.enum(HR_PREBOARDING_PRIVACY_NOTICE_VERSIONS).optional(),
    displayName: zPreboardingName,
    email: zPreboardingEmail.optional(),
    phone: zPreboardingPhone.optional(),
    address: zPreboardingAddress.optional(),
    emergencyContact: zHrPreboardingEmergencyContact.optional(),
    birthDate: zHrBirthDate.optional(),
    nationalId: zHrIdentityNumber.optional(),
    taxCode: zHrTaxCode.optional(),
    insuranceNumber: zHrInsuranceNumber.optional(),
    bankCode: zHrBankCode.optional(),
    bankName: zHrPreboardingBankName.optional(),
    bankRoutingCode: zHrPreboardingBankRoutingCode.optional(),
    bankAccount: zHrAccountNumber.optional(),
    dependents: z.array(zHrPreboardingDependentInput).max(10).optional(),
  })
  .superRefine((v, ctx) => {
    const hasBankIdentifier =
      v.bankCode !== undefined || v.bankName !== undefined || v.bankRoutingCode !== undefined;
    const hasBankAccount = v.bankAccount !== undefined;
    if (hasBankIdentifier && !hasBankAccount) {
      ctx.addIssue({
        code: 'custom',
        message: 'bankAccount is required when bank details are provided',
        path: ['bankAccount'],
      });
    }
    if (hasBankAccount && !hasBankIdentifier) {
      ctx.addIssue({
        code: 'custom',
        message: 'bankCode, bankName, or bankRoutingCode is required when bankAccount is provided',
        path: ['bankAccount'],
      });
    }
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
