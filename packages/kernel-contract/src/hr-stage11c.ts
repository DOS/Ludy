// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11C (S11-3, #6515): Employee self-service profile/bank-change requests and
// employment/income verification letter PDF + Ludy Ky ket eSign handoff contracts.
import { z } from 'zod';
import { zHrAccountNumber, zHrBankCode } from './hr.ts';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_PROFILE_CHANGE_KINDS = ['bank_account', 'contact', 'address', 'emergency_contact'] as const;
export type HrProfileChangeKind = (typeof HR_PROFILE_CHANGE_KINDS)[number];

export const HR_PROFILE_CHANGE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrProfileChangeStatus = (typeof HR_PROFILE_CHANGE_STATUSES)[number];

export const HR_EMPLOYMENT_LETTER_KINDS = ['employment_verification', 'income_verification'] as const;
export type HrEmploymentLetterKind = (typeof HR_EMPLOYMENT_LETTER_KINDS)[number];

export const HR_EMPLOYMENT_LETTER_STATUSES = ['pending', 'approved', 'rejected', 'issued', 'cancelled'] as const;
export type HrEmploymentLetterStatus = (typeof HR_EMPLOYMENT_LETTER_STATUSES)[number];

export const zHrEmployeePhone = z
  .string()
  .trim()
  .min(6)
  .max(40)
  .regex(/^[+0-9][0-9\s().-]{4,38}$/, 'phone number')
  .refine(noNul, 'no NUL character');

export const zHrEmployeeEmergencyContact = z
  .string()
  .trim()
  .min(3)
  .max(200)
  .refine(noNul, 'no NUL character');

export const zHrProfileChangeBankName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(noNul, 'no NUL character');

export const zHrProfileChangeAddress = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(noNul, 'no NUL character');

export const zHrEssNote = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine(noNul, 'no NUL character');

export const zHrLetterPurpose = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(noNul, 'no NUL character');

export const zHrSelfProfileChangeSubmit = z
  .strictObject({
    requestKind: z.enum(HR_PROFILE_CHANGE_KINDS),
    bankCode: zHrBankCode.optional(),
    bankName: zHrProfileChangeBankName.optional(),
    bankAccountNumber: zHrAccountNumber.optional(),
    phone: zHrEmployeePhone.optional(),
    address: zHrProfileChangeAddress.optional(),
    emergencyContact: zHrEmployeeEmergencyContact.optional(),
    reason: zHrEssNote.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.requestKind === 'bank_account') {
      if (!v.bankCode) {
        ctx.addIssue({ code: 'custom', message: 'bankCode is required for bank_account', path: ['bankCode'] });
      }
      if (!v.bankAccountNumber) {
        ctx.addIssue({
          code: 'custom',
          message: 'bankAccountNumber is required for bank_account',
          path: ['bankAccountNumber'],
        });
      }
    } else if (v.requestKind === 'contact') {
      if (!v.phone) {
        ctx.addIssue({ code: 'custom', message: 'phone is required for contact', path: ['phone'] });
      }
    } else if (v.requestKind === 'address') {
      if (!v.address) {
        ctx.addIssue({ code: 'custom', message: 'address is required for address', path: ['address'] });
      }
    } else if (v.requestKind === 'emergency_contact') {
      if (!v.emergencyContact) {
        ctx.addIssue({
          code: 'custom',
          message: 'emergencyContact is required for emergency_contact',
          path: ['emergencyContact'],
        });
      }
    }
  });
export type HrSelfProfileChangeSubmit = z.input<typeof zHrSelfProfileChangeSubmit>;

export const zHrProfileChangeSubmitResult = z.object({
  requestId: zId,
  status: z.literal('pending'),
});
export type HrProfileChangeSubmitResult = z.infer<typeof zHrProfileChangeSubmitResult>;

export const zHrProfileChangeRef = z.strictObject({
  requestId: zId,
});
export type HrProfileChangeRef = z.input<typeof zHrProfileChangeRef>;

export const zHrProfileChangeDecide = z.strictObject({
  requestId: zId,
  decision: z.enum(['approve', 'reject']),
  decisionNote: zHrEssNote.optional(),
});
export type HrProfileChangeDecide = z.input<typeof zHrProfileChangeDecide>;

export const zHrProfileChangeActionResult = z.object({
  requestId: zId,
  employeeId: zId,
  requestKind: z.enum(HR_PROFILE_CHANGE_KINDS),
  status: z.enum(['approved', 'rejected', 'cancelled']),
});
export type HrProfileChangeActionResult = z.infer<typeof zHrProfileChangeActionResult>;

