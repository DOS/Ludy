// SPDX-License-Identifier: AGPL-3.0-only
import type { CommandDef, QueryDef } from '@ludy/kernel-runtime';
import { hrEmployeeCommands, hrEmployeeQueries } from './employees.ts';
import { hrPayrollPreviewQueries } from './payroll-preview.ts';
import { hrPayrollCommands, hrPayrollQueries } from './payroll-run.ts';
import { hrPaymentCommands, hrPaymentQueries } from './payroll-payment.ts';
import { hrPostingCommands } from './payroll-posting.ts';
import { hrBankFileCommands, hrBankFileQueries } from './bank-file.ts';
import { hrPayrollVietQrQueries } from './payroll-vietqr.ts';
import { hrDeclarationCommands, hrDeclarationQueries } from './declaration-export.ts';
import { hrBankTemplateCommands, hrBankTemplateQueries } from './bank-template.ts';
import { hrDepartmentCommands, hrDepartmentQueries } from './departments.ts';
import { hrWorkLocationCommands, hrWorkLocationQueries } from './work-locations.ts';
import { hrLeaveCommands, hrLeaveQueries } from './leave.ts';
import { hrLeaveCarryoverCommands, hrLeaveCarryoverQueries } from './leave-carryover.ts';
import { hrLeaveCalendarCommands, hrLeaveCalendarQueries } from './leave-calendar.ts';
import { hrLeaveRequestCommands, hrLeaveRequestQueries } from './leave-requests.ts';
import { hrAttendanceCommands, hrAttendanceQueries } from './attendance.ts';
import { hrKioskCommands, hrKioskQueries } from './kiosk.ts';
import { hrAttendanceImportCommands, hrAttendanceImportQueries } from './attendance-import.ts';
import { hrAttendanceCorrectionCommands, hrAttendanceCorrectionQueries } from './attendance-corrections.ts';
import { hrAttendanceWorkbenchCommands, hrAttendanceWorkbenchQueries } from './attendance-workbench.ts';
import { hrCompOffCommands, hrCompOffQueries } from './comp-off.ts';
import { hrOnboardingCommands, hrOnboardingQueries } from './onboarding.ts';
import { hrJourneyCommands, hrJourneyQueries } from './employee-journey.ts';
import { hrJourneyFlowCommands, hrJourneyFlowQueries } from './journey-flow.ts';
import { hrOvertimeCapFlowCommands, hrOvertimeCapFlowQueries } from './overtime-cap-flow.ts';
import { hrBranchGapFlowCommands, hrBranchGapFlowQueries } from './branch-gap-flow.ts';
import { hrLeaveCarryoverFlowCommands, hrLeaveCarryoverFlowQueries } from './leave-carryover-flow.ts';
import { hrComplianceDocFlowCommands, hrComplianceDocFlowQueries } from './compliance-doc-flow.ts';
import { hrOvertimeCommands, hrOvertimeQueries } from './overtime.ts';
import { hrProbationCommands, hrProbationQueries } from './probation.ts';
import { hrBusinessTripCommands, hrBusinessTripQueries } from './business-trips.ts';
import { hrBusinessTripExpenseCommands, hrBusinessTripExpenseQueries } from './business-trip-expenses.ts';
import { hrStaffExpenseCommands, hrStaffExpenseQueries } from './staff-expenses.ts';
import { hrStaffExpenseXlsxCommands } from './staff-expenses-xlsx.ts';
import { hrSalesCommissionCommands, hrSalesCommissionQueries } from './sales-commission.ts';
import { hrSalesCommissionXlsxCommands } from './sales-commission-xlsx.ts';
import { hrPayrollBudgetCommands, hrPayrollBudgetQueries } from './payroll-budget.ts';
import { hrPayrollBudgetXlsxCommands } from './payroll-budget-xlsx.ts';
import { hrGlobalDeductionRuleCommands, hrGlobalDeductionRuleQueries } from './global-deduction-rules.ts';
import { hrGlobalPayrollBriefCommands, hrGlobalPayrollBriefQueries } from './global-payroll-brief.ts';
import { hrJobPayChangeCommands, hrJobPayChangeQueries } from './job-pay-changes.ts';
import { hrPerformanceCompCommands, hrPerformanceCompQueries } from './performance-comp.ts';
import { hrPayslipPdfQueries } from './payslip-pdf.ts';
import { hrPayrollAdjustmentCommands, hrPayrollAdjustmentQueries } from './payroll-adjustments.ts';
import { hrSalaryAdvanceCommands, hrSalaryAdvanceQueries } from './salary-advance.ts';
import { hrAddendumAssetsCommands, hrAddendumAssetsQueries } from './addendum-assets.ts';
import { hrAddendumEsignCommands } from './addendum-esign.ts';
import { hrOkrCommands, hrOkrQueries } from './okr.ts';
import { hrShiftCommands, hrShiftQueries } from './shifts.ts';
import { hrShiftOpenCommands, hrShiftOpenQueries } from './shifts-open.ts';
import { hrShiftSmartCommands } from './shifts-smart.ts';
import { hrShiftAiCommands, hrShiftAiQueries } from './shifts-ai.ts';
import { hrBranchGapQueries } from './branch-gaps.ts';
import { hrBranchSummaryQueries } from './branch-summary.ts';
import { hrTeamCommands, hrTeamQueries } from './team-directory.ts';
import { hrRecruitingCommands, hrRecruitingQueries } from './recruiting.ts';
import { hrRecruitingFollowUpCommands, hrRecruitingFollowUpQueries } from './recruiting-followup.ts';
import { hrRecruitingHandoverQueries } from './recruiting-handover.ts';
import { hrRecruitingEmailCommands, hrRecruitingEmailQueries } from './recruiting-email.ts';
import { hrRecruitingOffersCommands, hrRecruitingOffersQueries } from './recruiting-offers.ts';
import {
  hrRecruitingPipelineCommands,
  hrRecruitingPipelineQueries,
} from './recruiting-pipeline.ts';
import { hrTodayQueries } from './today.ts';
import { hrRecruitingAnalyticsQueries } from './recruiting-analytics.ts';
import { hrRecruitingIntakeCommands, hrRecruitingIntakeQueries } from './recruiting-intake.ts';
import { hrRecruitingScreenCommands, hrRecruitingScreenQueries } from './recruiting-screen.ts';
import { hrSelfCoworkerQueries } from './self-coworker.ts';
import { hrPayslipPolicyCommands, hrPayslipPolicyQueries } from './payslip-policy.ts';
import { hrPayslipEmailCommands, hrPayslipEmailQueries } from './payslip-email.ts';
import { hrEmployeeBulkCommands, hrEmployeeBulkQueries } from './employee-bulk-io.ts';
import { hrExecutiveCommands, hrExecutiveQueries } from './executive-dashboard.ts';
import { hrStage8cCommands, hrStage8cQueries } from './stage8c-compensation.ts';
import { hrAttendancePayPolicyCommands, hrAttendancePayPolicyQueries } from './attendance-pay-policy.ts';
import { hrAttendancePayCommands, hrAttendancePayQueries } from './attendance-pay.ts';
import { hrBranchPayrollCostCommands, hrBranchPayrollCostQueries } from './branch-payroll-cost.ts';
import { hrStage8dCommands, hrStage8dQueries } from './stage8d.ts';
import { hrDependentRequestCommands, hrDependentRequestQueries } from './dependents.ts';
import { hrContractRenewalCommands, hrContractRenewalQueries } from './contract-renewal.ts';
import { hrContractLifecycleCommands, hrContractLifecycleQueries } from './contract-lifecycle.ts';
import { hrMinutesCopyCommands, hrMinutesCopyQueries } from './minutes-copy.ts';
import { hrCertificateCommands, hrCertificateQueries } from './certificates.ts';
import { hrEmployeeDocumentCommands, hrEmployeeDocumentQueries } from './employee-documents.ts';
import { hrHolidayCommands, hrHolidayQueries } from './holidays.ts';
import { hrRecognitionDisciplineCommands, hrRecognitionDisciplineQueries } from './recognition-discipline.ts';
import { hrStage11cCommands, hrStage11cQueries } from './stage11c-ess.ts';
import { hrApprovalHubCommands, hrApprovalHubQueries } from './approval-hub.ts';
import { hrAppraisalCommands, hrAppraisalQueries } from './appraisal.ts';
import { hrBhxhC12Commands, hrBhxhC12Queries } from './bhxh-c12.ts';
import { hrPitFinalizationCommands, hrPitFinalizationQueries } from './pit-finalization.ts';
import { hrDepartmentCostCommands, hrDepartmentCostQueries } from './department-cost.ts';
import { hrChatCommands, hrChatQueries } from './chat-notifications.ts';
import { hrPayslipChatCommands, hrPayslipChatQueries } from './payslip-chat.ts';
import { hrChatReminderCommands, hrChatReminderQueries } from './chat-reminders.ts';
import { hrContractorCommands, hrContractorQueries } from './contractors.ts';
import { hrContractorAiCommands, hrContractorAiQueries } from './contractor-ai.ts';
import { hrContractorPayoutCommands, hrContractorPayoutQueries } from './contractor-payouts.ts';
import { hrContractorVietQrQueries } from './contractor-vietqr.ts';
import { hrContractorPostingCommands } from './contractor-posting.ts';
import { hrPreboardingCommands, hrPreboardingQueries } from './preboarding.ts';
import { hrPreboardingAiCommands, hrPreboardingAiQueries } from './preboarding-ai.ts';
import { hrTimesheetSignoffCommands, hrTimesheetSignoffQueries } from './timesheet-signoff.ts';
import { hrTimesheetFreezeAiCommands, hrTimesheetFreezeAiQueries } from './timesheet-signoff-ai.ts';
import { hrPayrollVarianceCommands, hrPayrollVarianceQueries } from './payroll-variance.ts';
import { hrFilingPackCommands, hrFilingPackQueries } from './filing-pack.ts';
import { hrBhxhPackCommands, hrBhxhPackQueries } from './bhxh-fund-pack.ts';
import { hrPayrollGlReconcileCommands } from './payroll-gl-reconcile.ts';
import { hrPitAnnualPackCommands, hrPitAnnualPackQueries } from './pit-annual-pack.ts';
import { hrPitAnnualReconcileCommands, hrPitAnnualReconcileQueries } from './pit-annual-reconcile.ts';
import { hrBhxhReconcileCommands, hrBhxhReconcileQueries } from './bhxh-fund-reconcile.ts';
import { hrOffboardingPackCommands, hrOffboardingPackQueries } from './offboarding-pack.ts';
import { hrOffboardingHubCommands, hrOffboardingHubQueries } from './offboarding-hub.ts';
import { hrContractConversionCommands, hrContractConversionQueries } from './contract-conversion.ts';
import { hrSelfHubCommands, hrSelfHubQueries } from './self-hub.ts';
import { hrPayrollCloseHubCommands, hrPayrollCloseHubQueries } from './payroll-close-hub.ts';
import { hrPayrollGuidedCommands, hrPayrollGuidedQueries } from './payroll-guided.ts';
import {
  hrTeamManagerConsoleCommands,
  hrTeamManagerConsoleQueries,
} from './team-manager-console.ts';
import { hrNotificationCommands } from './notifications.ts';
import { mcpHrQueries } from './mcp.ts';
import { hrVyOpsDispatchCommands, hrVyOpsDispatchQueries } from './vy-ops-dispatch.ts';

