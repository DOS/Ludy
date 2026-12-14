// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8D (#5425): SME offboarding checklists + termination PDF (`ludy_hr.offboarding_task`),
// manager-employee 1:1 OKR check-in notes (`ludy_hr.one_on_one_note`), and anonymous pulse eNPS
// surveys (`ludy_hr.pulse_survey`, `ludy_hr.pulse_response`) with strict >= 5 privacy threshold.
import { z } from 'zod';
import { zHrOkrQuarter } from './hr-okr.ts';
import { HR_SEVERANCE_TERMINATION_REASONS } from './hr.ts';
import { zLocalDate as zDate, zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\0');

export const HR_PULSE_MIN_RESPONSES = 5;

export const HR_OFFBOARDING_TASK_CATEGORIES = ['asset', 'access', 'handover', 'settlement', 'other'] as const;
export type HrOffboardingTaskCategory = (typeof HR_OFFBOARDING_TASK_CATEGORIES)[number];

export const HR_OFFBOARDING_TASK_STATUSES = ['pending', 'completed', 'waived', 'cancelled'] as const;
export type HrOffboardingTaskStatus = (typeof HR_OFFBOARDING_TASK_STATUSES)[number];

export const HR_PULSE_SURVEY_STATUSES = ['draft', 'open', 'closed'] as const;
export type HrPulseSurveyStatus = (typeof HR_PULSE_SURVEY_STATUSES)[number];

export const HR_STAGE8D_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'locked', 'no_data'] as const;
export type HrStage8dAiState = (typeof HR_STAGE8D_AI_STATES)[number];

export const HR_OFFBOARDING_AMOUNT_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,2})?$/;

export const zHrOffboardingTitle = z.string().trim().min(1).max(240).refine(noNul, 'no NUL character');
export const zHrOffboardingNote = z.string().trim().min(1).max(1000).refine(noNul, 'no NUL character');
export const zHrOffboardingAmount = z
  .string()
  .trim()
  .regex(HR_OFFBOARDING_AMOUNT_RE, 'must be a non-negative decimal with at most 2 decimals');

// ============================================================================
// 1. Offboarding Checklist + Settlement Preview + Termination PDF
// ============================================================================

