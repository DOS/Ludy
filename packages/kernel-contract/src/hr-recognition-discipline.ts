// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11D (#6516, S11-4): Employee recognition, peer kudos, spot-bonus payroll links,
// and Vietnam Labor Code 2019 Arts. 122-126 labor discipline & expungement contracts.
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { HR_PAYROLL_ADJUSTMENT_STATUSES, zHrPositiveMoney } from './hr-stage6b.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_RECOGNITION_DISCIPLINE_KINDS = ['recognition', 'kudos', 'discipline'] as const;
export type HrRecognitionDisciplineKind = (typeof HR_RECOGNITION_DISCIPLINE_KINDS)[number];

export const HR_DISCIPLINE_FORMS = [
  'khien_trach',
  'keo_dai_nang_luong',
  'cach_chuc',
  'sa_thai',
] as const;
export type HrDisciplineForm = (typeof HR_DISCIPLINE_FORMS)[number];

export const HR_RECOGNITION_DISCIPLINE_STATUSES = ['active', 'expunged', 'revoked'] as const;
export type HrRecognitionDisciplineStatus = (typeof HR_RECOGNITION_DISCIPLINE_STATUSES)[number];

export const HR_DISCIPLINE_PROCEDURAL_WARNINGS = [
  'missing_hearing_date',
  'missing_hearing_reference',
] as const;
export type HrDisciplineProceduralWarning = (typeof HR_DISCIPLINE_PROCEDURAL_WARNINGS)[number];

export const HR_RECOGNITION_DISCIPLINE_AI_MODES = [
  'recognition_note',
  'discipline_checklist',
] as const;
export type HrRecognitionDisciplineAiMode = (typeof HR_RECOGNITION_DISCIPLINE_AI_MODES)[number];

export const HR_RECOGNITION_DISCIPLINE_AI_STATES = [
  'used',
  'off',
  'busy',
  'budget',
  'failed',
  'locked',
  'no_data',
] as const;
export type HrRecognitionDisciplineAiState = (typeof HR_RECOGNITION_DISCIPLINE_AI_STATES)[number];

export const HR_RECOG_DISC_TITLE_MAX = 200;
export const HR_RECOG_DISC_SUMMARY_MAX = 2000;
export const HR_RECOG_DISC_HEARING_REF_MAX = 200;
export const HR_RECOG_DISC_REVOKE_REASON_MAX = 500;
export const HR_RECOG_DISC_LIST_LIMIT_MAX = 200;
export const HR_DISCIPLINE_EXPUNGEMENT_NOTICE_DAYS = 14;

export const zHrRecognitionDisciplineList = z.strictObject({
  employeeId: zId.optional(),
  legalEntityId: zId.optional(),
  entryKind: z.enum(HR_RECOGNITION_DISCIPLINE_KINDS).optional(),
  status: z.enum(['all', ...HR_RECOGNITION_DISCIPLINE_STATUSES]).optional(),
  expungementDueSoon: z.boolean().optional(),
  limit: z.number().int().min(1).max(HR_RECOG_DISC_LIST_LIMIT_MAX).optional(),
});
export type HrRecognitionDisciplineList = z.infer<typeof zHrRecognitionDisciplineList>;