export * from './attendance-import.ts';
export * from './kiosk.ts';
export * from './departments.ts';
export * from './work-locations.ts';
export * from './employees.ts';
export * from './onboarding-completeness.ts';
export * from './employee-journey.ts';
export * from './journey-flow.ts';
export * from './overtime-cap-flow.ts';
export * from './branch-gap-flow.ts';
export * from './leave-carryover-flow.ts';
export * from './compliance-doc-flow.ts';
export * from './contract-renewal.ts';
export * from './contract-lifecycle.ts';
export * from './employee-bulk-io.ts';
export * from './contract-pdf.ts';
export * from './leave.ts';
export * from './leave-carryover.ts';
export * from './leave-calendar.ts';
export * from './leave-requests.ts';
export * from './recruiting.ts';
export * from './recruiting-followup.ts';
export * from './recruiting-handover.ts';
export * from './recruiting-email.ts';
export * from './recruiting-email-mail.ts';
export * from './recruiting-offers.ts';
export * from './recruiting-pipeline.ts';
export * from './offer-pdf.ts';
export * from './today.ts';
export * from './holidays.ts';
export * from './recruiting-analytics.ts';
export * from './recruiting-intake.ts';
export * from './recruiting-screen.ts';
export * from './self-coworker.ts';
export * from './payslip-policy.ts';
export * from './payslip-email.ts';
export * from './payslip-email-mail.ts';
export * from './payroll-run.ts';
export * from './attendance-pay-policy.ts';
export * from './attendance-pay.ts';
export * from './branch-payroll-cost.ts';
export * from './payroll-vietqr.ts';
export { contractorVietQrGet } from './contractor-vietqr.ts';
export * from './payroll-preview.ts';
export * from './payroll-variance.ts';
export * from './filing-pack.ts';
export * from './bhxh-fund-pack.ts';
export {
  buildBhxhFundPackWorkbook,
  type BhxhC12ExportMeta,
  type BhxhC12ExportRow,
  type BuildBhxhFundPackWorkbookInput,
  type Tk1TsReadinessRow,
} from './bhxh-fund-xlsx.ts';
export {
  buildFilingPackWorkbook,
  inspectFilingPackWorkbook,
  type BuildFilingPackWorkbookInput,
} from './filing-pack-xlsx.ts';
export * from './pit-annual-pack.ts';
export {
  buildPitAnnualPackWorkbook,
  type BuildPitAnnualPackWorkbookInput,
  type PitAnnualChecklistExportRow,
} from './pit-annual-xlsx.ts';
export * from './payroll-gl-reconcile.ts';
export * from './pit-annual-reconcile.ts';
export * from './bhxh-fund-reconcile.ts';
export * from './offboarding-pack.ts';
export * from './offboarding-hub.ts';
export * from './contract-conversion.ts';
export * from './self-hub.ts';
export * from './payroll-close-hub.ts';
export * from './payroll-guided.ts';
export * from './team-manager-console.ts';
export * from './notifications.ts';
export * from './mcp.ts';
export * from './vy-ops-dispatch.ts';
export {
  evaluateExpenseDuplicates,
  isUnrejectedExpenseStatus,
  normalizeExpenseInvoiceNumber,
  type DuplicateExpenseCandidate,
  type DuplicateExpenseInfo,
} from './business-trip-expenses.ts';
export * from './staff-expenses.ts';
export * from './sales-commission.ts';
export * from './payroll-budget.ts';
export * from './global-deduction-rules.ts';
export * from './job-pay-changes.ts';
export {
  BUDGET_XLSX_SHEET_NAMES,
  budgetExportXlsx,
  buildPayrollBudgetWorkbook,
  inspectPayrollBudgetWorkbook,
  neutralizeBudgetCellText,
  type BuildPayrollBudgetWorkbookInput,
  type InspectedPayrollBudgetWorkbook,
} from './payroll-budget-xlsx.ts';
export {
  buildSalesCommissionWorkbook,
  commissionExportXlsx,
  inspectSalesCommissionWorkbook,
  neutralizeCommissionCellText,
  type BuildSalesCommissionWorkbookInput,
  type InspectedSalesCommissionWorkbook,
  type SalesCommissionEmployeeSummaryRow,
  type SalesCommissionExportRow,
} from './sales-commission-xlsx.ts';
export {
  buildStaffExpenseRegisterWorkbook,
  inspectStaffExpenseRegisterWorkbook,
  neutralizeStaffExpenseCellText,
  staffExpenseExportXlsx,
  type BuildStaffExpenseRegisterWorkbookInput,
  type StaffExpenseExportRow,
  type StaffExpenseSubtotalRow,
} from './staff-expenses-xlsx.ts';
export * from './payroll-posting.ts';
export * from './declarations.ts';
export * from './labor-register.ts';
export * from './bank-template.ts';
export * from './shifts.ts';
export * from './shifts-open.ts';
export * from './shifts-smart.ts';
export * from './overtime-caps.ts';
export * from './branch-gaps.ts';
export * from './branch-summary.ts';
export * from './timesheet-signoff.ts';
export * from './attendance-workbench.ts';
export * from './executive-dashboard.ts';
export * from './department-cost.ts';
export * from './team-directory.ts';
export type { HrRaiseImpactSource } from './stage8c-compensation.ts';
export { declarationMonths, type HrLaborCheckFact, type HrLaborCheckSnapshot } from './declaration-export.ts';
export * from './dependents.ts';
export { buildDeclarationWorkbook, amountCell } from './declaration-xlsx.ts';
export { buildBankFileWorkbook } from './bank-file-xlsx.ts';

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() signature and collapses TS2590 union explosion across 145+ HR commands.
export const hrCommands: CommandDef<any, any>[] = [...hrDepartmentCommands, ...hrWorkLocationCommands, ...hrEmployeeCommands, ...hrEmployeeBulkCommands, ...hrPayrollCommands, ...hrPostingCommands, ...hrPaymentCommands, ...hrBankFileCommands, ...hrDeclarationCommands, ...hrBankTemplateCommands, ...hrLeaveCommands, ...hrLeaveCarryoverCommands, ...hrLeaveCalendarCommands, ...hrLeaveRequestCommands, ...hrAttendanceCommands, ...hrKioskCommands, ...hrAttendanceImportCommands, ...hrAttendanceCorrectionCommands, ...hrAttendanceWorkbenchCommands, ...hrCompOffCommands, ...hrOnboardingCommands, ...hrJourneyCommands, ...hrJourneyFlowCommands, ...hrOvertimeCapFlowCommands, ...hrBranchGapFlowCommands, ...hrLeaveCarryoverFlowCommands, ...hrComplianceDocFlowCommands, ...hrOvertimeCommands, ...hrProbationCommands, ...hrSalaryAdvanceCommands, ...hrPayrollAdjustmentCommands, ...hrBusinessTripCommands, ...hrBusinessTripExpenseCommands, ...hrStaffExpenseCommands, ...hrStaffExpenseXlsxCommands, ...hrSalesCommissionCommands, ...hrSalesCommissionXlsxCommands, ...hrPayrollBudgetCommands, ...hrPayrollBudgetXlsxCommands, ...hrGlobalDeductionRuleCommands, ...hrGlobalPayrollBriefCommands, ...hrJobPayChangeCommands, ...hrPerformanceCompCommands, ...hrAddendumAssetsCommands, ...hrAddendumEsignCommands, ...hrOkrCommands, ...hrShiftCommands, ...hrShiftOpenCommands, ...hrShiftSmartCommands, ...hrShiftAiCommands, ...hrTeamCommands, ...hrRecruitingCommands, ...hrRecruitingFollowUpCommands, ...hrRecruitingEmailCommands, ...hrRecruitingOffersCommands, ...hrRecruitingPipelineCommands, ...hrRecruitingIntakeCommands, ...hrRecruitingScreenCommands, ...hrPayslipPolicyCommands, ...hrPayslipEmailCommands, ...hrExecutiveCommands, ...hrStage8cCommands, ...hrAttendancePayPolicyCommands, ...hrAttendancePayCommands, ...hrBranchPayrollCostCommands, ...hrStage8dCommands, ...hrDependentRequestCommands, ...hrContractRenewalCommands, ...hrContractLifecycleCommands, ...hrMinutesCopyCommands, ...hrCertificateCommands, ...hrEmployeeDocumentCommands, ...hrHolidayCommands, ...hrRecognitionDisciplineCommands, ...hrStage11cCommands, ...hrApprovalHubCommands, ...hrAppraisalCommands, ...hrBhxhC12Commands, ...hrPitFinalizationCommands, ...hrDepartmentCostCommands, ...hrChatCommands, ...hrPayslipChatCommands, ...hrChatReminderCommands, ...hrContractorCommands, ...hrContractorPayoutCommands, ...hrContractorPostingCommands, ...hrContractorAiCommands, ...hrPreboardingCommands, ...hrPreboardingAiCommands, ...hrTimesheetSignoffCommands, ...hrTimesheetFreezeAiCommands, ...hrPayrollVarianceCommands, ...hrFilingPackCommands, ...hrBhxhPackCommands, ...hrPitAnnualPackCommands, ...hrPayrollGlReconcileCommands, ...hrPitAnnualReconcileCommands, ...hrBhxhReconcileCommands, ...hrOffboardingPackCommands, ...hrOffboardingHubCommands, ...hrContractConversionCommands, ...hrSelfHubCommands, ...hrPayrollCloseHubCommands, ...hrPayrollGuidedCommands, ...hrTeamManagerConsoleCommands, ...hrNotificationCommands, ...hrVyOpsDispatchCommands];
// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() signature and collapses TS2590 union explosion across 130+ HR queries.
export const hrQueries: QueryDef<any, any>[] = [...hrDepartmentQueries, ...hrWorkLocationQueries, ...hrEmployeeQueries, ...hrEmployeeBulkQueries, ...hrPayrollQueries, ...hrPayrollPreviewQueries, ...hrPaymentQueries, ...hrBankFileQueries, ...hrPayrollVietQrQueries, ...hrDeclarationQueries, ...hrBankTemplateQueries, ...hrLeaveQueries, ...hrLeaveCarryoverQueries, ...hrLeaveCalendarQueries, ...hrLeaveRequestQueries, ...hrAttendanceQueries, ...hrKioskQueries, ...hrAttendanceImportQueries, ...hrAttendanceCorrectionQueries, ...hrAttendanceWorkbenchQueries, ...hrCompOffQueries, ...hrOnboardingQueries, ...hrJourneyQueries, ...hrJourneyFlowQueries, ...hrOvertimeCapFlowQueries, ...hrBranchGapFlowQueries, ...hrLeaveCarryoverFlowQueries, ...hrComplianceDocFlowQueries, ...hrOvertimeQueries, ...hrProbationQueries, ...hrSalaryAdvanceQueries, ...hrPayrollAdjustmentQueries, ...hrBusinessTripQueries, ...hrBusinessTripExpenseQueries, ...hrStaffExpenseQueries, ...hrSalesCommissionQueries, ...hrPayrollBudgetQueries, ...hrGlobalDeductionRuleQueries, ...hrGlobalPayrollBriefQueries, ...hrJobPayChangeQueries, ...hrPerformanceCompQueries, ...hrPayslipPdfQueries, ...hrAddendumAssetsQueries, ...hrOkrQueries, ...hrShiftQueries, ...hrShiftOpenQueries, ...hrShiftAiQueries, ...hrBranchGapQueries, ...hrBranchSummaryQueries, ...hrTeamQueries, ...hrRecruitingQueries, ...hrRecruitingFollowUpQueries, ...hrRecruitingHandoverQueries, ...hrRecruitingEmailQueries, ...hrRecruitingOffersQueries, ...hrRecruitingPipelineQueries, ...hrTodayQueries, ...hrRecruitingAnalyticsQueries, ...hrRecruitingIntakeQueries, ...hrRecruitingScreenQueries, ...hrSelfCoworkerQueries, ...hrPayslipPolicyQueries, ...hrPayslipEmailQueries, ...hrExecutiveQueries, ...hrStage8cQueries, ...hrAttendancePayPolicyQueries, ...hrAttendancePayQueries, ...hrBranchPayrollCostQueries, ...hrStage8dQueries, ...hrDependentRequestQueries, ...hrContractRenewalQueries, ...hrContractLifecycleQueries, ...hrMinutesCopyQueries, ...hrCertificateQueries, ...hrEmployeeDocumentQueries, ...hrHolidayQueries, ...hrRecognitionDisciplineQueries, ...hrStage11cQueries, ...hrApprovalHubQueries, ...hrAppraisalQueries, ...hrBhxhC12Queries, ...hrPitFinalizationQueries, ...hrDepartmentCostQueries, ...hrChatQueries, ...hrPayslipChatQueries, ...hrChatReminderQueries, ...hrContractorQueries, ...hrContractorPayoutQueries, ...hrContractorVietQrQueries, ...hrContractorAiQueries, ...hrPreboardingQueries, ...hrPreboardingAiQueries, ...hrTimesheetSignoffQueries, ...hrTimesheetFreezeAiQueries, ...hrPayrollVarianceQueries, ...hrFilingPackQueries, ...hrBhxhPackQueries, ...hrPitAnnualPackQueries, ...hrPitAnnualReconcileQueries, ...hrBhxhReconcileQueries, ...hrOffboardingPackQueries, ...hrOffboardingHubQueries, ...hrContractConversionQueries, ...hrSelfHubQueries, ...hrPayrollCloseHubQueries, ...hrPayrollGuidedQueries, ...hrTeamManagerConsoleQueries, ...mcpHrQueries, ...hrVyOpsDispatchQueries];
export { buildHrMinutesCopyCommands } from './minutes-copy.ts';
export { addendumEsignSync } from './addendum-esign.ts';
export { computeOffboardingSettlementFromData } from './stage8d.ts';
export { computeCertificateExpiryState, type HrCertificateComplianceSource } from './certificates.ts';
export { computeDocumentExpiryState, type HrEmployeeDocumentChecklistAiSource } from './employee-documents.ts';
export {
  computeDisciplineExpungedAfterOn,
  computeDisciplineProceduralWarnings,
  type HrRecognitionDisciplineAiSource,
} from './recognition-discipline.ts';
export type { HrApprovalTriageAiSource } from './approval-hub.ts';
export type { HrAppraisalReviewDraftSource } from './appraisal.ts';
export type { HrPitFinalizationAiItemFact, HrPitFinalizationAiSource } from './pit-finalization.ts';
export {
  pitAuthorizationPdfFilename,
  pitAuthorizationPdfTitle,
  renderPitAuthorizationPdf,
  type PitAuthorizationDocument,
} from './pit-finalization-pdf.ts';
export type { HrProbationBriefSource } from './probation.ts';
export type { HrSelfAiStatusContext, HrSelfPolicyNoteCandidate, HrSelfPolicySearchContext } from './self-coworker.ts';
export type { HrAddendumCheckSource, HrAssetClearanceAiSource } from './addendum-assets.ts';
export type { HrOkrDraftSource } from './okr.ts';
export type { HrOneOnOneAiSource, HrPulseThemeAiSource } from './stage8d.ts';
export {
  addMonthOffset,
  buildInstallmentSchedule,
  readAdvancePolicy,
  type HrSalaryAdvanceAiSource,
} from './salary-advance.ts';
export {
  addendumPdfFilename,
  addendumPdfTitle,
  formatPayDeltaLabel,
  renderContractAddendumPdf,
  type ContractAddendumDocument,
} from './addendum-pdf.ts';
export {
  offboardingPdfFilename,
  offboardingPdfTitle,
  renderOffboardingMinutesPdf,
  type OffboardingMinutesAssetItem,
  type OffboardingMinutesDocument,
  type OffboardingMinutesTaskItem,
} from './offboarding-pdf.ts';
export {
  employmentLetterPdfFilename,
  employmentLetterPdfTitle,
  renderEmploymentLetterPdf,
  type EmploymentLetterDocument,
} from './employment-letter-pdf.ts';
export {
  buildVietnamPayslipRows,
  formatPayslipMoney,
  payslipPdfFilename,
  renderPayslipPdf,
  type PayslipItemizedRows,
  type PayslipPdfDocument,
} from './payslip-pdf.ts';
export type {
  HrGlobalPayrollBriefEmployeeRow,
  HrGlobalPayrollBriefSourceData,
  HrGlobalPayrollBriefSourcePayload,
} from './global-payroll-brief.ts';
export { maskBankAccountNumber } from './stage11c-ess.ts';
export { parseC12Csv, type HrC12AiSource } from './bhxh-c12.ts';
export {
  CONTRACTOR_DECLARATION_KINDS,
  QTT_05_2_LAYOUT,
  buildQtt052,
  qtt052DraftBanner,
  type Qtt052ContractorRow,
  type Qtt052Input,
} from './contractor-declarations.ts';
export type { HrContractorAiSource } from './contractor-ai.ts';
export type { HrPreboardingAiSource } from './preboarding-ai.ts';
export { shiftScheduleAiSource, type HrShiftScheduleAiSource } from './shifts-ai.ts';
export { timesheetFreezeAiSource, type HrTimesheetFreezeAiSource } from './timesheet-signoff-ai.ts';
export type { HrPerformanceCompBriefSourceData } from './performance-comp.ts';
export { hrManifest } from './manifest.ts';