export const zHrOffboardingTaskView = z.object({
  id: zId,
  employeeId: zId,
  legalEntityId: zId,
  title: z.string(),
  category: z.enum(HR_OFFBOARDING_TASK_CATEGORIES),
  status: z.enum(HR_OFFBOARDING_TASK_STATUSES),
  linkedAssetId: zId.nullable(),
  linkedAssetLabel: z.string().nullable(),
  linkedAssetStatus: z.string().nullable(),
  settlementAmount: z.string().nullable(),
  dueOn: zDate.nullable(),
  note: z.string().nullable(),
  completedBy: zId.nullable(),
  completedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrOffboardingTaskView = z.infer<typeof zHrOffboardingTaskView>;

export const zHrOffboardingSettlementPreview = z.object({
  asOfDate: zDate,
  hireDate: zDate.nullable(),
  unusedLeaveDays: z.string(),
  dailyBaseWage: z.string(),
  estimatedLeavePayoutAmount: z.string(),
  severanceEligible: z.boolean(),
  severanceReason: z.string(),
  severanceAmount: z.string(),
  totalEstimatedSettlementAmount: z.string(),
  unemploymentInsuredMonths: z.number().int().nonnegative().optional(),
  priorSettledMonths: z.number().int().nonnegative().optional(),
  severanceInputsIncomplete: z.boolean().optional(),
});
export type HrOffboardingSettlementPreview = z.infer<typeof zHrOffboardingSettlementPreview>;

export const zHrOffboardingAssetSummary = z.object({
  id: zId,
  assetCode: z.string(),
  assetName: z.string(),
  serialNumber: z.string().nullable().optional(),
  conditionOnIssue: z.string().nullable().optional(),
  conditionOnReturn: z.string().nullable().optional(),
  returnDueOn: zDate.nullable().optional(),
  acknowledgedByEmployeeAt: z.string().nullable().optional(),
  status: z.enum(['assigned', 'returned', 'lost_waived']),
  handedOverOn: zDate,
  returnedOn: zDate.nullable(),
});
export type HrOffboardingAssetSummary = z.infer<typeof zHrOffboardingAssetSummary>;

export const zHrOffboardingDraftPayrollSummary = z.object({
  payrollId: zId,
  month: z.string(),
  lineId: zId.nullable(),
  status: z.string(),
});
export type HrOffboardingDraftPayrollSummary = z.infer<typeof zHrOffboardingDraftPayrollSummary>;

export const zHrOffboardingPreExitReadiness = z.object({
  unreturnedAssetsCount: z.number().int().nonnegative(),
  pendingLeaveRequestsCount: z.number().int().nonnegative(),
  pendingAttendanceCorrectionsCount: z.number().int().nonnegative(),
  unconfirmedTimesheetsCount: z.number().int().nonnegative(),
  openSalaryAdvancesCount: z.number().int().nonnegative(),
  openSalaryAdvanceAmount: z.string(),
  blockingItemsCount: z.number().int().nonnegative(),
  draftPayroll: zHrOffboardingDraftPayrollSummary.nullable(),
});
export type HrOffboardingPreExitReadiness = z.infer<typeof zHrOffboardingPreExitReadiness>;

export const zHrOffboardingChecklistView = z.object({
  employeeId: zId,
  legalEntityId: zId,
  displayName: z.string(),
  jobTitle: z.string().nullable(),
  departmentName: z.string().nullable(),
  employeeStatus: z.enum(['active', 'ended']),
  endedOn: zDate.nullable(),
  linkedUserId: zId.nullable(),
  linkedMemberName: z.string().nullable(),
  unreturnedAssetsCount: z.number().int().nonnegative(),
  assets: z.array(zHrOffboardingAssetSummary),
  tasks: z.array(zHrOffboardingTaskView),
  pendingTasksCount: z.number().int().nonnegative(),
  completedOrWaivedCount: z.number().int().nonnegative(),
  settlement: zHrOffboardingSettlementPreview,
  preExitReadiness: zHrOffboardingPreExitReadiness,
  readyToCompleteTermination: z.boolean(),
});
export type HrOffboardingChecklistView = z.infer<typeof zHrOffboardingChecklistView>;

export const zHrOffboardingChecklistAsk = z.strictObject({
  employeeId: zId,
  endedOn: zDate.optional(),
  terminationReason: z.enum(HR_SEVERANCE_TERMINATION_REASONS).optional(),
});
export type HrOffboardingChecklistAsk = z.input<typeof zHrOffboardingChecklistAsk>;

export const zHrOffboardingBootstrap = z.strictObject({
  employeeId: zId,
  endedOn: zDate.optional(),
  terminationReason: z.enum(HR_SEVERANCE_TERMINATION_REASONS).optional(),
});
export type HrOffboardingBootstrap = z.infer<typeof zHrOffboardingBootstrap>;

export const zHrOffboardingBootstrapResult = z.object({
  employeeId: zId,
  createdCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
});
export type HrOffboardingBootstrapResult = z.infer<typeof zHrOffboardingBootstrapResult>;

export const zHrOffboardingTaskAdd = z.strictObject({
  employeeId: zId,
  title: zHrOffboardingTitle,
  category: z.enum(HR_OFFBOARDING_TASK_CATEGORIES),
  linkedAssetId: zId.nullable().optional(),
  settlementAmount: zHrOffboardingAmount.nullable().optional(),
  dueOn: zDate.nullable().optional(),
  note: zHrOffboardingNote.nullable().optional(),
});
export type HrOffboardingTaskAdd = z.infer<typeof zHrOffboardingTaskAdd>;

export const zHrOffboardingTaskUpdate = z.strictObject({
  taskId: zId,
  title: zHrOffboardingTitle.optional(),
  status: z.enum(HR_OFFBOARDING_TASK_STATUSES).optional(),
  settlementAmount: zHrOffboardingAmount.nullable().optional(),
  dueOn: zDate.nullable().optional(),
  note: zHrOffboardingNote.nullable().optional(),
});
export type HrOffboardingTaskUpdate = z.infer<typeof zHrOffboardingTaskUpdate>;

export const zHrOffboardingTaskWriteResult = z.object({
  taskId: zId,
  employeeId: zId,
  status: z.enum(HR_OFFBOARDING_TASK_STATUSES),
});
export type HrOffboardingTaskWriteResult = z.infer<typeof zHrOffboardingTaskWriteResult>;

export const zHrOffboardingRevokeAccess = z.strictObject({
  employeeId: zId,
  confirmRevoke: z.literal(true),
  note: zHrOffboardingNote.nullable().optional(),
});
export type HrOffboardingRevokeAccess = z.infer<typeof zHrOffboardingRevokeAccess>;

export const zHrOffboardingRevokeAccessResult = z.object({
  employeeId: zId,
  revokedUserId: zId.nullable(),
  completedAccessTasks: z.number().int().nonnegative(),
});
export type HrOffboardingRevokeAccessResult = z.infer<typeof zHrOffboardingRevokeAccessResult>;

export const zHrOffboardingCompleteTermination = z.strictObject({
  employeeId: zId,
  endedOn: zDate,
  confirmTermination: z.literal(true),
  revokeWorkspaceAccess: z.boolean().default(true),
  overrideNote: zHrOffboardingNote.nullable().optional(),
});
export type HrOffboardingCompleteTermination = z.input<typeof zHrOffboardingCompleteTermination>;

export const zHrOffboardingCompleteTerminationResult = z.object({
  employeeId: zId,
  endedOn: zDate,
  revokedUserId: zId.nullable(),
});
export type HrOffboardingCompleteTerminationResult = z.infer<typeof zHrOffboardingCompleteTerminationResult>;

export const zHrOffboardingPdfAsk = z.strictObject({
  employeeId: zId,
  endedOn: zDate.optional(),
  terminationReason: z.enum(HR_SEVERANCE_TERMINATION_REASONS).optional(),
  includeSignTags: z.boolean().default(true),
});
export type HrOffboardingPdfAsk = z.input<typeof zHrOffboardingPdfAsk>;

export const zHrOffboardingPdfResult = z.object({
  filename: z.string(),
  contentType: z.literal('application/pdf'),
  pdfBase64: z.string(),
  sha256: z.string(),
  documentTitle: z.string(),
  employeeName: z.string(),
});
export type HrOffboardingPdfResult = z.infer<typeof zHrOffboardingPdfResult>;

export const zHrOffboardingClearanceRemind = z.strictObject({
  employeeId: zId,
  targets: z.enum(['both', 'employee', 'hr']).default('both'),
});
export type HrOffboardingClearanceRemind = z.input<typeof zHrOffboardingClearanceRemind>;

export const zHrOffboardingClearanceRemindResult = z.object({
  employeeId: zId,
  blockingItemsCount: z.number().int().nonnegative(),
  queuedCount: z.number().int().nonnegative(),
  deduplicatedCount: z.number().int().nonnegative(),
  skippedNoOptInCount: z.number().int().nonnegative(),
});
export type HrOffboardingClearanceRemindResult = z.infer<typeof zHrOffboardingClearanceRemindResult>;

export const zHrOffboardingSyncSettlement = z.strictObject({
  employeeId: zId,
  payrollRunId: zId.optional(),
  endedOn: zDate.optional(),
  terminationReason: z.enum(HR_SEVERANCE_TERMINATION_REASONS).optional(),
  includeUnusedLeave: z.boolean().default(true),
  includeSeverance: z.boolean().default(true),
});
export type HrOffboardingSyncSettlement = z.input<typeof zHrOffboardingSyncSettlement>;

export const zHrOffboardingSyncSettlementResult = z.object({
  employeeId: zId,
  payrollRunId: zId,
  month: z.string(),
  lineId: zId,
  syncedUnusedLeaveAmount: z.string(),
  syncedSeveranceAmount: z.string(),
  syncedTotalAmount: z.string(),
});
export type HrOffboardingSyncSettlementResult = z.infer<typeof zHrOffboardingSyncSettlementResult>;

// ============================================================================
// 2. Manager-Employee 1:1 OKR Check-in Notes + Ly Action Summary
// ============================================================================

export const zHrOneOnOneText = z.string().trim().min(1).max(2000).refine(noNul, 'no NUL character');

export const zHrOneOnOneNoteView = z.object({
  id: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  legalEntityId: zId,
  managerMemberId: zId,
  managerName: z.string().nullable(),
  okrObjectiveId: zId.nullable(),
  okrObjectiveTitle: z.string().nullable(),
  okrObjectiveProgressPct: z.string().nullable(),
  quarter: zHrOkrQuarter.nullable(),
  noteDate: zDate,
  summary: z.string(),
  actionItems: z.string().nullable(),
  employeeReflection: z.string().nullable(),
  canEditSummary: z.boolean(),
  canEditReflection: z.boolean(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrOneOnOneNoteView = z.infer<typeof zHrOneOnOneNoteView>;

export const zHrOneOnOneParticipantOption = z.object({
  id: zId,
  legalEntityId: zId,
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  managerUserId: zId.nullable(),
  displayName: z.string(),
  jobTitle: z.string().nullable(),
  status: z.string(),
});
export type HrOneOnOneParticipantOption = z.infer<typeof zHrOneOnOneParticipantOption>;

export const zHrOneOnOneObjectiveOption = z.object({
  id: zId,
  quarter: zHrOkrQuarter,
  scope: z.enum(['company', 'department', 'individual']),
  title: z.string(),
  ownerEmployeeId: zId.nullable(),
  departmentId: zId.nullable(),
  progressPct: z.string(),
});
export type HrOneOnOneObjectiveOption = z.infer<typeof zHrOneOnOneObjectiveOption>;

export const zHrOneOnOneListAsk = z.strictObject({
  employeeId: zId.optional(),
  quarter: zHrOkrQuarter.optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrOneOnOneListAsk = z.input<typeof zHrOneOnOneListAsk>;

export const zHrOneOnOneListResult = z.object({
  selfEmployeeId: zId.nullable(),
  canAuthorManagerNotes: z.boolean(),
  participants: z.array(zHrOneOnOneParticipantOption),
  objectives: z.array(zHrOneOnOneObjectiveOption),
  notes: z.array(zHrOneOnOneNoteView),
});
export type HrOneOnOneListResult = z.infer<typeof zHrOneOnOneListResult>;

export const zHrOneOnOneCreate = z.strictObject({
  employeeId: zId,
  noteDate: zDate,
  summary: zHrOneOnOneText,
  okrObjectiveId: zId.nullable().optional(),
  quarter: zHrOkrQuarter.nullable().optional(),
  actionItems: zHrOneOnOneText.nullable().optional(),
  employeeReflection: zHrOneOnOneText.nullable().optional(),
});
export type HrOneOnOneCreate = z.infer<typeof zHrOneOnOneCreate>;

export const zHrOneOnOneUpdate = z.strictObject({
  noteId: zId,
  noteDate: zDate.optional(),
  summary: zHrOneOnOneText.optional(),
  okrObjectiveId: zId.nullable().optional(),
  quarter: zHrOkrQuarter.nullable().optional(),
  actionItems: zHrOneOnOneText.nullable().optional(),
  employeeReflection: zHrOneOnOneText.nullable().optional(),
});
export type HrOneOnOneUpdate = z.infer<typeof zHrOneOnOneUpdate>;

export const zHrOneOnOneWriteResult = z.object({
  noteId: zId,
  employeeId: zId,
});
export type HrOneOnOneWriteResult = z.infer<typeof zHrOneOnOneWriteResult>;

export const zHrOneOnOneDraftSummaryAsk = z.strictObject({
  employeeId: zId,
  okrObjectiveId: zId.nullable().optional(),
  quarter: zHrOkrQuarter.optional(),
  discussionNotes: z.string().trim().max(1500).refine(noNul, 'no NUL character').optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrOneOnOneDraftSummaryAsk = z.input<typeof zHrOneOnOneDraftSummaryAsk>;

export const zHrOneOnOneDraftSummaryResult = z.object({
  status: z.enum(HR_STAGE8D_AI_STATES),
  tainted: z.literal(true),
  summaryDraft: z.string(),
  actionItemsDraft: z.string(),
  deterministicSummary: z.string(),
  deterministicActionItems: z.string(),
});
export type HrOneOnOneDraftSummaryResult = z.infer<typeof zHrOneOnOneDraftSummaryResult>;

export const zHrOneOnOneAiSourceAsk = z.strictObject({
  employeeId: zId,
  okrObjectiveId: zId.nullable().optional(),
  quarter: zHrOkrQuarter.optional(),
});
export type HrOneOnOneAiSourceAsk = z.infer<typeof zHrOneOnOneAiSourceAsk>;

export const zHrOneOnOneDraftAudit = z.strictObject({
  employeeId: zId,
  okrObjectiveId: zId.nullable(),
  aiStatus: z.enum(HR_STAGE8D_AI_STATES),
});
export type HrOneOnOneDraftAudit = z.infer<typeof zHrOneOnOneDraftAudit>;

// ============================================================================
// 3. Anonymous Pulse eNPS Surveys (>= 5 Privacy Gate) + Ly Theme Summary
// ============================================================================

export const zHrPulseTitle = z.string().trim().min(1).max(240).refine(noNul, 'no NUL character');
export const zHrPulseQuestionPrompt = z.string().trim().min(1).max(500).refine(noNul, 'no NUL character');
export const zHrPulseComment = z.string().trim().min(1).max(1000).refine(noNul, 'no NUL character');

export const zHrPulseAggregateView = z.object({
  surveyId: zId,
  responseCount: z.number().int().nonnegative(),
  minThreshold: z.number().int().min(HR_PULSE_MIN_RESPONSES),
  privacyLocked: z.boolean(),
  promotersCount: z.number().int().nonnegative().nullable(),
  passivesCount: z.number().int().nonnegative().nullable(),
  detractorsCount: z.number().int().nonnegative().nullable(),
  enpsScore: z.string().nullable(),
  averageScore: z.string().nullable(),
  anonymizedComments: z.array(z.string()),
});
export type HrPulseAggregateView = z.infer<typeof zHrPulseAggregateView>;

export const zHrPulseSurveyView = z.object({
  id: zId,
  legalEntityId: zId,
  title: z.string(),
  quarter: zHrOkrQuarter.nullable(),
  questionPrompt: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  status: z.enum(HR_PULSE_SURVEY_STATUSES),
  opensOn: zDate.nullable(),
  closesOn: zDate,
  closedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  aggregate: zHrPulseAggregateView,
});
export type HrPulseSurveyView = z.infer<typeof zHrPulseSurveyView>;

export const zHrPulseSurveyListAsk = z.strictObject({
  status: z.enum(['all', ...HR_PULSE_SURVEY_STATUSES]).default('all'),
  limit: z.number().int().min(1).max(100).default(50),
});
export type HrPulseSurveyListAsk = z.input<typeof zHrPulseSurveyListAsk>;

export const zHrPulseSurveyCreate = z.strictObject({
  title: zHrPulseTitle,
  quarter: zHrOkrQuarter.nullable().optional(),
  questionPrompt: zHrPulseQuestionPrompt.nullable().optional(),
  departmentId: zId.nullable().optional(),
  opensOn: zDate.nullable().optional(),
  closesOn: zDate,
  status: z.enum(['draft', 'open']).default('open'),
});
export type HrPulseSurveyCreate = z.input<typeof zHrPulseSurveyCreate>;

export const zHrPulseSurveySetStatus = z.strictObject({
  surveyId: zId,
  status: z.enum(['open', 'closed']),
});
export type HrPulseSurveySetStatus = z.infer<typeof zHrPulseSurveySetStatus>;

export const zHrPulseSurveyWriteResult = z.object({
  surveyId: zId,
  status: z.enum(HR_PULSE_SURVEY_STATUSES),
});
export type HrPulseSurveyWriteResult = z.infer<typeof zHrPulseSurveyWriteResult>;

export const zHrPulseSurveyResultsAsk = z.strictObject({
  surveyId: zId,
});
export type HrPulseSurveyResultsAsk = z.infer<typeof zHrPulseSurveyResultsAsk>;

export const zHrSelfPulseSurveyView = z.object({
  id: zId,
  legalEntityId: zId,
  title: z.string(),
  quarter: zHrOkrQuarter.nullable(),
  questionPrompt: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  status: z.enum(['open', 'closed']),
  opensOn: zDate.nullable(),
  closesOn: zDate,
  closedAt: z.string().nullable(),
  hasSubmitted: z.boolean(),
  submittedAt: z.string().nullable(),
  responseCount: z.number().int().nonnegative(),
  minThreshold: z.number().int().min(HR_PULSE_MIN_RESPONSES),
  privacyLocked: z.boolean(),
});
export type HrSelfPulseSurveyView = z.infer<typeof zHrSelfPulseSurveyView>;

export const zHrSelfPulseSubmit = z.strictObject({
  surveyId: zId,
  score: z.number().int().min(0).max(10),
  comment: zHrPulseComment.nullable().optional(),
});
export type HrSelfPulseSubmit = z.infer<typeof zHrSelfPulseSubmit>;

export const zHrSelfPulseSubmitResult = z.object({
  surveyId: zId,
  submitted: z.literal(true),
  responseCount: z.number().int().nonnegative(),
  privacyLocked: z.boolean(),
});
export type HrSelfPulseSubmitResult = z.infer<typeof zHrSelfPulseSubmitResult>;

export const zHrPulseThemeSummaryAsk = z.strictObject({
  surveyId: zId,
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrPulseThemeSummaryAsk = z.input<typeof zHrPulseThemeSummaryAsk>;

export const zHrPulseThemeSummaryResult = z.object({
  surveyId: zId,
  status: z.enum(HR_STAGE8D_AI_STATES),
  privacyLocked: z.boolean(),
  responseCount: z.number().int().nonnegative(),
  minThreshold: z.number().int().min(HR_PULSE_MIN_RESPONSES),
  tainted: z.literal(true),
  summary: z.string(),
  themes: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrPulseThemeSummaryResult = z.infer<typeof zHrPulseThemeSummaryResult>;

export const zHrPulseThemeAudit = z.strictObject({
  surveyId: zId,
  aiStatus: z.enum(HR_STAGE8D_AI_STATES),
  responseCount: z.number().int().nonnegative(),
});
export type HrPulseThemeAudit = z.infer<typeof zHrPulseThemeAudit>;