export const zHrRecognitionDisciplineView = z.object({
  id: zId,
  employeeId: zId,
  employeeName: z.string(),
  employeeStatus: z.enum(['active', 'ended']),
  legalEntityId: zId,
  departmentName: z.string().nullable(),
  entryKind: z.enum(HR_RECOGNITION_DISCIPLINE_KINDS),
  disciplineForm: z.enum(HR_DISCIPLINE_FORMS).nullable(),
  title: z.string(),
  summary: z.string().nullable(),
  spotBonusAmount: z.string().nullable(),
  payrollAdjustmentId: zId.nullable(),
  adjustmentMonth: zHrMonth.nullable(),
  adjustmentStatus: z.enum(HR_PAYROLL_ADJUSTMENT_STATUSES).nullable(),
  adjustmentPayrollRunId: zId.nullable(),
  issuedOn: zLocalDate,
  hearingHeldOn: zLocalDate.nullable(),
  hearingReference: z.string().nullable(),
  expungedAfterOn: zLocalDate.nullable(),
  expungedAt: z.string().nullable(),
  expungedBy: zId.nullable(),
  revokedAt: z.string().nullable(),
  revokeReason: z.string().nullable(),
  status: z.enum(HR_RECOGNITION_DISCIPLINE_STATUSES),
  recordedBy: zId.nullable(),
  recordedByName: z.string().nullable(),
  daysUntilExpungement: z.number().int().nullable(),
  expungementDueSoon: z.boolean(),
  expungementEligible: z.boolean(),
  proceduralWarnings: z.array(z.enum(HR_DISCIPLINE_PROCEDURAL_WARNINGS)),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrRecognitionDisciplineView = z.infer<typeof zHrRecognitionDisciplineView>;

export const zHrRecognitionDisciplineCounts = z.object({
  total: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  recognition: z.number().int().nonnegative(),
  kudos: z.number().int().nonnegative(),
  discipline: z.number().int().nonnegative(),
  expungementDueSoon: z.number().int().nonnegative(),
  expunged: z.number().int().nonnegative(),
  revoked: z.number().int().nonnegative(),
});
export type HrRecognitionDisciplineCounts = z.infer<typeof zHrRecognitionDisciplineCounts>;

export const zHrRecognitionDisciplineListResult = z.object({
  todayVn: zLocalDate,
  items: z.array(zHrRecognitionDisciplineView),
  counts: zHrRecognitionDisciplineCounts,
});
export type HrRecognitionDisciplineListResult = z.infer<typeof zHrRecognitionDisciplineListResult>;

export const zHrRecognitionDisciplineCreate = z.strictObject({
  employeeId: zId,
  entryKind: z.enum(HR_RECOGNITION_DISCIPLINE_KINDS),
  disciplineForm: z.enum(HR_DISCIPLINE_FORMS).nullable().optional(),
  title: z.string().trim().min(1).max(HR_RECOG_DISC_TITLE_MAX),
  summary: z.string().trim().min(1).max(HR_RECOG_DISC_SUMMARY_MAX).nullable().optional(),
  issuedOn: zLocalDate,
  hearingHeldOn: zLocalDate.nullable().optional(),
  hearingReference: z.string().trim().min(1).max(HR_RECOG_DISC_HEARING_REF_MAX).nullable().optional(),
  spotBonusAmount: zHrPositiveMoney.nullable().optional(),
  adjustmentMonth: zHrMonth.nullable().optional(),
  createPayrollAdjustment: z.boolean().optional(),
});
export type HrRecognitionDisciplineCreate = z.infer<typeof zHrRecognitionDisciplineCreate>;

export const zHrRecognitionDisciplineLinkBonus = z.strictObject({
  recordId: zId,
  spotBonusAmount: zHrPositiveMoney,
  adjustmentMonth: zHrMonth,
});
export type HrRecognitionDisciplineLinkBonus = z.infer<typeof zHrRecognitionDisciplineLinkBonus>;

export const zHrDisciplineExpunge = z.strictObject({
  recordId: zId,
});
export type HrDisciplineExpunge = z.infer<typeof zHrDisciplineExpunge>;

export const zHrRecognitionDisciplineRevoke = z.strictObject({
  recordId: zId,
  reason: z.string().trim().min(1).max(HR_RECOG_DISC_REVOKE_REASON_MAX).nullable().optional(),
});
export type HrRecognitionDisciplineRevoke = z.infer<typeof zHrRecognitionDisciplineRevoke>;

export const zHrRecognitionDisciplineWriteResult = z.object({
  recordId: zId,
  entryKind: z.enum(HR_RECOGNITION_DISCIPLINE_KINDS),
  status: z.enum(HR_RECOGNITION_DISCIPLINE_STATUSES),
  expungedAfterOn: zLocalDate.nullable(),
  payrollAdjustmentId: zId.nullable(),
  proceduralWarnings: z.array(z.enum(HR_DISCIPLINE_PROCEDURAL_WARNINGS)),
});
export type HrRecognitionDisciplineWriteResult = z.infer<typeof zHrRecognitionDisciplineWriteResult>;

export const zHrSelfRecognitionDisciplineAsk = z.strictObject({});
export type HrSelfRecognitionDisciplineAsk = z.infer<typeof zHrSelfRecognitionDisciplineAsk>;

export const zHrSelfRecognitionRecordView = z.object({
  id: zId,
  entryKind: z.enum(HR_RECOGNITION_DISCIPLINE_KINDS),
  disciplineForm: z.enum(HR_DISCIPLINE_FORMS).nullable(),
  title: z.string(),
  summary: z.string().nullable(),
  spotBonusAmount: z.string().nullable(),
  adjustmentMonth: zHrMonth.nullable(),
  issuedOn: zLocalDate,
  hearingHeldOn: zLocalDate.nullable(),
  expungedAfterOn: zLocalDate.nullable(),
  expungedAt: z.string().nullable(),
  status: z.enum(HR_RECOGNITION_DISCIPLINE_STATUSES),
  recordedByName: z.string().nullable(),
  daysUntilExpungement: z.number().int().nullable(),
  createdAt: z.string(),
});
export type HrSelfRecognitionRecordView = z.infer<typeof zHrSelfRecognitionRecordView>;

export const zHrSelfKudosFeedItem = z.object({
  id: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  title: z.string(),
  summary: z.string().nullable(),
  issuedOn: zLocalDate,
  recordedByName: z.string().nullable(),
  createdAt: z.string(),
});
export type HrSelfKudosFeedItem = z.infer<typeof zHrSelfKudosFeedItem>;

export const zHrSelfKudosPeerOption = z.object({
  id: zId,
  displayName: z.string(),
  departmentName: z.string().nullable(),
  jobTitle: z.string().nullable(),
});
export type HrSelfKudosPeerOption = z.infer<typeof zHrSelfKudosPeerOption>;

export const zHrSelfRecognitionDisciplineResult = z.object({
  todayVn: zLocalDate,
  selfEmployeeId: zId,
  myRecords: z.array(zHrSelfRecognitionRecordView),
  kudosFeed: z.array(zHrSelfKudosFeedItem),
  peerOptions: z.array(zHrSelfKudosPeerOption),
});
export type HrSelfRecognitionDisciplineResult = z.infer<typeof zHrSelfRecognitionDisciplineResult>;

export const zHrSelfKudosSubmit = z.strictObject({
  employeeId: zId,
  title: z.string().trim().min(1).max(HR_RECOG_DISC_TITLE_MAX),
  summary: z.string().trim().min(1).max(HR_RECOG_DISC_SUMMARY_MAX).nullable().optional(),
  issuedOn: zLocalDate.optional(),
});
export type HrSelfKudosSubmit = z.infer<typeof zHrSelfKudosSubmit>;

export const zHrRecognitionDisciplineSummaryAsk = z.strictObject({
  employeeId: zId,
  mode: z.enum(HR_RECOGNITION_DISCIPLINE_AI_MODES),
  disciplineForm: z.enum(HR_DISCIPLINE_FORMS).optional(),
  issuedOn: zLocalDate.optional(),
  hearingHeldOn: zLocalDate.nullable().optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type HrRecognitionDisciplineSummaryAsk = z.infer<typeof zHrRecognitionDisciplineSummaryAsk>;

export const zHrRecognitionDisciplineSummaryAudit = z.strictObject({
  employeeId: zId,
  mode: z.enum(HR_RECOGNITION_DISCIPLINE_AI_MODES),
  aiStatus: z.enum(HR_RECOGNITION_DISCIPLINE_AI_STATES),
  recordCount: z.number().int().nonnegative(),
});
export type HrRecognitionDisciplineSummaryAudit = z.infer<typeof zHrRecognitionDisciplineSummaryAudit>;

export const zHrRecognitionDisciplineSummaryResult = z.object({
  status: z.enum(HR_RECOGNITION_DISCIPLINE_AI_STATES),
  tainted: z.boolean(),
  mode: z.enum(HR_RECOGNITION_DISCIPLINE_AI_MODES),
  summary: z.string(),
  checklist: z.array(z.string()),
  deterministicSummary: z.string(),
  deterministicChecklist: z.array(z.string()),
  expungedAfterOn: zLocalDate.nullable(),
});
export type HrRecognitionDisciplineSummaryResult = z.infer<typeof zHrRecognitionDisciplineSummaryResult>;