export const zHrProfileChangeList = z.strictObject({
  employeeId: zId.optional(),
  status: z.enum(HR_PROFILE_CHANGE_STATUSES).optional(),
  requestKind: z.enum(HR_PROFILE_CHANGE_KINDS).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrProfileChangeList = z.input<typeof zHrProfileChangeList>;

export const zHrProfileChangeView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  requesterUserId: zId.nullable(),
  requestKind: z.enum(HR_PROFILE_CHANGE_KINDS),
  proposedBankCode: z.string().nullable(),
  proposedBankName: z.string().nullable(),
  proposedBankAccountMasked: z.string().nullable(),
  hasProposedBankAccount: z.boolean(),
  proposedPhone: z.string().nullable(),
  proposedAddress: z.string().nullable(),
  proposedEmergencyContact: z.string().nullable(),
  reason: z.string().nullable(),
  status: z.enum(HR_PROFILE_CHANGE_STATUSES),
  decisionNote: z.string().nullable(),
  decidedBy: zId.nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrProfileChangeView = z.infer<typeof zHrProfileChangeView>;

export const zHrSelfProfileChangesGetAsk = z.strictObject({});
export type HrSelfProfileChangesGetAsk = z.infer<typeof zHrSelfProfileChangesGetAsk>;

export const zHrSelfProfileChangesState = z.object({
  employeeId: zId,
  address: z.string().nullable(),
  phone: z.string().nullable(),
  emergencyContact: z.string().nullable(),
  bankCode: z.string().nullable(),
  hasBankAccount: z.boolean(),
  requests: z.array(zHrProfileChangeView),
});
export type HrSelfProfileChangesState = z.infer<typeof zHrSelfProfileChangesState>;

export const zHrSelfEmploymentLetterSubmit = z
  .strictObject({
    letterKind: z.enum(HR_EMPLOYMENT_LETTER_KINDS),
    includeSalary: z.boolean().default(false),
    purpose: zHrLetterPurpose.optional(),
  })
  .refine((v) => v.letterKind === 'income_verification' || !v.includeSalary, {
    message: 'includeSalary is only valid for income_verification letters',
    path: ['includeSalary'],
  });
export type HrSelfEmploymentLetterSubmit = z.input<typeof zHrSelfEmploymentLetterSubmit>;

export const zHrSelfEmploymentLetterList = z.strictObject({
  status: z.enum(HR_EMPLOYMENT_LETTER_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type HrSelfEmploymentLetterList = z.input<typeof zHrSelfEmploymentLetterList>;

export const zHrEmploymentLetterList = z.strictObject({
  employeeId: zId.optional(),
  status: z.enum(HR_EMPLOYMENT_LETTER_STATUSES).optional(),
  letterKind: z.enum(HR_EMPLOYMENT_LETTER_KINDS).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrEmploymentLetterList = z.input<typeof zHrEmploymentLetterList>;

export const zHrEmploymentLetterRef = z.strictObject({
  requestId: zId,
});
export type HrEmploymentLetterRef = z.input<typeof zHrEmploymentLetterRef>;

export const zHrEmploymentLetterSubmitResult = z.object({
  requestId: zId,
  status: z.literal('pending'),
});
export type HrEmploymentLetterSubmitResult = z.infer<typeof zHrEmploymentLetterSubmitResult>;

export const zHrEmploymentLetterDecide = z.strictObject({
  requestId: zId,
  decision: z.enum(['approve', 'reject', 'issue']),
  decisionNote: zHrEssNote.optional(),
  signEnvelopeId: zId.optional(),
  pdfFileId: zId.optional(),
});
export type HrEmploymentLetterDecide = z.input<typeof zHrEmploymentLetterDecide>;

export const zHrEmploymentLetterAttachEnvelope = z.strictObject({
  requestId: zId,
  signEnvelopeId: zId,
  pdfFileId: zId.optional(),
});
export type HrEmploymentLetterAttachEnvelope = z.input<typeof zHrEmploymentLetterAttachEnvelope>;

export const zHrEmploymentLetterActionResult = z.object({
  requestId: zId,
  employeeId: zId,
  letterKind: z.enum(HR_EMPLOYMENT_LETTER_KINDS),
  status: z.enum(['approved', 'rejected', 'issued', 'cancelled']),
  signEnvelopeId: zId.nullable(),
  pdfFileId: zId.nullable(),
});
export type HrEmploymentLetterActionResult = z.infer<typeof zHrEmploymentLetterActionResult>;

export const zHrEmploymentLetterView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  requesterUserId: zId.nullable(),
  letterKind: z.enum(HR_EMPLOYMENT_LETTER_KINDS),
  includeSalary: z.boolean(),
  purpose: z.string().nullable(),
  status: z.enum(HR_EMPLOYMENT_LETTER_STATUSES),
  decisionNote: z.string().nullable(),
  decidedBy: zId.nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  signEnvelopeId: zId.nullable(),
  pdfFileId: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrEmploymentLetterView = z.infer<typeof zHrEmploymentLetterView>;

export const zHrEmploymentLetterPdfAsk = z.strictObject({
  requestId: zId,
  includeSignTags: z.boolean().optional(),
});
export type HrEmploymentLetterPdfAsk = z.input<typeof zHrEmploymentLetterPdfAsk>;

export const zHrEmploymentLetterPdfResult = z.object({
  requestId: zId,
  filename: z.string(),
  title: z.string(),
  contentType: z.literal('application/pdf'),
  sha256: z.string(),
  pdfBase64: z.string(),
  employeeEmail: z.string().nullable(),
});
export type HrEmploymentLetterPdfResult = z.infer<typeof zHrEmploymentLetterPdfResult>;
