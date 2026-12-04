// SPDX-License-Identifier: AGPL-3.0-only
// Employee self-service PIT dependent registration draft contracts (#6010 Stage 9B).
import { z } from 'zod';
import {
  HR_RELATIONS,
  zHrBirthDate,
  zHrDependentView,
  zHrIdentityNumber,
  zHrTaxCode,
} from './hr.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_DEPENDENT_REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrDependentRequestStatus = (typeof HR_DEPENDENT_REQUEST_STATUSES)[number];

const noNul = (value: string): boolean => !value.includes('\u0000');
export const zHrDependentFullName = z.string().trim().min(1).max(200).refine(noNul, 'no NUL character');
export const zHrDependentNote = z.string().trim().min(1).max(2000).refine(noNul, 'no NUL character');

export const zHrSelfDependentRequestSubmit = z.strictObject({
  fullName: zHrDependentFullName,
  relationship: z.enum(HR_RELATIONS),
  birthDate: zHrBirthDate.optional(),
  registeredOn: zLocalDate.optional(),
  identityNumber: zHrIdentityNumber.optional(),
  taxCode: zHrTaxCode.optional(),
  note: zHrDependentNote.optional(),
});
export type HrSelfDependentRequestSubmit = z.input<typeof zHrSelfDependentRequestSubmit>;

export const zHrSelfDependentSubmitResult = z.object({
  requestId: zId,
  status: z.literal('pending'),
});
export type HrSelfDependentSubmitResult = z.infer<typeof zHrSelfDependentSubmitResult>;

export const zHrDependentRequestRef = z.strictObject({
  requestId: zId,
});
export type HrDependentRequestRef = z.input<typeof zHrDependentRequestRef>;

export const zHrDependentRequestDecide = z.strictObject({
  requestId: zId,
  note: zHrDependentNote.optional(),
});
export type HrDependentRequestDecide = z.input<typeof zHrDependentRequestDecide>;

export const zHrDependentRequestList = z.strictObject({
  employeeId: zId.optional(),
  status: z.enum(HR_DEPENDENT_REQUEST_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrDependentRequestList = z.input<typeof zHrDependentRequestList>;

export const zHrDependentRequestView = z.object({
  id: zId,
  employeeId: zId,
  employeeName: z.string(),
  legalEntityId: zId,
  departmentName: z.string().nullable(),
  fullName: z.string(),
  relationship: z.enum(HR_RELATIONS),
  birthDate: z.string().nullable(),
  registeredOn: z.string(),
  hasIdentityNumber: z.boolean(),
  hasTaxCode: z.boolean(),
  status: z.enum(HR_DEPENDENT_REQUEST_STATUSES),
  note: z.string().nullable(),
  decisionNote: z.string().nullable(),
  reviewedBy: zId.nullable(),
  reviewedAt: z.string().nullable(),
  payrollDependentId: zId.nullable(),
  createdAt: z.string(),
});
export type HrDependentRequestView = z.infer<typeof zHrDependentRequestView>;

export const zHrSelfDependentsGetAsk = z.strictObject({});
export type HrSelfDependentsGetAsk = z.infer<typeof zHrSelfDependentsGetAsk>;

export const zHrSelfDependentsState = z.object({
  employeeId: zId,
  dependents: z.array(zHrDependentView),
  requests: z.array(zHrDependentRequestView),
});
export type HrSelfDependentsState = z.infer<typeof zHrSelfDependentsState>;

export const zHrDependentRequestApproveResult = z.object({
  requestId: zId,
  employeeId: zId,
  dependentId: zId,
  status: z.literal('approved'),
});
export type HrDependentRequestApproveResult = z.infer<typeof zHrDependentRequestApproveResult>;

export const zHrDependentRequestActionResult = z.object({
  requestId: zId,
  status: z.enum(['rejected', 'cancelled']),
});
export type HrDependentRequestActionResult = z.infer<typeof zHrDependentRequestActionResult>;
