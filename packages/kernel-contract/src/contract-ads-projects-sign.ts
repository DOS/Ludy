// SPDX-License-Identifier: AGPL-3.0-only
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  zAdsConversionAdvisorInput,
  zAdsConversionAdvisorResult,
  zAdsConversionConsentSetInput,
  zAdsConversionConsentView,
  zAdsConversionDestinationApplyActionInput,
  zAdsConversionDestinationDeleteInput,
  zAdsConversionDestinationSaveRpcInput,
  zAdsConversionDestinationView,
  zAdsConversionEventLogListInput,
  zAdsConversionEventLogView,
  zAdsConversionHealthInput,
  zAdsConversionHealthSummary,
  zAdsConversionRetryInput,
  zAdsConversionSendTestInput,
} from './ads-conversions.ts';
import {
  zAdsCreativeArchiveCall,
  zAdsCreativeAssetView,
  zAdsCreativeGenerateAsked,
  zAdsCreativeGenerateRequestCall,
  zAdsCreativeMediaItem,
  zAdsCreativeRequestView,
  zAdsCreativeSaveCall,
} from './ads-creative.ts';
import { zId } from './schemas.ts';
import {
  zProjectProofArchiveInput,
  zProjectProofArchiveResult,
  zProjectProofCreateInput,
  zProjectProofDecideInput,
  zProjectProofDetail,
  zProjectProofGetInput,
  zProjectProofListInput,
  zProjectProofListResult,
  zProjectProofMutateResult,
  zProjectProofPinCreateInput,
  zProjectProofPinLinkTaskInput,
  zProjectProofPinLinkTaskResult,
  zProjectProofPinMutateResult,
  zProjectProofPinResolveInput,
  zProjectProofUpdateInput,
} from './projects-proofs.ts';
import {
  zProjectSiteLogCreateInput,
  zProjectSiteLogDeleteInput,
  zProjectSiteLogDeleteResult,
  zProjectSiteLogDetail,
  zProjectSiteLogGetInput,
  zProjectSiteLogListInput,
  zProjectSiteLogListResult,
  zProjectSiteLogMutateResult,
  zProjectSiteLogPhotoDeleteInput,
  zProjectSiteLogPhotoDeleteResult,
  zProjectSiteLogPhotoMutateResult,
  zProjectSiteLogPhotoUpdateInput,
  zProjectSiteLogPublishInput,
  zProjectSiteLogUpdateInput,
} from './projects-site-logs.ts';
import {
  zProjectSubcontractCertCreateInput,
  zProjectSubcontractCertDecideInput,
  zProjectSubcontractCertDecideResult,
  zProjectSubcontractCertDeleteInput,
  zProjectSubcontractCertDeleteResult,
  zProjectSubcontractCertMutateResult,
  zProjectSubcontractCertUpdateInput,
  zProjectSubcontractCreateInput,
  zProjectSubcontractDeleteInput,
  zProjectSubcontractDeleteResult,
  zProjectSubcontractDetail,
  zProjectSubcontractGetInput,
  zProjectSubcontractListInput,
  zProjectSubcontractListResult,
  zProjectSubcontractMutateResult,
  zProjectSubcontractSummaryInput,
  zProjectSubcontractSummaryResult,
  zProjectSubcontractUpdateInput,
} from './projects-subcontracts.ts';
import {
  zProjectMaterialReceiptCreateInput,
  zProjectMaterialReceiptDecideInput,
  zProjectMaterialReceiptDecideResult,
  zProjectMaterialReceiptDeleteInput,
  zProjectMaterialReceiptDeleteResult,
  zProjectMaterialReceiptDetail,
  zProjectMaterialReceiptGetInput,
  zProjectMaterialReceiptListInput,
  zProjectMaterialReceiptListResult,
  zProjectMaterialReceiptMutateResult,
  zProjectMaterialReceiptSummaryInput,
  zProjectMaterialReceiptSummaryResult,
  zProjectMaterialReceiptUpdateInput,
} from './projects-material-receipts.ts';
import {
  zProjectHandoverCreateInput,
  zProjectHandoverDeleteInput,
  zProjectHandoverDeleteResult,
  zProjectHandoverDetail,
  zProjectHandoverGetInput,
  zProjectHandoverListInput,
  zProjectHandoverListResult,
  zProjectHandoverMarkReadyInput,
  zProjectHandoverMutateResult,
  zProjectHandoverSignInput,
  zProjectHandoverUpdateInput,
  zProjectHandoverVoidInput,
  zProjectPunchItemCreateInput,
  zProjectPunchItemDeleteInput,
  zProjectPunchItemDeleteResult,
  zProjectPunchItemDetail,
  zProjectPunchItemGetInput,
  zProjectPunchItemListInput,
  zProjectPunchItemListResult,
  zProjectPunchItemMutateResult,
  zProjectPunchItemPhotoDeleteInput,
  zProjectPunchItemPhotoDeleteResult,
  zProjectPunchItemTransitionInput,
  zProjectPunchItemUpdateInput,
  zProjectPunchListSummaryInput,
  zProjectPunchListSummaryResult,
} from './projects-punch-handover.ts';
import {
  zProjectEquipmentAssetCreateInput,
  zProjectEquipmentAssetDeleteInput,
  zProjectEquipmentAssetDeleteResult,
  zProjectEquipmentAssetDetail,
  zProjectEquipmentAssetGetInput,
  zProjectEquipmentAssetListInput,
  zProjectEquipmentAssetListResult,
  zProjectEquipmentAssetMutateResult,
  zProjectEquipmentAssetUpdateInput,
  zProjectEquipmentCheckoutCancelInput,
  zProjectEquipmentCheckoutCreateInput,
  zProjectEquipmentCheckoutDetail,
  zProjectEquipmentCheckoutGetInput,
  zProjectEquipmentCheckoutListInput,
  zProjectEquipmentCheckoutListResult,
  zProjectEquipmentCheckoutMutateResult,
  zProjectEquipmentCheckoutReturnInput,
  zProjectEquipmentCheckoutSummaryInput,
  zProjectEquipmentCheckoutSummaryResult,
  zProjectEquipmentCheckoutUpdateInput,
  zProjectEquipmentPhotoDeleteInput,
  zProjectEquipmentPhotoDeleteResult,
} from './projects-equipment.ts';
import {
  zProjectDrawingArchiveInput,
  zProjectDrawingCreateInput,
  zProjectDrawingDeleteInput,
  zProjectDrawingDeleteResult,
  zProjectDrawingDetail,
  zProjectDrawingGetInput,
  zProjectDrawingListInput,
  zProjectDrawingListResult,
  zProjectDrawingMutateResult,
  zProjectDrawingRevisionApproveIfcInput,
  zProjectDrawingRevisionDeleteInput,
  zProjectDrawingRevisionDeleteResult,
  zProjectDrawingRevisionListInput,
  zProjectDrawingRevisionListResult,
  zProjectDrawingRevisionMutateResult,
  zProjectDrawingRevisionSupersedeInput,
  zProjectDrawingUpdateInput,
} from './projects-drawings.ts';
import {
  zProjectRfiSubmittalCloseInput,
  zProjectRfiSubmittalCreateRpcInput,
  zProjectRfiSubmittalDetail,
  zProjectRfiSubmittalEntryAddRpcInput,
  zProjectRfiSubmittalEntryMutateResult,
  zProjectRfiSubmittalGetInput,
  zProjectRfiSubmittalHandoffInput,
  zProjectRfiSubmittalListInput,
  zProjectRfiSubmittalListResult,
  zProjectRfiSubmittalMutateResult,
  zProjectRfiSubmittalUpdateInput,
  zProjectRfiSubmittalVoidInput,
} from './projects-rfi-submittals.ts';
import {
  zProjectMessengerCardPreviewInput,
  zProjectMessengerCardPreviewResult,
  zProjectMessengerThreadActionsInput,
  zProjectMessengerThreadActionsResult,
  zProjectTaskFromMessengerMessageInput,
  zProjectTaskFromMessengerMessageResult,
} from './projects-messenger.ts';
import {
  zProjectChangeOrderApplyInput,
  zProjectChangeOrderApplyResult,
  zProjectChangeOrderCancelInput,
  zProjectChangeOrderCreateInput,
  zProjectChangeOrderEsignStatusInput,
  zProjectChangeOrderEsignStatusResult,
  zProjectChangeOrderGetInput,
  zProjectChangeOrderGetResult,
  zProjectChangeOrderLinkEsignInput,
  zProjectChangeOrderLinkEsignResult,
  zProjectChangeOrderListInput,
  zProjectChangeOrderListResult,
  zProjectChangeOrderMutateResult,
  zProjectChangeOrderRecordInternalDecisionInput,
  zProjectChangeOrderSendToPortalInput,
  zProjectChangeOrderSyncEsignInput,
  zProjectChangeOrderSyncEsignResult,
  zProjectChangeOrderUpdateInput,
  zProjectChangeOrderVyDraftInput,
  zProjectChangeOrderVyDraftResult,
} from './projects-change-orders.ts';
import {
  zProjectWorkOrderAcceptInput,
  zProjectWorkOrderAcceptResult,
  zProjectWorkOrderAuditSubmissionInput,
  zProjectWorkOrderAuditSubmissionResult,
  zProjectWorkOrderCancelInput,
  zProjectWorkOrderCreateInput,
  zProjectWorkOrderCreateResult,
  zProjectWorkOrderDraftBriefInput,
  zProjectWorkOrderDraftBriefResult,
  zProjectWorkOrderGetInput,
  zProjectWorkOrderGetResult,
  zProjectWorkOrderListInput,
  zProjectWorkOrderListResult,
  zProjectWorkOrderMutateResult,
  zProjectWorkOrderRequestRevisionInput,
  zProjectWorkOrderRevokeLinkInput,
  zProjectWorkOrderRotateLinkInput,
  zProjectWorkOrderRotateLinkResult,
  zProjectWorkOrderUpdateInput,
} from './projects-work-orders.ts';
import {
  zProjectCashAdvanceCancelInput,
  zProjectCashAdvanceCreateInput,
  zProjectCashAdvanceGetInput,
  zProjectCashAdvanceGetResult,
  zProjectCashAdvanceLinkFinanceAdvanceInput,
  zProjectCashAdvanceLinkFinanceAdvanceResult,
  zProjectCashAdvanceListInput,
  zProjectCashAdvanceListResult,
  zProjectCashAdvanceLiveFinanceStatusInput,
  zProjectCashAdvanceLiveFinanceStatusResult,
  zProjectCashAdvanceMutateResult,
  zProjectCashAdvanceProposeFinanceAdvanceInput,
  zProjectCashAdvanceProposeFinanceAdvanceResult,
  zProjectCashAdvanceProposeFinanceSettlementInput,
  zProjectCashAdvanceProposeFinanceSettlementResult,
  zProjectCashAdvanceRecordCashReturnInput,
  zProjectCashAdvanceRecordCashReturnResult,
  zProjectCashAdvanceResetFinanceLinkInput,
  zProjectCashAdvanceResetFinanceLinkResult,
  zProjectCashAdvanceSettleExpenseInput,
  zProjectCashAdvanceSettleExpenseResult,
  zProjectCashAdvanceUpdateInput,
} from './projects-cash-advances.ts';
import {
  zProjectMaterialFinanceCatalogInput,
  zProjectMaterialFinanceCatalogResult,
  zProjectMaterialGetInput,
  zProjectMaterialGetResult,
  zProjectMaterialIssueInput,
  zProjectMaterialIssueMutateResult,
  zProjectMaterialLinkFinanceMoveInput,
  zProjectMaterialListInput,
  zProjectMaterialListResult,
  PROJECT_MATERIAL_SYNC_MUTUALLY_EXCLUSIVE_ISSUE,
  validProjectMaterialSyncFinanceCostsInput,
  zProjectMaterialReturnInput,
  zProjectMaterialReturnResult,
  zProjectMaterialSyncFinanceCostsFields,
  zProjectMaterialSyncFinanceCostsResult,
  zProjectMaterialUpdateManualInput,
} from './projects-materials.ts';
import {
  PROJECT_BUDGET_LINE_CREATE_AMOUNT_ISSUE,
  PROJECT_BUDGET_LINE_UPDATE_ISSUE,
  validProjectBudgetLineCreateAmount,
  validProjectBudgetLineUpdateInput,
  zProjectBudgetLineBatchAssignInput,
  zProjectBudgetLineBatchAssignResult,
  zProjectBudgetLineBulkUpsertInput,
  zProjectBudgetLineBulkUpsertResult,
  zProjectBudgetLineCreateFields,
  zProjectBudgetLineDeleteInput,
  zProjectBudgetLineDeleteResult,
  zProjectBudgetLineListInput,
  zProjectBudgetLineListResult,
  zProjectBudgetLineMutateResult,
  zProjectBudgetLineReorderInput,
  zProjectBudgetLineReorderResult,
  zProjectBudgetLineUpdateFields,
  zProjectBudgetLineVarianceSummaryInput,
  zProjectBudgetLineVarianceSummaryResult,
} from './projects-budget-lines.ts';
import {
  zProjectSnagCreateInput,
  zProjectSnagDeleteInput,
  zProjectSnagDeleteResult,
  zProjectSnagDispatchWorkOrderInput,
  zProjectSnagDispatchWorkOrderResult,
  zProjectSnagGetInput,
  zProjectSnagLinkTaskInput,
  zProjectSnagLinkTaskResult,
  zProjectSnagListInput,
  zProjectSnagListResult,
  zProjectSnagMutateResult,
  zProjectSnagTransitionInput,
  zProjectSnagUpdateInput,
  zProjectWarrantyCreateInput,
  zProjectWarrantyDeleteInput,
  zProjectWarrantyDeleteResult,
  zProjectWarrantyListInput,
  zProjectWarrantyListResult,
  zProjectWarrantyMarkRetentionStatusInput,
  zProjectWarrantyMutateResult,
  zProjectWarrantyRequestRetentionReleaseInput,
  zProjectWarrantyRequestRetentionReleaseResult,
  zProjectWarrantySpawnMaintenanceTaskInput,
  zProjectWarrantySpawnMaintenanceTaskResult,
  zProjectWarrantySummaryInput,
  zProjectWarrantySummaryResult,
  zProjectWarrantyUpdateInput,
} from './projects-snags-warranty.ts';
import {
  zProjectBoqAdvisorInput,
  zProjectBoqAdvisorResult,
} from './projects-boq-advisor.ts';
import {
  zProjectWarrantyAdvisorInput,
  zProjectWarrantyAdvisorResult,
} from './projects-warranty-advisor.ts';
import {
  zProjectProofAdvisorInput,
  zProjectProofAdvisorResult,
  zProjectProofApplyProposalInput,
  zProjectProofApplyProposalResult,
} from './projects-proof-advisor.ts';
import {
  zProjectSiteLogAdvisorInput,
  zProjectSiteLogAdvisorResult,
  zProjectSiteLogApplyProposalInput,
  zProjectSiteLogApplyProposalResult,
} from './projects-site-log-advisor.ts';
import {
  zProjectMaterialReceiptAdvisorInput,
  zProjectMaterialReceiptAdvisorResult,
  zProjectMaterialReceiptApplyProposalInput,
  zProjectMaterialReceiptApplyProposalResult,
} from './projects-material-receipts-advisor.ts';
import {
  zProjectPunchHandoverAdvisorInput,
  zProjectPunchHandoverAdvisorResult,
  zProjectPunchHandoverApplyProposalInput,
  zProjectPunchHandoverApplyProposalResult,
} from './projects-punch-handover-advisor.ts';
import {
  zProjectEquipmentAdvisorAnalyzeInput,
  zProjectEquipmentAdvisorResult,
  zProjectEquipmentApplyProposalInput,
  zProjectEquipmentApplyProposalResult,
} from './projects-equipment-advisor.ts';
import {
  zProjectDrawingAdvisorAnalyzeInput,
  zProjectDrawingAdvisorResult,
} from './projects-drawing-advisor.ts';
import {
  zProjectSubcontractAdvisorInput,
  zProjectSubcontractAdvisorResult,
  zProjectSubcontractApplyProposalInput,
  zProjectSubcontractApplyProposalResult,
} from './projects-subcontracts-advisor.ts';
import {
  zProjectCostControlAuditInput,
  zProjectCostControlAuditResult,
  zProjectCostControlSummaryResult,
} from './projects-cost-control.ts';
import {
  zProjectImportAssistInput,
  zProjectImportAssistResult,
} from './projects-import-assist.ts';
import {
  zProjectVoiceCaptureContextInput,
  zProjectVoiceCaptureContextResult,
  zProjectVoiceCaptureInput,
  zProjectVoiceCaptureResult,
} from './projects-voice-capture.ts';
import {
  zProjectEsignHandoffVyDraftInput,
  zProjectEsignHandoffVyDraftResult,
} from './projects-esign-handoff.ts';
import {
  zPortalMessagingSettingsGetInput,
  zPortalMessagingSettingsGetResult,
  zPortalMessagingSettingsSetInput,
  zPortalMessagingSettingsSetResult,
  zPortalNotificationApproveSendInput,
  zPortalNotificationCreateAndSendInput,
  zPortalNotificationDismissInput,
  zPortalNotificationDismissResult,
  zPortalNotificationListInput,
  zPortalNotificationListResult,
  zPortalNotificationRecipientsInput,
  zPortalNotificationRecipientsResult,
  zPortalNotificationSendResult,
  zPortalNotificationVyDraftInput,
  zPortalNotificationVyDraftResult,
  zPortalZnsConsentConfirmInput,
  zPortalZnsConsentResult,
  zPortalZnsConsentRevokeInput,
} from './projects-portal-notifications.ts';
import {
  zProjectPortalCashCsatVyDraftInput,
  zProjectPortalCashCsatVyDraftResult,
} from './projects-portal-cash-csat.ts';
import {
  zProjectCommsAttachmentDeleteInput,
  zProjectCommsAttachmentDeleteResult,
  zProjectCommsAttachmentListInput,
  zProjectCommsAttachmentListResult,
  zProjectCommsBookmarkAddInput,
  zProjectCommsBookmarkMutateResult,
  zProjectCommsBookmarkRemoveInput,
  zProjectCommsBookmarksListInput,
  zProjectCommsBookmarksListResult,
  zProjectCommsChannelCreateInput,
  zProjectCommsChannelListInput,
  zProjectCommsChannelListResult,
  zProjectCommsChannelMutateResult,
  zProjectCommsChannelUpdateInput,
  zProjectCommsCheckinBlockerSummaryInput,
  zProjectCommsCheckinBlockerSummaryResult,
  zProjectCommsCheckinCreateInput,
  zProjectCommsCheckinCreateResult,
  zProjectCommsCheckinListInput,
  zProjectCommsCheckinListResult,
  zProjectCommsDecisionNoteDraftInput,
  zProjectCommsDecisionNoteDraftResult,
  zProjectCommsInboxListInput,
  zProjectCommsInboxListResult,
  zProjectCommsMessageConvertToTaskInput,
  zProjectCommsMessageConvertToTaskResult,
  zProjectCommsMessageCreateInput,
  zProjectCommsMessageCreateResult,
  zProjectCommsMessageMutateResult,
  zProjectCommsMessageOriginForTaskInput,
  zProjectCommsMessageOriginForTaskResult,
  zProjectCommsMessageReactInput,
  zProjectCommsMessageUpdateInput,
  zProjectCommsPollCloseInput,
  zProjectCommsPollCreateInput,
  zProjectCommsPollCreateResult,
  zProjectCommsPollMutateResult,
  zProjectCommsPollVoteInput,
  zProjectCommsScheduledCancelInput,
  zProjectCommsScheduledCancelResult,
  zProjectCommsScheduledListInput,
  zProjectCommsScheduledListResult,
  zProjectCommsScheduledUpdateInput,
  zProjectCommsScheduledUpdateResult,
  zProjectCommsSearchInput,
  zProjectCommsSearchResult,
  zProjectCommsThreadCreateInput,
  zProjectCommsThreadCreateResult,
  zProjectCommsThreadDigestInput,
  zProjectCommsThreadDigestResult,
  zProjectCommsThreadGetInput,
  zProjectCommsThreadGetResult,
  zProjectCommsThreadListInput,
  zProjectCommsThreadListResult,
  zProjectCommsThreadMarkReadInput,
  zProjectCommsThreadMarkReadResult,
  zProjectCommsThreadMutateResult,
  zProjectCommsThreadUpdateInput,
} from './projects-comms.ts';
import {
  zNoteWritten,
} from './notes.ts';
import {
  COLUMN_CREATE_PLACEMENT_ISSUE,
  DELETE_SAME_FALLBACK_COLUMN_ISSUE,
  REORDER_SAME_COLUMN_ISSUE,
  TASK_MOVE_COLUMN_PLACEMENT_ISSUE,
  distinctDeleteFallbackColumn,
  distinctColumnReorderTargets,
  validColumnCreatePlacement,
  validTaskMoveColumnPlacement,
  zProjectArchive,
  zProjectBoard,
  zProjectBoardInput,
  zProjectCandidateTask,
  zProjectColumnCreateFields,
  zProjectColumnDeleteFields,
  zProjectColumnDeleteResult,
  zProjectColumnInitDefaultsInput,
  zProjectColumnInitDefaultsResult,
  zProjectColumnMutateResult,
  zProjectColumnReorderFields,
  zProjectColumnReorderResult,
  zProjectColumnUpdateInput,
  zProjectByCrmSourceInput,
  zProjectByCrmSourceResult,
  zProjectByPartyInput,
  zProjectByPartyResult,
  zProjectCreate,
  zProjectCreateFromCrmQuoteFields,
  zProjectCreateFromCrmQuoteResult,
  zProjectCreateFromTemplateFields,
  zProjectCreateFromTemplateResult,
  zProjectDetail,
  zProjectListInput,
  zProjectListResult,
  zProjectOkrRiskBriefInput,
  zProjectOkrRiskBriefResult,
  zProjectPortfolioExecutiveBriefInput,
  zProjectPortfolioExecutiveBriefResult,
  zProjectPortfolioMarginAuditInput,
  zProjectPortfolioMarginAuditResult,
  zProjectPortfolioOverviewInput,
  zProjectPortfolioOverviewResult,
  zProjectPortfolioProfitabilityInput,
  zProjectPortfolioProfitabilityResult,
  zProjectPortfolioUtilizationInput,
  zProjectPortfolioUtilizationResult,
  zProjectsOkrLinkedProjectsAsk,
  zProjectsOkrLinkedProjectsResult,
  zProjectMemberMutate,
  zProjectSetOwner,
  zProjectSetStatus,
  zProjectStatus,
  zProjectTaskCreate,
  zProjectTaskMoveColumnFields,
  zProjectTaskMoveColumnResult,
  zProjectTaskMutate,
  zProjectTaskProjectEntry,
  zProjectTaskProjectsInput,
  zProjectTaskRecurrenceClearInput,
  zProjectTaskRecurrenceClearResult,
  zProjectTaskRecurrenceGetInput,
  zProjectTaskRecurrenceSetInput,
  zProjectTaskRecurrenceView,
  zProjectTaskSetDatesInput,
  zProjectTaskSetDatesResult,
  zProjectTimeline,
  zProjectTimelineInput,
  zProjectDependencyAddInput,
  zProjectDependencyAddResult,
  zProjectDependencyListInput,
  zProjectDependencyListResult,
  zProjectDependencyRemoveInput,
  zProjectDependencyRemoveResult,
  zProjectTaskReorderFields,
  zProjectTaskReorderResult,
  zProjectCycleCompleteInput,
  zProjectCycleCompleteResult,
  zProjectCycleCreateInput,
  zProjectCycleDeleteInput,
  zProjectCycleDeleteResult,
  zProjectCycleListInput,
  zProjectCycleListResult,
  zProjectCycleMetrics,
  zProjectCycleMetricsInput,
  zProjectCycleMutateResult,
  zProjectCycleStartInput,
  zProjectCycleSummary,
  zProjectCycleSummaryInput,
  zProjectCycleUpdateInput,
  zProjectTaskSetCycleInput,
  zProjectTaskSetCycleResult,
  zProjectTaskSetEstimateInput,
  zProjectTaskSetEstimateResult,
  zProjectTaskSetPointsInput,
  zProjectTaskSetPointsResult,
  zProjectCapacityUpsertInput,
  zProjectCapacityUpsertResult,
  zProjectWorkloadExportCsvInput,
  zProjectWorkloadExportCsvResult,
  zProjectWorkloadRebalanceAssistInput,
  zProjectWorkloadRebalanceAssistResult,
  zProjectWorkloadRebalanceBatchInput,
  zProjectWorkloadRebalanceBatchResult,
  zProjectWorkloadRebalanceFields,
  zProjectWorkloadRebalanceResult,
  zProjectWorkloadSummary,
  zProjectWorkloadSummaryInput,
  validWorkloadRebalanceInput,
  PROJECT_WORKLOAD_REBALANCE_ISSUE,
  distinctReorderTargets,
  REORDER_SAME_TASK_ISSUE,
  validTemplateCreateFromSource,
  validTemplateCreateSource,
  TEMPLATE_CREATE_FROM_SOURCE_ISSUE,
  TEMPLATE_CREATE_SOURCE_ISSUE,
  zProjectKickoffConfirmInput,
  zProjectKickoffConfirmResult,
  zProjectKickoffProposeInput,
  zProjectKickoffProposeResult,
  zProjectTasksFromNoteConfirmInput,
  zProjectTasksFromNoteConfirmResult,
  zProjectTasksFromNoteInput,
  zProjectTasksFromSourceConfirmInput,
  zProjectTasksFromSourceConfirmResult,
  zProjectTasksFromSourceInput,
  zProjectTasksFromSourceResult,
  zProjectTasksFromNoteResult,
  zProjectTasksFromNoteStatus,
  zProjectTemplateArchiveInput,
  zProjectTemplateArchiveResult,
  zProjectTemplateCreateFields,
  zProjectTemplateCreateResult,
  zProjectTemplateListInput,
  zProjectTemplateListResult,
  zProjectTimeDeleteInput,
  zProjectTimeDeleteResult,
  zProjectTimeExportCsvInput,
  zProjectTimeExportCsvResult,
  zProjectTimeInvoiceHandoffInput,
  zProjectTimeInvoiceHandoffResult,
  zProjectTimeLogFields,
  zProjectTimeMarkBilledInput,
  zProjectTimeMarkBilledResult,
  zProjectTimeMutateResult,
  zProjectTimeStartInput,
  zProjectTimeStartResult,
  zProjectTimeStopInput,
  zProjectTimeStopResult,
  zProjectTimeSummaryInput,
  zProjectTimeSummaryResult,
  zProjectTimeUnmarkBilledInput,
  zProjectTimeUnmarkBilledResult,
  PROJECT_TIME_BATCH_SUBMIT_ISSUE,
  validProjectTimeBatchSubmitInput,
  zProjectTimeBatchApproveInput,
  zProjectTimeBatchApproveResult,
  zProjectTimeBatchSubmitFields,
  zProjectTimeBatchSubmitResult,
  zProjectTimeCreateFinanceInvoiceDraftInput,
  zProjectTimeCreateFinanceInvoiceDraftResult,
  zProjectTimeHandoffHrContractorPayoutInput,
  zProjectTimeHandoffHrContractorPayoutResult,
  zProjectTimeUnmarkFinanceDraftInput,
  zProjectTimeUnmarkFinanceDraftResult,
  zProjectTimeUnmarkHrPayoutInput,
  zProjectTimeUnmarkHrPayoutResult,
  zProjectTimeWeeklyGridInput,
  zProjectTimeWeeklyGridResult,
  zProjectTimeBillingAuditInput,
  zProjectTimeBillingAuditResult,
  zProjectExpenseCostAuditInput,
  zProjectExpenseCostAuditResult,
  zProjectExpenseCreateInput,
  zProjectExpenseCreatePassthroughInvoiceDraftInput,
  zProjectExpenseCreatePassthroughInvoiceDraftResult,
  zProjectExpenseDeleteInput,
  zProjectExpenseDeleteResult,
  zProjectExpenseListInput,
  zProjectExpenseListResult,
  zProjectExpenseLiveFinanceStatusInput,
  zProjectExpenseLiveFinanceStatusResult,
  zProjectExpenseMutateResult,
  zProjectExpensePassthroughHandoffInput,
  zProjectExpensePassthroughHandoffResult,
  zProjectExpenseProposeFinanceVoucherInput,
  zProjectExpenseProposeFinanceVoucherResult,
  zProjectExpenseResetRejectedProposalInput,
  zProjectExpenseResetRejectedProposalResult,
  zProjectExpenseUnmarkBilledInput,
  zProjectExpenseUnmarkBilledResult,
  zProjectExpenseUpdateFields,
  validProjectExpenseUpdateInput,
  PROJECT_EXPENSE_UPDATE_ISSUE,
  PROJECT_HANDOVER_PACK_UPDATE_ISSUE,
  validProjectHandoverPackUpdateInput,
  zProjectHandoverEmailEnrollOptionsInput,
  zProjectHandoverEmailEnrollOptionsResult,
  zProjectHandoverPackApproveInput,
  zProjectHandoverPackEsignStatusInput,
  zProjectHandoverPackEsignStatusResult,
  zProjectHandoverPackGenerateDraftInput,
  zProjectHandoverPackGetInput,
  zProjectHandoverPackLinkEsignInput,
  zProjectHandoverPackLinkEsignResult,
  zProjectHandoverPackListInput,
  zProjectHandoverPackListResult,
  zProjectHandoverPackMutateResult,
  zProjectHandoverPackPublishToPortalInput,
  zProjectHandoverPackPublishToPortalResult,
  zProjectHandoverPackSaveRetroToWikiInput,
  zProjectHandoverPackSaveRetroToWikiResult,
  zProjectHandoverPackSyncEsignInput,
  zProjectHandoverPackSyncEsignResult,
  zProjectHandoverPackVyDraftClientSummaryInput,
  zProjectHandoverPackVyDraftClientSummaryResult,
  zProjectHandoverPackVyDraftRetrospectiveInput,
  zProjectHandoverPackVyDraftRetrospectiveResult,
  zProjectHandoverPackUpdateFields,
  zProjectRetainerAdvisorInput,
  zProjectRetainerAdvisorResult,
  zProjectCashForecastUpcomingInflowsInput,
  zProjectCashForecastUpcomingInflowsResult,
  zProjectRetainerMonthEndConsoleInput,
  zProjectRetainerMonthEndConsoleResult,
  zProjectRetainerBatchMonthEndRolloverInput,
  zProjectRetainerBatchMonthEndRolloverResult,
  zProjectRetainerBatchSpawnNextMonthTasksInput,
  zProjectRetainerBatchSpawnNextMonthTasksResult,
  zProjectRetainerBatchRequestBillingProposalsInput,
  zProjectRetainerBatchRequestBillingProposalsResult,
  zProjectRetainerMonthEndBriefInput,
  zProjectRetainerMonthEndBriefResult,
  zTeamworkMobileDailyBriefInput,
  zTeamworkMobileDailyBriefResult,
  zProjectRetainerRolloverCycleInput,
  zProjectRetainerRolloverCycleResult,
  zProjectRetainerRolloverInput,
  zProjectRetainerRolloverResult,
  zProjectRetainerStatusInput,
  zProjectRetainerStatusResult,
  zProjectRetainerUpdateConfigInput,
  zProjectBudgetHealthBriefInput,
  zProjectBudgetHealthBriefResult,
  zProjectCrmKickoffPlanInput,
  zProjectCrmKickoffPlanResult,
  zProjectTimeUpdateFields,
  validTimeLogRange,
  validTimeUpdateRange,
  PROJECT_TIME_LOG_RANGE_ISSUE,
  PROJECT_TIME_UPDATE_RANGE_ISSUE,
  PROJECT_LABEL_UPDATE_ISSUE,
  PROJECT_MILESTONE_UPDATE_ISSUE,
  PROJECT_TASK_SET_METADATA_ISSUE,
  validLabelUpdateInput,
  validMilestoneUpdateInput,
  validTaskSetMetadataInput,
  zProjectLabelCreateInput,
  zProjectLabelDeleteInput,
  zProjectLabelDeleteResult,
  zProjectLabelMutateResult,
  zProjectLabelUpdateFields,
  zProjectLabelsListInput,
  zProjectLabelsListResult,
  zProjectMilestoneCreateInput,
  zProjectMilestoneDeleteInput,
  zProjectMilestoneDeleteResult,
  zProjectMilestoneLinkAcceptanceEnvelopeInput,
  zProjectMilestoneLiveBillingStatusInput,
  zProjectMilestoneLiveBillingStatusResult,
  zProjectMilestoneMutateResult,
  zProjectMilestoneRequestBillingProposalInput,
  zProjectMilestoneRequestBillingProposalResult,
  zProjectMilestoneUpdateBillingInput,
  zProjectMilestoneUpdateFields,
  zProjectMilestonesListInput,
  zProjectMilestonesListResult,
  zProjectTaskSetMetadataFields,
  zProjectTaskSetMetadataResult,
  validIssueTemplateUpdateInput,
  PROJECT_ISSUE_TEMPLATE_UPDATE_ISSUE,
  PROJECT_TASK_BULK_UPDATE_ISSUE,
  PROJECT_TASK_BULK_UPDATE_UNIQUE_CUSTOM_FIELDS_ISSUE,
  PROJECT_TASK_BULK_UPDATE_UNIQUE_IDS_ISSUE,
  uniqueBulkCustomFieldIds,
  uniqueBulkTaskIds,
  validProjectTaskBulkUpdateInput,
  zProjectIssueTemplatesListInput,
  zProjectSavedViewDeleteInput,
  zProjectSavedViewDeleteResult,
  zProjectSavedViewListInput,
  zProjectSavedViewListResult,
  zProjectSavedViewRenameInput,
  zProjectSavedViewRenameResult,
  zProjectSavedViewSaveNewInput,
  zProjectSavedViewSaveResult,
  zProjectSavedViewSaveUpdateInput,
  zProjectSavedViewSetSharedInput,
  zProjectSavedViewSetSharedResult,
  zProjectGoalCheckinInput,
  zProjectGoalCheckinsInput,
  zProjectGoalCheckinsResult,
  zProjectGoalCreateInput,
  zProjectGoalDeleteInput,
  zProjectGoalDeleteResult,
  zProjectGoalDraftCheckinInput,
  zProjectGoalDraftCheckinOutput,
  zProjectGoalLinkFields,
  validProjectGoalLinkTarget,
  PROJECT_GOAL_LINK_TARGET_ISSUE,
  zProjectGoalLinkResult,
  zProjectGoalListInput,
  zProjectGoalListResult,
  zProjectGoalMutateResult,
  zProjectGoalUnlinkByIdInput,
  zProjectGoalUnlinkByTupleFields,
  zProjectGoalUnlinkResult,
  zProjectGoalUpdateFields,
  validProjectGoalUpdateInput,
  PROJECT_GOAL_UPDATE_ISSUE,
  zProjectGoalsToggleInput,
  zProjectSettingsGetInput,
  zProjectSettingsResult,
  zProjectTaskGoalAlignmentInput,
  zProjectTaskGoalAlignmentResult,
  zProjectTaskBulkUpdateFields,
  zProjectTaskBulkUpdateResult,
  zProjectBulkTriageSuggestFields,
  zProjectBulkTriageSuggestResult,
  zProjectIssueTemplatesListResult,
  zProjectIssueTemplateCreateInput,
  zProjectIssueTemplateUpdateFields,
  zProjectIssueTemplateMutateResult,
  zProjectIssueTemplateDeleteInput,
  zProjectIssueTemplateDeleteResult,
  validProjectIssueTriageSuggestInput,
  PROJECT_ISSUE_TRIAGE_SUGGEST_SOURCE_ISSUE,
  zProjectIssueTriageSuggestFields,
  zProjectIssueTriageSuggestResult,
  zProjectDeliveryAnalyticsInput,
  zProjectDeliveryAnalytics,
  zProjectDeliveryInsightsInput,
  zProjectDeliveryInsightsResult,
  zProjectTaskListSubIssuesInput,
  zProjectTaskListSubIssuesResult,
  zProjectTaskCreateSubIssueInput,
  zProjectTaskCreateSubIssueResult,
  zProjectTaskSetParentInput,
  zProjectTaskSetParentResult,
  zProjectTaskAttachmentListInput,
  zProjectTaskAttachmentListResult,
  zProjectTaskAttachmentDeleteInput,
  zProjectTaskAttachmentDeleteResult,
  zProjectAttachmentSetPortalCuratedInput,
  zProjectAttachmentSetPortalCuratedResult,
  zProjectUpdate,
  zProjectWeeklyStatus,
  zProjectWeeklyStatusInput,
  zProjectWeeklyStatusSendMailInput,
  zProjectWeeklyStatusSendMailResult,
  zProjectWeeklyStatusShareNoteInput,
  zProjectCashGapBriefInput,
  zProjectCashGapBriefResult,
} from './projects.ts';
import {
  PROJECT_CUSTOM_FIELD_OPTIONS_ISSUE,
  PROJECT_CUSTOM_FIELD_REORDER_DUPLICATE_ISSUE,
  PROJECT_CUSTOM_FIELD_UPDATE_ISSUE,
  uniqueCustomFieldReorderIds,
  validCustomFieldCreateOptions,
  validCustomFieldUpdateInput,
  zProjectCustomFieldArchiveInput,
  zProjectCustomFieldArchiveResult,
  zProjectCustomFieldCreateFields,
  zProjectCustomFieldMutateResult,
  zProjectCustomFieldReorderFields,
  zProjectCustomFieldReorderResult,
  zProjectCustomFieldsListInput,
  zProjectCustomFieldsListResult,
  zProjectCustomFieldsSuggestFillInput,
  zProjectCustomFieldsSuggestFillResult,
  zProjectCustomFieldsSuggestSchemaInput,
  zProjectCustomFieldsSuggestSchemaResult,
  zProjectCustomFieldUpdateFields,
  zProjectTaskSetCustomFieldInput,
  zProjectTaskSetCustomFieldResult,
} from './projects-custom-fields.ts';
import {
  PROJECT_META_FIELD_REORDER_DUPLICATE_ISSUE,
  PROJECT_META_FIELD_UPDATE_ISSUE,
  uniqueMetaFieldReorderIds,
  validMetaFieldUpdateInput,
  validateMetaFieldCreateShape,
  zProjectMetaFieldArchiveInput,
  zProjectMetaFieldArchiveResult,
  zProjectMetaFieldCreateFields,
  zProjectMetaFieldMutateResult,
  zProjectMetaFieldReorderFields,
  zProjectMetaFieldReorderResult,
  zProjectMetaFieldSetValueInput,
  zProjectMetaFieldSetValueResult,
  zProjectMetaFieldUpdateFields,
  zProjectMetaFieldsListInput,
  zProjectMetaFieldsListResult,
  zProjectMetaFieldsSuggestSchemaInput,
  zProjectMetaFieldsSuggestSchemaResult,
} from './projects-meta-fields.ts';
import {
  zProjectAutomationDraftRuleInput,
  zProjectAutomationDraftRuleResult,
  zProjectAutomationProposal,
  zProjectAutomationProposalApproveInput,
  zProjectAutomationProposalApproveResult,
  zProjectAutomationProposalCreateInput,
  zProjectAutomationProposalDecideInput,
  zProjectAutomationProposalHydrateVyInput,
  zProjectAutomationProposalHydrateVyOutput,
  zProjectAutomationProposalsListInput,
  zProjectAutomationProposalsListResult,
  zProjectAutomationProposalUpdateDraftInput,
  zProjectAutomationRecommendationsInput,
  zProjectAutomationRecommendationsResult,
  zProjectAutomationRule,
  zProjectAutomationRuleCreateInput,
  zProjectAutomationRuleDeleteInput,
  zProjectAutomationRulesListInput,
  zProjectAutomationRulesListResult,
  zProjectAutomationRuleUpdateInput,
  zProjectAutomationRunRetryInput,
  zProjectAutomationRunRetryResult,
  zProjectAutomationRunsListInput,
  zProjectAutomationRunsListResult,
  zProjectAutomationSimulateInput,
  zProjectAutomationSimulateResult,
  zProjectAutomationSlaSummaryInput,
  zProjectAutomationSlaSummaryResult,
  zProjectAutomationVySuggestInput,
  zProjectAutomationVySuggestResult,
} from './projects-automations.ts';
import {
  zProjectCalendarFeedGetInput,
  zProjectCalendarFeedRevokeInput,
  zProjectCalendarFeedRevokeResult,
  zProjectCalendarFeedRotateInput,
  zProjectCalendarFeedRotateResult,
  zProjectCalendarFeedUpsertInput,
  zProjectCalendarFeedUpsertResult,
  zProjectCalendarFeedView,
} from './projects-calendar-feed.ts';
import {
  SOP_PLAYBOOK_CREATE_STEPS_OR_NOTE_ISSUE,
  SOP_PLAYBOOK_UPDATE_EMPTY_ISSUE,
  validSopPlaybookCreateInput,
  validSopPlaybookUpdateInput,
  zSopPlaybookArchiveInput,
  zSopPlaybookBottlenecksInput,
  zSopPlaybookBottlenecksResult,
  zSopPlaybookCreateFields,
  zSopPlaybookListInput,
  zSopPlaybookListResult,
  zSopPlaybookMutateResult,
  zSopPlaybookPreviewFromNoteInput,
  zSopPlaybookPreviewFromNoteResult,
  zSopPlaybookRunNowInput,
  zSopPlaybookRunNowResult,
  zSopPlaybookRunsInput,
  zSopPlaybookRunsResult,
  zSopPlaybookUpdateFields,
  zSopPlaybookVyAdviseInput,
  zSopPlaybookVyAdviseResult,
} from './projects-sop-playbooks.ts';
import {
  zProjectScheduleAssistInput,
  zProjectScheduleAssistResult,
} from './projects-schedule.ts';
import {
  zProjectIntakeFormCreateInput,
  zProjectIntakeFormCreateResult,
  zProjectIntakeFormListInput,
  zProjectIntakeFormListResult,
  zProjectIntakeFormMutateResult,
  zProjectIntakeFormRevokeInput,
  zProjectIntakeFormUpdateResult,
  zProjectIntakeFormUpdateRpcInput,
  zProjectPortalCsatListInput,
  zProjectPortalCsatListResult,
  zProjectPortalCsatResolveInput,
  zProjectPortalCsatResolveResult,
  zProjectPortalDocRequestCreateInput,
  zProjectPortalDocRequestDeleteInput,
  zProjectPortalDocRequestDeleteResult,
  zProjectPortalDocRequestListInput,
  zProjectPortalDocRequestListResult,
  zProjectPortalDocRequestMutateResult,
  zProjectPortalDocRequestReminderDraftInput,
  zProjectPortalDocRequestReminderDraftResult,
  zProjectPortalDocRequestReviewInput,
  zProjectPortalFeedbackConvertToTaskInput,
  zProjectPortalFeedbackConvertToTaskResult,
  zProjectPortalFeedbackDigestInput,
  zProjectPortalFeedbackDigestResult,
  zProjectPortalFeedbackDraftReplyInput,
  zProjectPortalFeedbackDraftReplyResult,
  zProjectPortalFeedbackListInput,
  zProjectPortalFeedbackListResult,
  zProjectPortalFeedbackReopenInput,
  zProjectPortalFeedbackReplyInput,
  zProjectPortalFeedbackReplyResult,
  zProjectPortalFeedbackResolutionResult,
  zProjectPortalFeedbackResolveInput,
  zProjectPortalFeedbackShareToCommsInput,
  zProjectPortalFeedbackShareToCommsResult,
  zProjectPortalLinkCreateInput,
  zProjectPortalLinkCreateResult,
  zProjectPortalLinkListInput,
  zProjectPortalPaymentBankOptionsInput,
  zProjectPortalPaymentBankOptionsResult,
  zProjectPortalLinkListResult,
  zProjectPortalLinkMutateResult,
  zProjectPortalLinkRevokeInput,
  zProjectPortalLinkRotateInput,
  zProjectPortalLinkUpdateInput,
  zProjectPortalTaskAddInput,
  zProjectPortalTaskMutateResult,
  zProjectPortalTaskRemoveInput,
  zProjectPortalTaskRemoveResult,
  zProjectPortalTaskReorderInput,
  zProjectPortalTaskReorderResult,
  zProjectPortalTaskUpdateInput,
  zProjectPortalUpdateDeleteInput,
  zProjectPortalUpdateDeleteResult,
  zProjectPortalUpdateDraftWithVyInput,
  zProjectPortalUpdateDraftWithVyResult,
  zProjectPortalUpdateMutateResult,
  zProjectPortalUpdatePublishInput,
  zProjectPortalUpdateSaveDraftInput,
} from './projects-portal.ts';
import {
  zProjectClientDeliveryBriefInput,
  zProjectClientDeliveryBriefResult,
} from './projects-client-delivery-brief.ts';
import {
  PROJECT_IMPORT_TARGET_ISSUE,
  validProjectImportTarget,
  zProjectImportFields,
  zProjectImportResult,
  zProjectImportSeatsInput,
  zProjectImportSeatsResult,
} from './projects-import.ts';
import {
  zRoadmapAdminItem,
  zRoadmapAnnouncement,
  zRoadmapAnnouncementCreateInput,
  zRoadmapAnnouncementDeleteInput,
  zRoadmapAnnouncementPublishInput,
  zRoadmapAnnouncementSendNotificationsInput,
  zRoadmapAnnouncementSendNotificationsResult,
  zRoadmapAnnouncementUpdateInput,
  zRoadmapBoardCreateInput,
  zRoadmapBoardDetailInput,
  zRoadmapBoardDetailResult,
  zRoadmapBoardListResult,
  zRoadmapBoardSummary,
  zRoadmapBoardUpdateInput,
  zRoadmapChangelogDraftInput,
  zRoadmapChangelogDraftResult,
  zRoadmapDedupeInput,
  zRoadmapDedupeResult,
  zRoadmapItemConvertToTaskInput,
  zRoadmapItemCreateInput,
  zRoadmapItemMergeInput,
  zRoadmapItemModerateInput,
  zRoadmapItemSyncStageInput,
  zRoadmapSignalCreateInput,
  zRoadmapSignalCreateResult,
  zRoadmapSignalDeleteInput,
  zRoadmapSignalDeleteResult,
  zRoadmapSignalListInput,
  zRoadmapSignalListResult,
  zRoadmapSignalMatchInput,
  zRoadmapSignalMatchResult,
  zRoadmapSignalRollupInput,
  zRoadmapSignalRollupResult,
} from './projects-roadmap.ts';
import {
  PROJECT_TRIAGE_SOURCE_MESSAGE_ISSUE,
  PROJECT_TRIAGE_SOURCE_PAIR_ISSUE,
  validProjectTriageSourceMessage,
  validProjectTriageSourcePair,
  zProjectIntakeReplyDraftInput,
  zProjectIntakeReplyDraftResult,
  zProjectTriageAcceptInput,
  zProjectTriageAcceptResult,
  zProjectTriageAssistInput,
  zProjectTriageAssistResult,
  zProjectTriageByConversationInput,
  zProjectTriageByConversationResult,
  zProjectTriageCreateFields,
  zProjectTriageDeclineInput,
  zProjectTriageDraftResolutionReplyInput,
  zProjectTriageDraftResolutionReplyResult,
  zProjectTriageExtractFromThreadInput,
  zProjectTriageExtractFromThreadResult,
  zProjectTriageIntakeAssistInput,
  zProjectTriageIntakeAssistResult,
  zProjectTriageListInput,
  zProjectTriageListResult,
  zProjectTriageMarkClientNotifiedInput,
  zProjectTriageMarkClientNotifiedResult,
  zProjectTriageMergeInput,
  zProjectTriageMutateResult,
  zProjectTriageReopenInput,
  zProjectTriageSnoozeInput,
} from './projects-triage.ts';
import {
  zGithubAppOAuthStartRpcInput,
  zGithubAppOAuthStartRpcResult,
  zGithubBindingGetInput,
  zGithubBindingGetResult,
  zGithubBindingSaveInput,
  zGithubBindingSaveResult,
  zGithubConnectAppRpcInput,
  zGithubConnectAppRpcResult,
  zBitbucketConnectRpcInput,
  zGithubConnectPatRpcInput,
  zGithubConnectPatRpcResult,
  zGitlabConnectRpcInput,
  zGithubListAvailableReposRpcInput,
  zGithubListAvailableReposRpcResult,
  zGithubProjectBindingView,
  zGithubRepoBindInput,
  zGithubRepoUnbindInput,
  zGithubRotatePatHookRpcInput,
  zGithubRotatePatHookRpcResult,
  zGithubSyncLogQueryInput,
  zGithubSyncLogQueryResult,
  zGithubPrSummaryRpcInput,
  zGithubPrSummaryRpcResult,
  zGithubIssueMatchRpcInput,
  zGithubIssueMatchRpcResult,
  zGithubCreateIssueRpcInput,
  zGithubCreateIssueResult,
  zGithubTaskLinkAddRpcInput,
  zGithubTaskLinkAddRpcResult,
  zGithubTaskLinkRemoveInput,
  zGithubTaskLinksQueryInput,
  zGithubTaskLinksQueryResult,
  zGitAccountAppOAuthStartRpcInput,
  zGitAccountConnectAppRpcInput,
  zGitAccountConnectAppRpcResult,
  zGitAccountConnectRpcInput,
  zGitAccountConnectRpcResult,
  zGitAccountReposRpcInput,
  zGitAccountRotateHookRpcInput,
  zGitAccountRotateHookRpcResult,
  zGitAccountsListInput,
  zGitAccountsListResult,
} from './projects-github.ts';
import {
  ADS_AUTOPILOT_POLICY_STATUSES,
  zAdsAutopilotActionView,
  zAdsAutopilotActionsInput,
  zAdsAutopilotPolicyPauseInput,
  zAdsAutopilotPolicyRevokeInput,
  zAdsAutopilotStateView,
} from './ads-autopilot.ts';
import {
  ADS_OPTIMIZATION_ROAS_RANGE_ISSUE,
  validAdsOptimizationGuardrails,
  zAdsOptimizationEvaluateInput,
  zAdsOptimizationEvaluationView,
  zAdsOptimizationGuardrailsOverrides,
  zAdsOptimizationStateView,
  zAdsOptimizationSubmitProposalInput,
  zAdsOptimizationSubmitProposalResult,
} from './ads-optimization.ts';
import {
  ADS_SANDBOX_CURRENCIES,
  zAdAccountLiveView,
  zAdAccountView,
  zAdsFlag,
  zAdsAccountConfigure,
  zAdsAccountDeleteHistory,
  zAdsCapLowerCall,
  zAdsCommitted,
  zAdsCommittedInput,
  zAdsChangeRequest,
  zAdsFlagSettingCall,
  zAdsFlagSettings,
  zAdsProposalView,
  zAdInvoicePostingSource,
  zAdInvoiceView,
  zAdsInvoicePostingSourceInput,
  zAdsInvoicesListInput,
  zAdsSummary,
  zAdsSummaryInput,
  zAdsManagedSpendInput,
  zAdsManagedSpendSummary,
  zAdsSyncRunView,
  zAdsWeeklyNote,
  zAdsWriteState,
} from './ads.ts';
import {
  zAdsBoostDraftCall,
  zAdsBoostDrafted,
  zAdsBoostOptions,
  zAdsBoostStatesInput,
  zAdsBoostStateView,
} from './ads-boost.ts';
import {
  zAdsBudgetLowerCall,
  zAdsManageCancelCall,
  zAdsManageChanged,
  zAdsManageStateView,
  zAdsManageSuggestion,
  zAdsObjectCall,
  zAdsScheduleShortenCall,
} from './ads-manage.ts';
import {
  zAdsCampaignBundleSaveCall,
  zAdsCampaignBundleSaved,
  zAdsCampaignDraftDiscardCall,
  zAdsCampaignDraftSaveCall,
  zAdsCampaignDraftView,
  zAdsCampaignRequestAsked,
  zAdsCampaignRequestCall,
  zAdsCampaignRequestView,
  zAdsFlightView,
  zAdsAutopilotDraftInput,
  zAdsAutopilotDraftResult,
  zAdsFlightsInput,
  zAdsLaunchCancelCall,
  zAdsLaunchLiveView,
  zAdsLaunchRetryCall,
  zAdsLaunchStopCall,
} from './ads-campaign.ts';
import { zAdsStyleProfile, zAdsStyleProfileSetCall } from './ads-style-profile.ts';
import {
  zEmailAudience,
  zEmailAudienceCreateCall,
  zEmailAudienceDetail,
  zEmailAudienceGetInput,
  zEmailAudienceList,
  zEmailAudienceListInput,
  zEmailAudienceMembersAddResult,
  zEmailApiUsageOverviewInput,
  zEmailApiUsageOverviewResult,
  zEmailAudienceMembersMutateCall,
  zEmailAudienceMembersRemoveResult,
  zEmailAudiencePreviewCountInput,
  zEmailAudiencePreviewCountResult,
  zEmailAudienceUpdateCall,
  zEmailSegmentAiDraftCall,
  zEmailSegmentAiDraftResult,
  zEmailCampaign,
  zEmailCampaignAnalytics,
  zEmailCampaignAiDraftCall,
  zEmailCampaignAiDraftResult,
  zEmailCampaignAiRewriteCall,
  zEmailCampaignAiRewriteResult,
  zEmailCampaignAiSummaryCall,
  zEmailCampaignAiSummaryResult,
  zEmailCampaignCloneCall,
  zEmailCampaignCreateCall,
  zEmailCampaignDecideCall,
  zEmailCampaignDetail,
  zEmailCampaignGetInput,
  zEmailCampaignLinkBreakdown,
  zEmailCampaignList,
  zEmailCampaignListInput,
  zEmailCampaignPickWinnerCall,
  zEmailCampaignRefCall,
  zEmailCampaignScheduleCall,
  zEmailCampaignSendTimeSuggestInput,
  zEmailCampaignSendTimeSuggestion,
  zEmailCampaignTestSendCall,
  zEmailCampaignTestSendResult,
  zEmailCampaignUpdateCall,
  zEmailConsentHistory,
  zEmailConsentHistoryQuery,
  zEmailContact,
  zEmailContactCreateCall,
  zEmailContactList,
  zEmailContactListQuery,
  zEmailFrom,
  zEmailFromInput,
  zEmailGuardResumeCall,
  zEmailImportCommitCall,
  zEmailImportCommitResult,
  zEmailImportPreviewCall,
  zEmailImportPreviewResult,
  zEmailLintInput,
  zEmailLintResult,
  zEmailMarketingSetting,
  zEmailMarketingSettingUpdateCall,
  zEmailMarketingStatus,
  zEmailMessageListInput,
  zEmailMessageListResult,
  zEmailSenderDomain,
  zEmailSenderDomainAddCall,
  zEmailSenderDomainList,
  zEmailSenderDomainRefCall,
  zEmailSignupForm,
  zEmailSignupFormAiSuggestCall,
  zEmailSignupFormAiSuggestResult,
  zEmailSignupFormCreateCall,
  zEmailSignupFormList,
  zEmailSignupFormUpdateCall,
  zEmailStarterTemplateList,
  zEmailStarterTemplateListInput,
  zEmailSubscriptionChangeCall,
  zEmailSubscriptionSummary,
  zEmailSuppressionAddCall,
  zEmailSuppressionAddResult,
  zEmailSuppressionListInput,
  zEmailSuppressionListResult,
  zEmailSuppressionRemoveCall,
  zEmailSuppressionRemoveResult,
  zEmailTemplateCreateCall,
  zEmailTemplateDetail,
  zEmailTemplateGetInput,
  zEmailTemplateList,
  zEmailTemplatePublishResult,
  zEmailTemplateRefCall,
  zEmailTemplateSummary,
  zEmailTemplateUpdateCall,
  zEmailTopic,
  zEmailTopicCreateCall,
  zEmailTopicList,
  zEmailContactInviteCall,
  zEmailContactInviteResult,
  zEmailContactOptOutCall,
  zEmailContactOptOutResult,
  zEmailSequenceAiDraftCall,
  zEmailSequenceAiDraftResult,
  zEmailSequenceFunnel,
  zEmailSequenceFunnelAiSummaryCall,
  zEmailSequenceFunnelAiSummaryResult,
  zEmailSequenceFunnelInput,
  zEmailSequenceCreateCall,
  zEmailSequenceDecideCall,
  zEmailSequenceDetail,
  zEmailSequenceEnrollCall,
  zEmailSequenceEnrollResult,
  zEmailSequenceEnrollmentView,
  zEmailSequenceGetInput,
  zEmailSequenceList,
  zEmailSequenceListInput,
  zEmailSequenceRefCall,
  zEmailSequenceStopEnrollmentCall,
  zEmailSequenceUpdateCall,
  zEmailTopicUpdateCall,
  zEmailUnsubscribeTokenRevokeCall,
  zEmailUnsubscribeTokenRevokeResult,
  zEmailWebhookCreateInput,
  zEmailWebhookDeleteInput,
  zEmailWebhookDeleteResult,
  zEmailWebhookDeliveriesInput,
  zEmailWebhookDeliveriesResult,
  zEmailApiPlaygroundPreviewInput,
  zEmailApiGuardResumeCall,
  zEmailApiGuardResumeResult,
  zEmailDeliverabilityHealth,
  zEmailProviderAccountView,
  zEmailProviderConfigureCall,
  zEmailProviderDisconnectCall,
  zEmailProviderDisconnectResult,
  zEmailProviderGetResult,
  zEmailProviderTestCall,
  zEmailProviderTestResult,
  zEmailApiPlaygroundPreviewResult,
  zEmailApiPlaygroundTestSendCall,
  zEmailApiPlaygroundTestSendResult,
  zEmailWebhookListInput,
  zEmailWebhookListResult,
  zEmailWebhookPingInput,
  zEmailWebhookPingResult,
  zEmailWebhookRecord,
  zEmailWebhookReplayInput,
  zEmailWebhookReplayResult,
  zEmailWebhookRotateSecretInput,
  zEmailWebhookUpdateInput,
  zEmailWebhookWithSecretResult,
} from './email.ts';
import {
  zEmailJourneyAiDraftCopyCall,
  zEmailJourneyAiDraftCopyResult,
  zEmailJourneyAiRecommendCall,
  zEmailJourneyAiRecommendResult,
  zEmailJourneyCreateCall,
  zEmailJourneyDecideCall,
  zEmailJourneyDetail,
  zEmailJourneyDryRunInput,
  zEmailJourneyDryRunResult,
  zEmailJourneyEnrollCall,
  zEmailJourneyEnrollResult,
  zEmailJourneyEnrollmentView,
  zEmailJourneyGetInput,
  zEmailJourneyList,
  zEmailJourneyListInput,
  zEmailJourneyRefCall,
  zEmailJourneyStopEnrollmentCall,
  zEmailJourneyTemplatesInput,
  zEmailJourneyTemplatesResult,
  zEmailJourneyUpdateCall,
} from './email-journeys.ts';

  // Email (#540, email plan section 3.4): the sender domains an org sends from. Owners and admins read, add, recheck and remove them; every member
  // reads the From a mail of a stream may carry.
export const emailContract = {
  domains: oc.output(zEmailSenderDomainList),
  addDomain: oc.input(zEmailSenderDomainAddCall).output(zEmailSenderDomain),
  checkDomain: oc.input(zEmailSenderDomainRefCall).output(z.strictObject({ queued: z.literal(true) })),
  removeDomain: oc.input(zEmailSenderDomainRefCall).output(z.strictObject({ removed: z.literal(true) })),
  setDefaultDomain: oc.input(zEmailSenderDomainRefCall).output(zEmailSenderDomain),
  deliverabilityHealth: oc.output(zEmailDeliverabilityHealth),
  providerGet: oc.output(zEmailProviderGetResult),
  providerConfigure: oc.input(zEmailProviderConfigureCall).output(zEmailProviderAccountView),
  providerTest: oc.input(zEmailProviderTestCall).output(zEmailProviderTestResult),
  providerDisconnect: oc.input(zEmailProviderDisconnectCall).output(zEmailProviderDisconnectResult),
  resumeApiGuard: oc.input(zEmailApiGuardResumeCall).output(zEmailApiGuardResumeResult),
  from: oc.input(zEmailFromInput).output(zEmailFrom),
  topics: oc.output(zEmailTopicList),
  createTopic: oc.input(zEmailTopicCreateCall).output(zEmailTopic),
  updateTopic: oc.input(zEmailTopicUpdateCall).output(zEmailTopic),
  contacts: oc.input(zEmailContactListQuery).output(zEmailContactList),
  createContact: oc.input(zEmailContactCreateCall).output(zEmailContact),
  consentHistory: oc.input(zEmailConsentHistoryQuery).output(zEmailConsentHistory),
  changeSubscription: oc.input(zEmailSubscriptionChangeCall).output(zEmailSubscriptionSummary),
  contactOptOut: oc.input(zEmailContactOptOutCall).output(zEmailContactOptOutResult),
  contactInvite: oc.input(zEmailContactInviteCall).output(zEmailContactInviteResult),
  signupForms: oc.output(zEmailSignupFormList),
  createSignupForm: oc.input(zEmailSignupFormCreateCall).output(zEmailSignupForm),
  updateSignupForm: oc.input(zEmailSignupFormUpdateCall).output(zEmailSignupForm),
  suggestSignupFormCopyWithAi: oc.input(zEmailSignupFormAiSuggestCall).output(zEmailSignupFormAiSuggestResult),
  previewImport: oc.input(zEmailImportPreviewCall).output(zEmailImportPreviewResult),
  commitImport: oc.input(zEmailImportCommitCall).output(zEmailImportCommitResult),
  templates: oc.output(zEmailTemplateList),
  templateStarters: oc.input(zEmailStarterTemplateListInput).output(zEmailStarterTemplateList),
  template: oc.input(zEmailTemplateGetInput).output(zEmailTemplateDetail),
  createTemplate: oc.input(zEmailTemplateCreateCall).output(zEmailTemplateSummary),
  updateTemplate: oc.input(zEmailTemplateUpdateCall).output(zEmailTemplateSummary),
  publishTemplate: oc.input(zEmailTemplateRefCall).output(zEmailTemplatePublishResult),
  archiveTemplate: oc.input(zEmailTemplateRefCall).output(zEmailTemplateSummary),
  deleteTemplate: oc.input(zEmailTemplateRefCall).output(z.strictObject({ deleted: z.literal(true) })),
  messages: oc.input(zEmailMessageListInput).output(zEmailMessageListResult),
  apiUsageOverview: oc.input(zEmailApiUsageOverviewInput).output(zEmailApiUsageOverviewResult),
  apiPlaygroundPreview: oc.input(zEmailApiPlaygroundPreviewInput).output(zEmailApiPlaygroundPreviewResult),
  apiPlaygroundTestSend: oc.input(zEmailApiPlaygroundTestSendCall).output(zEmailApiPlaygroundTestSendResult),
  revokeUnsubscribeToken: oc.input(zEmailUnsubscribeTokenRevokeCall).output(zEmailUnsubscribeTokenRevokeResult),
  audiences: oc.input(zEmailAudienceListInput).output(zEmailAudienceList),
  audience: oc.input(zEmailAudienceGetInput).output(zEmailAudienceDetail),
  previewAudienceCount: oc.input(zEmailAudiencePreviewCountInput).output(zEmailAudiencePreviewCountResult),
  draftSegmentFilterWithAi: oc.input(zEmailSegmentAiDraftCall).output(zEmailSegmentAiDraftResult),
  createAudience: oc.input(zEmailAudienceCreateCall).output(zEmailAudience),
  updateAudience: oc.input(zEmailAudienceUpdateCall).output(zEmailAudience),
  addAudienceMembers: oc.input(zEmailAudienceMembersMutateCall).output(zEmailAudienceMembersAddResult),
  removeAudienceMembers: oc.input(zEmailAudienceMembersMutateCall).output(zEmailAudienceMembersRemoveResult),
  campaigns: oc.input(zEmailCampaignListInput).output(zEmailCampaignList),
  campaign: oc.input(zEmailCampaignGetInput).output(zEmailCampaignDetail),
  campaignAnalytics: oc.input(zEmailCampaignGetInput).output(zEmailCampaignAnalytics),
  campaignLinkAnalytics: oc.input(zEmailCampaignGetInput).output(zEmailCampaignLinkBreakdown),
  suppressions: oc.input(zEmailSuppressionListInput).output(zEmailSuppressionListResult),
  addSuppression: oc.input(zEmailSuppressionAddCall).output(zEmailSuppressionAddResult),
  removeSuppression: oc.input(zEmailSuppressionRemoveCall).output(zEmailSuppressionRemoveResult),
  createCampaign: oc.input(zEmailCampaignCreateCall).output(zEmailCampaign),
  updateCampaign: oc.input(zEmailCampaignUpdateCall).output(zEmailCampaign),
  cloneCampaign: oc.input(zEmailCampaignCloneCall).output(zEmailCampaign),
  submitCampaign: oc.input(zEmailCampaignRefCall).output(zEmailCampaign),
  decideCampaign: oc.input(zEmailCampaignDecideCall).output(zEmailCampaignDetail),
  scheduleCampaign: oc.input(zEmailCampaignScheduleCall).output(zEmailCampaign),
  suggestCampaignSendTime: oc.input(zEmailCampaignSendTimeSuggestInput).output(zEmailCampaignSendTimeSuggestion),
  pickCampaignWinner: oc.input(zEmailCampaignPickWinnerCall).output(zEmailCampaignDetail),
  pauseCampaign: oc.input(zEmailCampaignRefCall).output(zEmailCampaign),
  resumeCampaign: oc.input(zEmailCampaignRefCall).output(zEmailCampaign),
  cancelCampaign: oc.input(zEmailCampaignRefCall).output(zEmailCampaign),
  testSendCampaign: oc.input(zEmailCampaignTestSendCall).output(zEmailCampaignTestSendResult),
  marketingStatus: oc.output(zEmailMarketingStatus),
  updateMarketingSetting: oc.input(zEmailMarketingSettingUpdateCall).output(zEmailMarketingSetting),
  resumeMarketingGuard: oc.input(zEmailGuardResumeCall).output(zEmailMarketingStatus),
  lint: oc.input(zEmailLintInput).output(zEmailLintResult),
  draftCampaignWithAi: oc.input(zEmailCampaignAiDraftCall).output(zEmailCampaignAiDraftResult),
  rewriteCampaignWithAi: oc.input(zEmailCampaignAiRewriteCall).output(zEmailCampaignAiRewriteResult),
  summarizeCampaignWithAi: oc.input(zEmailCampaignAiSummaryCall).output(zEmailCampaignAiSummaryResult),
  sequences: oc.input(zEmailSequenceListInput).output(zEmailSequenceList),
  sequence: oc.input(zEmailSequenceGetInput).output(zEmailSequenceDetail),
  createSequence: oc.input(zEmailSequenceCreateCall).output(zEmailSequenceDetail),
  updateSequence: oc.input(zEmailSequenceUpdateCall).output(zEmailSequenceDetail),
  submitSequence: oc.input(zEmailSequenceRefCall).output(zEmailSequenceDetail),
  decideSequence: oc.input(zEmailSequenceDecideCall).output(zEmailSequenceDetail),
  pauseSequence: oc.input(zEmailSequenceRefCall).output(zEmailSequenceDetail),
  resumeSequence: oc.input(zEmailSequenceRefCall).output(zEmailSequenceDetail),
  enrollSequence: oc.input(zEmailSequenceEnrollCall).output(zEmailSequenceEnrollResult),
  stopSequenceEnrollment: oc.input(zEmailSequenceStopEnrollmentCall).output(zEmailSequenceEnrollmentView),
  draftSequenceWithAi: oc.input(zEmailSequenceAiDraftCall).output(zEmailSequenceAiDraftResult),
  sequenceFunnel: oc.input(zEmailSequenceFunnelInput).output(zEmailSequenceFunnel),
  summarizeSequenceFunnelWithAi: oc.input(zEmailSequenceFunnelAiSummaryCall).output(zEmailSequenceFunnelAiSummaryResult),
  journeys: oc.input(zEmailJourneyListInput).output(zEmailJourneyList),
  journey: oc.input(zEmailJourneyGetInput).output(zEmailJourneyDetail),
  journeyTemplates: oc.input(zEmailJourneyTemplatesInput).output(zEmailJourneyTemplatesResult),
  createJourney: oc.input(zEmailJourneyCreateCall).output(zEmailJourneyDetail),
  updateJourney: oc.input(zEmailJourneyUpdateCall).output(zEmailJourneyDetail),
  submitJourney: oc.input(zEmailJourneyRefCall).output(zEmailJourneyDetail),
  decideJourney: oc.input(zEmailJourneyDecideCall).output(zEmailJourneyDetail),
  pauseJourney: oc.input(zEmailJourneyRefCall).output(zEmailJourneyDetail),
  resumeJourney: oc.input(zEmailJourneyRefCall).output(zEmailJourneyDetail),
  archiveJourney: oc.input(zEmailJourneyRefCall).output(zEmailJourneyDetail),
  enrollJourney: oc.input(zEmailJourneyEnrollCall).output(zEmailJourneyEnrollResult),
  stopJourneyEnrollment: oc.input(zEmailJourneyStopEnrollmentCall).output(zEmailJourneyEnrollmentView),
  dryRunJourney: oc.input(zEmailJourneyDryRunInput).output(zEmailJourneyDryRunResult),
  recommendJourneysWithAi: oc.input(zEmailJourneyAiRecommendCall).output(zEmailJourneyAiRecommendResult),
  draftJourneyStepCopyWithAi: oc.input(zEmailJourneyAiDraftCopyCall).output(zEmailJourneyAiDraftCopyResult),
  webhooks: {
    list: oc.input(zEmailWebhookListInput).output(zEmailWebhookListResult),
    deliveries: oc.input(zEmailWebhookDeliveriesInput).output(zEmailWebhookDeliveriesResult),
    create: oc.input(zEmailWebhookCreateInput).output(zEmailWebhookWithSecretResult),
    update: oc.input(zEmailWebhookUpdateInput).output(zEmailWebhookRecord),
    rotateSecret: oc.input(zEmailWebhookRotateSecretInput).output(zEmailWebhookWithSecretResult),
    delete: oc.input(zEmailWebhookDeleteInput).output(zEmailWebhookDeleteResult),
    ping: oc.input(zEmailWebhookPingInput).output(zEmailWebhookPingResult),
    replay: oc.input(zEmailWebhookReplayInput).output(zEmailWebhookReplayResult),
  },
};

  // Ads (ADR-0040, #2217): the org's ad accounts and the daily spend and results their platforms report, read only. Every
  // member lists the accounts of the entities they read; owners and admins connect and configure. The sandbox ad platform
  // is the offline one (ADS_SANDBOX); the real platforms connect through the channel layer's OAuth later (A2).
export const adsContract = {
  accounts: oc.output(z.array(zAdAccountView)),
  liveAccounts: oc.output(z.array(zAdAccountLiveView)),
  liveLaunches: oc.output(z.array(zAdsLaunchLiveView)),
  connectSandbox: oc
    .input(z.object({ displayName: z.string().trim().min(1).max(200), currency: z.enum(ADS_SANDBOX_CURRENCIES).optional(), legalEntityId: zId.optional(), idempotencyKey: zId }))
    .output(z.object({ connectionId: zId, adAccountId: zId })),
  // The offline write connection of a sandbox account (the owner, while the org's switch is on): its own sealed token, with the scope
  // that can change campaigns, attached to the account the read connection linked (W0b).
  connectSandboxWrite: oc.input(z.object({ adAccountId: zId, idempotencyKey: zId })).output(z.object({ connectionId: zId, adAccountId: zId })),
  // Closes the read connection of an account and its write connection, dropping both sealed tokens (owners and admins).
  disconnectAccount: oc.input(z.object({ adAccountId: zId, idempotencyKey: zId })).output(z.object({ adAccountId: zId, closed: z.number() })),
  configure: oc.input(zAdsAccountConfigure.extend({ idempotencyKey: zId })).output(z.object({ adAccountId: zId })),
  // Asks for a refresh of one account, at most one a minute.
  requestSync: oc.input(z.object({ adAccountId: zId, idempotencyKey: zId })).output(z.object({ adAccountId: zId })),
  // Deletes an account's stored figures and sync log (owners and admins): a connected account reads its 13 months again, one
  // whose connection is closed also loses its row (#2219).
  deleteHistory: oc.input(zAdsAccountDeleteHistory.extend({ idempotencyKey: zId })).output(z.object({ adAccountId: zId, days: z.number(), runs: z.number(), removed: z.boolean() })),
  // Running ads (ADR-0043, #2294): the switches, the spend caps, the stops and the requests. Owners and admins read the state
  // and stop everything with pauseAll; the owner switches writing off, an account's flag off and lowers a cap. What opens the
  // way to spend (the org switch, an account's flag, a cap set or raised, launches opened again) is asked for with
  // requestChange: a proposal approved in the Inbox (P10, P11), never a direct change. Nothing here calls a platform yet.
  writeState: oc.output(zAdsWriteState),
  // The committed spend of one account's month next to the caps and the room left (#3297): owners and admins, read only.
  committed: oc.input(zAdsCommittedInput).output(zAdsCommitted),
  // The deterministic spend-pace and cost-per-result flags (#2378): owners and admins, read only.
  flags: oc.output(z.array(zAdsFlag)),
  // The deterministic 7-day side-by-side comparison note across connected platforms (#2220): every member who reads Ads, read only.
  weeklyNote: oc.output(z.array(zAdsWeeklyNote)),
  // The thresholds of those flags: owners and admins read them and set them (nothing spends or changes by it).
  flagSettings: oc.output(zAdsFlagSettings),
  setFlagSettings: oc.input(zAdsFlagSettingCall).output(zAdsFlagSettings),
  // Lightweight PDPL-safe org ad-draft preference memory for Uy (#2474): drafters read; owners and admins adjust or reset.
  styleProfile: oc.output(zAdsStyleProfile),
  setStyleProfile: oc.input(zAdsStyleProfileSetCall).output(zAdsStyleProfile),
  requestChange: oc.input(zAdsChangeRequest).output(z.object({ proposalId: zId })),
  // Campaign drafts (W1, #2295): one campaign with its ad set and ad, built and checked here; nothing leaves Ludy. Owners, admins and members
  // draft (a member limited to some legal entities sees those entities' accounts only); submitting a draft for approval is requestChange
  // with change campaign_launch, owners and admins.
  campaignDrafts: oc.input(z.strictObject({ adAccountId: zId.optional() })).output(z.array(zAdsCampaignDraftView)),
  campaignDraft: oc.input(z.strictObject({ draftId: zId })).output(zAdsCampaignDraftView),
  // The ad flights (drafts, requests waiting for approval, launches going or running) that overlap a range of days, for the Social calendar (W5, #6491). Read only; members read it as they read the drafts.
  flights: oc.input(zAdsFlightsInput).output(z.array(zAdsFlightView)),
  saveCampaignDraft: oc.input(zAdsCampaignDraftSaveCall).output(zAdsCampaignDraftView),
  saveCampaignBundle: oc.input(zAdsCampaignBundleSaveCall).output(zAdsCampaignBundleSaved),
  discardCampaignDraft: oc.input(zAdsCampaignDraftDiscardCall).output(z.object({ draftId: zId })),
  // Boost a published Social post (W3, #3834): the options (is it possible, with which accounts), the newest boost of each of some posts, and drafting one from a
  // post. Drafting makes the same draft W1 builds; asking for approval is requestChange (campaign_launch), the same approval and launch as any plan.
  boostOptions: oc.output(zAdsBoostOptions),
  boostStates: oc.input(zAdsBoostStatesInput).output(z.array(zAdsBoostStateView)),
  draftBoost: oc.input(zAdsBoostDraftCall).output(zAdsBoostDrafted),
  // Cancels a launch that has not started (W2-2): an approved plan's commitment against the caps is released. Owners and admins.
  cancelLaunch: oc.input(zAdsLaunchCancelCall).output(z.object({ launchId: zId, released: z.string() })),
  // Stops a launch that has started (W2-4a): owners and admins. It keeps the launch's commitment against the caps to at least today in the account's time zone (a person's
  // stop never releases spend that ran or is in flight), and the objects it made at the platform are paused from the queue after the commit.
  stopLaunch: oc.input(zAdsLaunchStopCall).output(z.object({ launchId: zId, state: z.literal('stopped'), commitUntil: z.string().nullable() })),
  // Runs a launch that needs attention again (W2-4b): owners and admins. The request is stamped and the launch job takes it, with the next attempt: it first looks at what the
  // earlier attempts left unsettled at the platform, then creates what is missing, then switches the objects on if the approved launch is still in force.
  retryLaunch: oc.input(zAdsLaunchRetryCall).output(z.object({ launchId: zId, requested: z.boolean() })),
  // Managing a running ad (W4, #3835): owners and admins. A pause, an archive, a lower budget and a shorter schedule only reduce spend, so they are their own commands; each is
  // queued and the platform is called afterwards, from the queue (never in this request). A resume, a raise and an extension are proposals (requestChange). Members read the state.
  pauseObject: oc.input(zAdsObjectCall).output(zAdsManageChanged),
  archiveObject: oc.input(zAdsObjectCall).output(zAdsManageChanged),
  lowerBudget: oc.input(zAdsBudgetLowerCall).output(zAdsManageChanged),
  shortenSchedule: oc.input(zAdsScheduleShortenCall).output(zAdsManageChanged),
  cancelChange: oc.input(zAdsManageCancelCall).output(z.object({ changeId: zId, cancelled: z.literal(true) })),
  manageState: oc.input(z.strictObject({ launchId: zId })).output(zAdsManageStateView),
  // What the AI coworker suggests for a campaign that spends with poor results: a pause or a lower budget for a person to apply, never a raise (owners and admins).
  manageSuggestions: oc.input(z.strictObject({ adAccountId: zId.optional() })).output(z.array(zAdsManageSuggestion)),
  // Asking the AI coworker for a draft (W1b, #2295): a request the worker answers with a draft or a visible reason why there is none; the model call
  // is rationed by the member's draft budget (RATE_LIMITED over it) and the org's AI budget (the job records AI_BUDGET), and the core works with AI off.
  campaignRequests: oc.input(z.strictObject({ adAccountId: zId.optional() })).output(z.array(zAdsCampaignRequestView)),
  requestCampaignDraft: oc.input(zAdsCampaignRequestCall).output(zAdsCampaignRequestAsked),
  // Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363): interactive brief-to-campaign draft and 3-5 multi-variant copy engine with deterministic AI-off fallback.
  // Read-only preview: never writes DB or spends money; user saves via saveCampaignDraft and submits for 1-tap human approval via requestChange.
  generateAutopilotDraft: oc.input(zAdsAutopilotDraftInput).output(zAdsAutopilotDraftResult),
  // AI Creative Asset Studio (Wave K2, #13207): org-scoped creative assets, async AI/template requests, and media library.
  creativeAssets: oc.input(z.strictObject({ includeArchived: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional() })).output(z.array(zAdsCreativeAssetView)),
  creativeRequests: oc.input(z.strictObject({ limit: z.number().int().min(1).max(50).optional() })).output(z.array(zAdsCreativeRequestView)),
  creativeMediaLibrary: oc.input(z.strictObject({ limit: z.number().int().min(1).max(100).optional() })).output(z.array(zAdsCreativeMediaItem)),
  requestCreative: oc.input(zAdsCreativeGenerateRequestCall).output(zAdsCreativeGenerateAsked),
  saveCreativeAsset: oc.input(zAdsCreativeSaveCall).output(zAdsCreativeAssetView),
  archiveCreativeAsset: oc.input(zAdsCreativeArchiveCall).output(z.strictObject({ assetId: zId, status: z.literal('archived') })),
  // What an Inbox item of an ads kind changes (owners and admins), for the approval card.
  proposal: oc.input(z.object({ id: zId })).output(zAdsProposalView),
  lowerCap: oc.input(zAdsCapLowerCall).output(z.object({ capId: zId, previous: z.string() })),
  writeDisable: oc.input(z.object({ idempotencyKey: zId })).output(z.object({ writeEnabled: z.literal(false), accountsDisabled: z.number(), connectionsClosed: z.number(), readConnectionsClosed: z.number() })),
  disableAccountWrite: oc.input(z.object({ adAccountId: zId, idempotencyKey: zId })).output(z.object({ adAccountId: zId, writeEnabled: z.literal(false), connectionsClosed: z.number() })),
  pauseAll: oc.input(z.object({ idempotencyKey: zId })).output(z.object({ launchesBlocked: z.literal(true), paused: z.number() })),
  summary: oc.input(zAdsSummaryInput).output(zAdsSummary),
  managedSpend: oc.input(zAdsManagedSpendInput).output(zAdsManagedSpendSummary),
  syncRuns: oc.input(z.object({ adAccountId: zId })).output(z.array(zAdsSyncRunView)),
  invoices: oc.input(zAdsInvoicesListInput).output(z.array(zAdInvoiceView)),
  // What Accounting reads to propose one stored platform invoice's expense voucher (owners, admins and members; #9129).
  invoicePostingSource: oc.input(zAdsInvoicePostingSourceInput).output(zAdInvoicePostingSource),
  // Wave J1 (#13108): Outbound Ad Conversions API Feedback Loop (Meta CAPI, Google Offline, TikTok Events).
  conversionsDestinations: oc.output(z.array(zAdsConversionDestinationView)),
  conversionsSaveDestination: oc
    .input(zAdsConversionDestinationSaveRpcInput)
    .output(zAdsConversionDestinationView),
  conversionsDeleteDestination: oc
    .input(zAdsConversionDestinationDeleteInput.extend({ idempotencyKey: zId }))
    .output(z.object({ destinationId: zId, deleted: z.literal(true) })),
  conversionsApplyDestinationAction: oc
    .input(zAdsConversionDestinationApplyActionInput.extend({ idempotencyKey: zId }))
    .output(zAdsConversionDestinationView),
  conversionsSendTest: oc
    .input(zAdsConversionSendTestInput.extend({ idempotencyKey: zId }))
    .output(z.object({ eventLogId: zId, eventId: z.string(), status: z.string() })),
  conversionsRetryEvent: oc
    .input(zAdsConversionRetryInput.extend({ idempotencyKey: zId }))
    .output(z.object({ eventLogId: zId, status: z.string() })),
  conversionsEvents: oc
    .input(zAdsConversionEventLogListInput)
    .output(z.array(zAdsConversionEventLogView)),
  conversionsHealth: oc
    .input(zAdsConversionHealthInput)
    .output(zAdsConversionHealthSummary),
  conversionsAdvisor: oc
    .input(zAdsConversionAdvisorInput)
    .output(zAdsConversionAdvisorResult),
  conversionsPartyConsentGet: oc
    .input(z.strictObject({ partyId: zId }))
    .output(zAdsConversionConsentView),
  conversionsPartyConsentSet: oc
    .input(zAdsConversionConsentSetInput.extend({ idempotencyKey: zId }))
    .output(zAdsConversionConsentView),
  // Wave K4 (#13209): Autonomous Ad Budget Optimization and Stop-Loss Guardrails Engine (Uy Autopilot).
  autopilotState: oc.input(z.strictObject({ adAccountId: zId.optional() }).optional()).output(zAdsAutopilotStateView),
  autopilotActions: oc.input(zAdsAutopilotActionsInput).output(z.array(zAdsAutopilotActionView)),
  autopilotPausePolicy: oc
    .input(zAdsAutopilotPolicyPauseInput.extend({ idempotencyKey: zId }))
    .output(z.object({ policyId: zId, status: z.enum(ADS_AUTOPILOT_POLICY_STATUSES) })),
  autopilotRevokePolicy: oc
    .input(zAdsAutopilotPolicyRevokeInput.extend({ idempotencyKey: zId }))
    .output(z.object({ policyId: zId, status: z.literal('revoked') })),
  // Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363): CPA/ROAS optimization loop, creative fatigue detection,
  // and 1-tap human-in-the-loop VND proposals (Owner Decision A2).
  optimizationState: oc.input(z.strictObject({ adAccountId: zId })).output(zAdsOptimizationStateView),
  optimizationGuardrailsSet: oc
    .input(
      zAdsOptimizationGuardrailsOverrides
        .extend({ adAccountId: zId, idempotencyKey: zId })
        .refine(validAdsOptimizationGuardrails, ADS_OPTIMIZATION_ROAS_RANGE_ISSUE),
    )
    .output(zAdsOptimizationStateView),
  optimizationEvaluate: oc.input(zAdsOptimizationEvaluateInput).output(zAdsOptimizationEvaluationView),
  optimizationSubmitProposal: oc
    .input(zAdsOptimizationSubmitProposalInput)
    .output(zAdsOptimizationSubmitProposalResult),
};

  // Projects and a task board on kernel tasks (#2591, ADR-0048). Off-switchable via LUDY_MODULES.
export const projectsContract = {
  list: oc.input(zProjectListInput).output(zProjectListResult),
  portfolioOverview: oc.input(zProjectPortfolioOverviewInput).output(zProjectPortfolioOverviewResult),
  portfolioProfitability: oc.input(zProjectPortfolioProfitabilityInput).output(zProjectPortfolioProfitabilityResult),
  portfolioUtilization: oc.input(zProjectPortfolioUtilizationInput).output(zProjectPortfolioUtilizationResult),
  portfolioMarginAudit: oc.input(zProjectPortfolioMarginAuditInput).output(zProjectPortfolioMarginAuditResult),
  portfolioExecutiveBrief: oc.input(zProjectPortfolioExecutiveBriefInput).output(zProjectPortfolioExecutiveBriefResult),
  okrRiskBrief: oc.input(zProjectOkrRiskBriefInput).output(zProjectOkrRiskBriefResult),
  cashGapBrief: oc.input(zProjectCashGapBriefInput).output(zProjectCashGapBriefResult),
  get: oc.input(z.strictObject({ id: zId })).output(zProjectDetail),
  board: oc.input(zProjectBoardInput).output(zProjectBoard),
  scheduleAssist: oc.input(zProjectScheduleAssistInput).output(zProjectScheduleAssistResult),
  weeklyStatus: oc.input(zProjectWeeklyStatusInput).output(zProjectWeeklyStatus),
  weeklyStatusShareNote: oc.input(zProjectWeeklyStatusShareNoteInput.extend({ idempotencyKey: zId })).output(zNoteWritten),
  weeklyStatusSendMail: oc.input(zProjectWeeklyStatusSendMailInput.extend({ idempotencyKey: zId })).output(zProjectWeeklyStatusSendMailResult),
  unassignedTasks: oc.input(z.strictObject({})).output(z.array(zProjectCandidateTask)),
  taskProjects: oc.input(zProjectTaskProjectsInput).output(z.array(zProjectTaskProjectEntry)),
  create: oc.input(zProjectCreate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId })),
  update: oc.input(zProjectUpdate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId })),
  setStatus: oc.input(zProjectSetStatus.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, status: zProjectStatus })),
  archive: oc.input(zProjectArchive.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, status: z.literal('archived') })),
  setOwner: oc.input(zProjectSetOwner.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, ownerUserId: zId })),
  addMember: oc.input(zProjectMemberMutate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, userId: zId, added: z.boolean() })),
  removeMember: oc.input(zProjectMemberMutate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, userId: zId, removed: z.boolean() })),
  addTask: oc.input(zProjectTaskMutate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, taskId: zId, added: z.boolean() })),
  removeTask: oc.input(zProjectTaskMutate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, taskId: zId, removed: z.boolean() })),
  reorderTask: oc
    .input(zProjectTaskReorderFields.extend({ idempotencyKey: zId }).refine(distinctReorderTargets, REORDER_SAME_TASK_ISSUE))
    .output(zProjectTaskReorderResult),
  createTask: oc.input(zProjectTaskCreate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, taskId: zId })),
  tasksFromNoteStatus: oc.input(z.strictObject({})).output(zProjectTasksFromNoteStatus),
  proposeTasksFromNote: oc.input(zProjectTasksFromNoteInput).output(zProjectTasksFromNoteResult),
  confirmTasksFromNote: oc
    .input(zProjectTasksFromNoteConfirmInput.extend({ idempotencyKey: zId }))
    .output(zProjectTasksFromNoteConfirmResult),
  tasksFromSourceStatus: oc.input(z.strictObject({})).output(zProjectTasksFromNoteStatus),
  proposeTasksFromSource: oc.input(zProjectTasksFromSourceInput).output(zProjectTasksFromSourceResult),
  confirmTasksFromSource: oc
    .input(zProjectTasksFromSourceConfirmInput.extend({ idempotencyKey: zId }))
    .output(zProjectTasksFromSourceConfirmResult),
  kickoffFromNoteStatus: oc.input(z.strictObject({})).output(zProjectTasksFromNoteStatus),
  proposeKickoffFromNote: oc.input(zProjectKickoffProposeInput).output(zProjectKickoffProposeResult),
  confirmKickoffFromNote: oc
    .input(zProjectKickoffConfirmInput.extend({ idempotencyKey: z.string().min(1).max(128) }))
    .output(zProjectKickoffConfirmResult),
  listTemplates: oc.input(zProjectTemplateListInput).output(zProjectTemplateListResult),
  createTemplate: oc
    .input(zProjectTemplateCreateFields.extend({ idempotencyKey: zId }).refine(validTemplateCreateSource, TEMPLATE_CREATE_SOURCE_ISSUE))
    .output(zProjectTemplateCreateResult),
  archiveTemplate: oc
    .input(zProjectTemplateArchiveInput.extend({ idempotencyKey: zId }))
    .output(zProjectTemplateArchiveResult),
  createFromTemplate: oc
    .input(
      zProjectCreateFromTemplateFields
        .extend({ idempotencyKey: zId })
        .refine(validTemplateCreateFromSource, TEMPLATE_CREATE_FROM_SOURCE_ISSUE),
    )
    .output(zProjectCreateFromTemplateResult),
  importSeats: oc.input(zProjectImportSeatsInput).output(zProjectImportSeatsResult),
  importProject: oc
    .input(
      zProjectImportFields
        .extend({ idempotencyKey: zId })
        .refine(validProjectImportTarget, PROJECT_IMPORT_TARGET_ISSUE),
    )
    .output(zProjectImportResult),
  byCrmSource: oc.input(zProjectByCrmSourceInput).output(zProjectByCrmSourceResult),
  byParty: oc.input(zProjectByPartyInput).output(zProjectByPartyResult),
  clientDeliveryBrief: oc
    .input(zProjectClientDeliveryBriefInput)
    .output(zProjectClientDeliveryBriefResult),
  createFromCrmQuote: oc
    .input(
      zProjectCreateFromCrmQuoteFields
        .omit({ portalTokenHash: true })
        .extend({ idempotencyKey: zId })
        .superRefine((v, ctx) => {
          if (v.templateId !== undefined && v.builtinKey !== undefined) {
            ctx.addIssue({
              code: 'custom',
              message: 'Provide at most one of templateId or builtinKey',
              path: ['templateId'],
            });
          }
          if (v.startOn !== undefined && v.targetOn !== undefined && v.startOn > v.targetOn) {
            ctx.addIssue({
              code: 'custom',
              message: 'startOn must be on or before targetOn',
              path: ['targetOn'],
            });
          }
        }),
    )
    .output(
      zProjectCreateFromCrmQuoteResult.extend({
        portalToken: z.string().nullable().optional(),
        portalPath: z.string().nullable().optional(),
      }),
    ),
  getTaskRecurrence: oc.input(zProjectTaskRecurrenceGetInput).output(zProjectTaskRecurrenceView.nullable()),
  setTaskRecurrence: oc
    .input(zProjectTaskRecurrenceSetInput.extend({ idempotencyKey: zId }))
    .output(zProjectTaskRecurrenceView),
  clearTaskRecurrence: oc
    .input(zProjectTaskRecurrenceClearInput.extend({ idempotencyKey: zId }))
    .output(zProjectTaskRecurrenceClearResult),
  listDependencies: oc.input(zProjectDependencyListInput).output(zProjectDependencyListResult),
  addDependency: oc
    .input(zProjectDependencyAddInput.extend({ idempotencyKey: zId }))
    .output(zProjectDependencyAddResult),
  removeDependency: oc
    .input(zProjectDependencyRemoveInput.extend({ idempotencyKey: zId }))
    .output(zProjectDependencyRemoveResult),
  initDefaultColumns: oc
    .input(zProjectColumnInitDefaultsInput.extend({ idempotencyKey: zId }))
    .output(zProjectColumnInitDefaultsResult),
  createColumn: oc
    .input(zProjectColumnCreateFields.extend({ idempotencyKey: zId }).refine(validColumnCreatePlacement, COLUMN_CREATE_PLACEMENT_ISSUE))
    .output(zProjectColumnMutateResult),
  updateColumn: oc
    .input(zProjectColumnUpdateInput.extend({ idempotencyKey: zId }))
    .output(zProjectColumnMutateResult),
  reorderColumn: oc
    .input(zProjectColumnReorderFields.extend({ idempotencyKey: zId }).refine(distinctColumnReorderTargets, REORDER_SAME_COLUMN_ISSUE))
    .output(zProjectColumnReorderResult),
  deleteColumn: oc
    .input(zProjectColumnDeleteFields.extend({ idempotencyKey: zId }).refine(distinctDeleteFallbackColumn, DELETE_SAME_FALLBACK_COLUMN_ISSUE))
    .output(zProjectColumnDeleteResult),
  moveTaskColumn: oc
    .input(zProjectTaskMoveColumnFields.extend({ idempotencyKey: zId }).refine(validTaskMoveColumnPlacement, TASK_MOVE_COLUMN_PLACEMENT_ISSUE))
    .output(zProjectTaskMoveColumnResult),
  timeline: oc.input(zProjectTimelineInput).output(zProjectTimeline),
  setTaskDates: oc
    .input(zProjectTaskSetDatesInput.extend({ idempotencyKey: zId }))
    .output(zProjectTaskSetDatesResult),
  listCycles: oc.input(zProjectCycleListInput).output(zProjectCycleListResult),
  cycleMetrics: oc.input(zProjectCycleMetricsInput).output(zProjectCycleMetrics),
  cycleSummary: oc.input(zProjectCycleSummaryInput).output(zProjectCycleSummary),
  createCycle: oc.input(zProjectCycleCreateInput.extend({ idempotencyKey: zId })).output(zProjectCycleMutateResult),
  updateCycle: oc.input(zProjectCycleUpdateInput.extend({ idempotencyKey: zId })).output(zProjectCycleMutateResult),
  deleteCycle: oc.input(zProjectCycleDeleteInput.extend({ idempotencyKey: zId })).output(zProjectCycleDeleteResult),
  startCycle: oc.input(zProjectCycleStartInput.extend({ idempotencyKey: zId })).output(zProjectCycleMutateResult),
  completeCycle: oc.input(zProjectCycleCompleteInput.extend({ idempotencyKey: zId })).output(zProjectCycleCompleteResult),
  setTaskCycle: oc.input(zProjectTaskSetCycleInput.extend({ idempotencyKey: zId })).output(zProjectTaskSetCycleResult),
  setTaskPoints: oc.input(zProjectTaskSetPointsInput.extend({ idempotencyKey: zId })).output(zProjectTaskSetPointsResult),
  setTaskEstimate: oc.input(zProjectTaskSetEstimateInput.extend({ idempotencyKey: zId })).output(zProjectTaskSetEstimateResult),
  workloadSummary: oc.input(zProjectWorkloadSummaryInput).output(zProjectWorkloadSummary),
  upsertCapacity: oc.input(zProjectCapacityUpsertInput.extend({ idempotencyKey: zId })).output(zProjectCapacityUpsertResult),
  rebalanceTask: oc
    .input(zProjectWorkloadRebalanceFields.extend({ idempotencyKey: zId }).refine(validWorkloadRebalanceInput, PROJECT_WORKLOAD_REBALANCE_ISSUE))
    .output(zProjectWorkloadRebalanceResult),
  rebalanceBatch: oc
    .input(zProjectWorkloadRebalanceBatchInput.extend({ idempotencyKey: zId }))
    .output(zProjectWorkloadRebalanceBatchResult),
  workloadRebalanceAssist: oc.input(zProjectWorkloadRebalanceAssistInput).output(zProjectWorkloadRebalanceAssistResult),
  exportWorkloadCsv: oc.input(zProjectWorkloadExportCsvInput).output(zProjectWorkloadExportCsvResult),
  task: {
    setMetadata: oc
      .input(
        zProjectTaskSetMetadataFields
          .extend({ idempotencyKey: zId })
          .refine(validTaskSetMetadataInput, PROJECT_TASK_SET_METADATA_ISSUE),
      )
      .output(zProjectTaskSetMetadataResult),
    bulkUpdate: oc
      .input(
        zProjectTaskBulkUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(uniqueBulkTaskIds, PROJECT_TASK_BULK_UPDATE_UNIQUE_IDS_ISSUE)
          .refine(uniqueBulkCustomFieldIds, PROJECT_TASK_BULK_UPDATE_UNIQUE_CUSTOM_FIELDS_ISSUE)
          .refine(validProjectTaskBulkUpdateInput, PROJECT_TASK_BULK_UPDATE_ISSUE),
      )
      .output(zProjectTaskBulkUpdateResult),
    vyBulkTriageSuggest: oc
      .input(zProjectBulkTriageSuggestFields.refine(uniqueBulkTaskIds, PROJECT_TASK_BULK_UPDATE_UNIQUE_IDS_ISSUE))
      .output(zProjectBulkTriageSuggestResult),
    setCustomField: oc
      .input(zProjectTaskSetCustomFieldInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskSetCustomFieldResult),
    listSubIssues: oc.input(zProjectTaskListSubIssuesInput).output(zProjectTaskListSubIssuesResult),
    createSubIssue: oc
      .input(zProjectTaskCreateSubIssueInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskCreateSubIssueResult),
    setParent: oc
      .input(zProjectTaskSetParentInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskSetParentResult),
    goalAlignment: oc.input(zProjectTaskGoalAlignmentInput).output(zProjectTaskGoalAlignmentResult),
    attachmentsList: oc.input(zProjectTaskAttachmentListInput).output(zProjectTaskAttachmentListResult),
    attachmentsDelete: oc
      .input(zProjectTaskAttachmentDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskAttachmentDeleteResult),
    attachmentsSetPortalCurated: oc
      .input(zProjectAttachmentSetPortalCuratedInput.extend({ idempotencyKey: zId }))
      .output(zProjectAttachmentSetPortalCuratedResult),
  },
  issue: {
    triageSuggest: oc
      .input(zProjectIssueTriageSuggestFields.refine(validProjectIssueTriageSuggestInput, PROJECT_ISSUE_TRIAGE_SUGGEST_SOURCE_ISSUE))
      .output(zProjectIssueTriageSuggestResult),
  },
  issueTemplates: {
    list: oc.input(zProjectIssueTemplatesListInput).output(zProjectIssueTemplatesListResult),
    create: oc.input(zProjectIssueTemplateCreateInput.extend({ idempotencyKey: zId })).output(zProjectIssueTemplateMutateResult),
    update: oc
      .input(
        zProjectIssueTemplateUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validIssueTemplateUpdateInput, PROJECT_ISSUE_TEMPLATE_UPDATE_ISSUE),
      )
      .output(zProjectIssueTemplateMutateResult),
    delete: oc.input(zProjectIssueTemplateDeleteInput.extend({ idempotencyKey: zId })).output(zProjectIssueTemplateDeleteResult),
  },
  labels: {
    list: oc.input(zProjectLabelsListInput).output(zProjectLabelsListResult),
    create: oc.input(zProjectLabelCreateInput.extend({ idempotencyKey: zId })).output(zProjectLabelMutateResult),
    update: oc
      .input(
        zProjectLabelUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validLabelUpdateInput, PROJECT_LABEL_UPDATE_ISSUE),
      )
      .output(zProjectLabelMutateResult),
    delete: oc.input(zProjectLabelDeleteInput.extend({ idempotencyKey: zId })).output(zProjectLabelDeleteResult),
  },
  comms: {
    channels: {
      list: oc.input(zProjectCommsChannelListInput).output(zProjectCommsChannelListResult),
      create: oc.input(zProjectCommsChannelCreateInput.extend({ idempotencyKey: zId })).output(zProjectCommsChannelMutateResult),
      update: oc.input(zProjectCommsChannelUpdateInput.extend({ idempotencyKey: zId })).output(zProjectCommsChannelMutateResult),
    },
    threads: {
      list: oc.input(zProjectCommsThreadListInput).output(zProjectCommsThreadListResult),
      get: oc.input(zProjectCommsThreadGetInput).output(zProjectCommsThreadGetResult),
      create: oc.input(zProjectCommsThreadCreateInput.extend({ idempotencyKey: zId })).output(zProjectCommsThreadCreateResult),
      update: oc.input(zProjectCommsThreadUpdateInput.extend({ idempotencyKey: zId })).output(zProjectCommsThreadMutateResult),
      markRead: oc.input(zProjectCommsThreadMarkReadInput.extend({ idempotencyKey: zId })).output(zProjectCommsThreadMarkReadResult),
      digest: oc.input(zProjectCommsThreadDigestInput).output(zProjectCommsThreadDigestResult),
      decisionNoteDraft: oc.input(zProjectCommsDecisionNoteDraftInput).output(zProjectCommsDecisionNoteDraftResult),
    },
    messages: {
      create: oc.input(zProjectCommsMessageCreateInput.extend({ idempotencyKey: zId })).output(zProjectCommsMessageCreateResult),
      update: oc.input(zProjectCommsMessageUpdateInput.extend({ idempotencyKey: zId })).output(zProjectCommsMessageMutateResult),
      react: oc.input(zProjectCommsMessageReactInput.extend({ idempotencyKey: zId })).output(zProjectCommsMessageMutateResult),
      convertToTask: oc.input(zProjectCommsMessageConvertToTaskInput.extend({ idempotencyKey: zId })).output(zProjectCommsMessageConvertToTaskResult),
      originForTask: oc.input(zProjectCommsMessageOriginForTaskInput).output(zProjectCommsMessageOriginForTaskResult),
    },
    inbox: {
      list: oc.input(zProjectCommsInboxListInput).output(zProjectCommsInboxListResult),
    },
    search: oc.input(zProjectCommsSearchInput).output(zProjectCommsSearchResult),
    scheduled: {
      list: oc.input(zProjectCommsScheduledListInput).output(zProjectCommsScheduledListResult),
      update: oc
        .input(zProjectCommsScheduledUpdateInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsScheduledUpdateResult),
      cancel: oc
        .input(zProjectCommsScheduledCancelInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsScheduledCancelResult),
    },
    bookmarks: {
      list: oc.input(zProjectCommsBookmarksListInput).output(zProjectCommsBookmarksListResult),
      add: oc
        .input(zProjectCommsBookmarkAddInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsBookmarkMutateResult),
      remove: oc
        .input(zProjectCommsBookmarkRemoveInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsBookmarkMutateResult),
    },
    attachments: {
      list: oc.input(zProjectCommsAttachmentListInput).output(zProjectCommsAttachmentListResult),
      delete: oc
        .input(zProjectCommsAttachmentDeleteInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsAttachmentDeleteResult),
    },
    polls: {
      create: oc
        .input(zProjectCommsPollCreateInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsPollCreateResult),
      vote: oc
        .input(zProjectCommsPollVoteInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsPollMutateResult),
      close: oc
        .input(zProjectCommsPollCloseInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsPollMutateResult),
    },
    checkins: {
      create: oc
        .input(zProjectCommsCheckinCreateInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsCheckinCreateResult),
      list: oc.input(zProjectCommsCheckinListInput).output(zProjectCommsCheckinListResult),
      blockerSummary: oc
        .input(zProjectCommsCheckinBlockerSummaryInput)
        .output(zProjectCommsCheckinBlockerSummaryResult),
    },
  },
  savedView: {
    list: oc.input(zProjectSavedViewListInput).output(zProjectSavedViewListResult),
    save: oc
      .input(
        z.union([
          zProjectSavedViewSaveNewInput.extend({ idempotencyKey: zId }),
          zProjectSavedViewSaveUpdateInput.extend({ idempotencyKey: zId }),
        ]),
      )
      .output(zProjectSavedViewSaveResult),
    rename: oc.input(zProjectSavedViewRenameInput.extend({ idempotencyKey: zId })).output(zProjectSavedViewRenameResult),
    setShared: oc.input(zProjectSavedViewSetSharedInput.extend({ idempotencyKey: zId })).output(zProjectSavedViewSetSharedResult),
    delete: oc.input(zProjectSavedViewDeleteInput.extend({ idempotencyKey: zId })).output(zProjectSavedViewDeleteResult),
  },
  customFields: {
    list: oc.input(zProjectCustomFieldsListInput).output(zProjectCustomFieldsListResult),
    create: oc
      .input(
        zProjectCustomFieldCreateFields
          .extend({ idempotencyKey: zId })
          .refine(validCustomFieldCreateOptions, PROJECT_CUSTOM_FIELD_OPTIONS_ISSUE),
      )
      .output(zProjectCustomFieldMutateResult),
    update: oc
      .input(
        zProjectCustomFieldUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validCustomFieldUpdateInput, PROJECT_CUSTOM_FIELD_UPDATE_ISSUE),
      )
      .output(zProjectCustomFieldMutateResult),
    archive: oc
      .input(zProjectCustomFieldArchiveInput.extend({ idempotencyKey: zId }))
      .output(zProjectCustomFieldArchiveResult),
    reorder: oc
      .input(
        zProjectCustomFieldReorderFields
          .extend({ idempotencyKey: zId })
          .refine(uniqueCustomFieldReorderIds, PROJECT_CUSTOM_FIELD_REORDER_DUPLICATE_ISSUE),
      )
      .output(zProjectCustomFieldReorderResult),
    suggestSchema: oc
      .input(zProjectCustomFieldsSuggestSchemaInput)
      .output(zProjectCustomFieldsSuggestSchemaResult),
    suggestFill: oc
      .input(zProjectCustomFieldsSuggestFillInput)
      .output(zProjectCustomFieldsSuggestFillResult),
  },
  metaFields: {
    list: oc.input(zProjectMetaFieldsListInput).output(zProjectMetaFieldsListResult),
    create: oc
      .input(
        zProjectMetaFieldCreateFields
          .extend({ idempotencyKey: zId })
          .superRefine(validateMetaFieldCreateShape),
      )
      .output(zProjectMetaFieldMutateResult),
    update: oc
      .input(
        zProjectMetaFieldUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validMetaFieldUpdateInput, PROJECT_META_FIELD_UPDATE_ISSUE),
      )
      .output(zProjectMetaFieldMutateResult),
    archive: oc
      .input(zProjectMetaFieldArchiveInput.extend({ idempotencyKey: zId }))
      .output(zProjectMetaFieldArchiveResult),
    reorder: oc
      .input(
        zProjectMetaFieldReorderFields
          .extend({ idempotencyKey: zId })
          .refine(uniqueMetaFieldReorderIds, PROJECT_META_FIELD_REORDER_DUPLICATE_ISSUE),
      )
      .output(zProjectMetaFieldReorderResult),
    setValue: oc
      .input(zProjectMetaFieldSetValueInput.extend({ idempotencyKey: zId }))
      .output(zProjectMetaFieldSetValueResult),
    suggestSchema: oc
      .input(zProjectMetaFieldsSuggestSchemaInput)
      .output(zProjectMetaFieldsSuggestSchemaResult),
  },
  settings: {
    get: oc.input(zProjectSettingsGetInput).output(zProjectSettingsResult),
    goalsToggle: oc.input(zProjectGoalsToggleInput.extend({ idempotencyKey: zId })).output(zProjectSettingsResult),
  },
  // Wave 27 Slice 1 (#9636): caller-RLS reverse lookup of projects aligned to a Company OKR.
  okr: {
    linkedProjects: oc.input(zProjectsOkrLinkedProjectsAsk).output(zProjectsOkrLinkedProjectsResult),
  },
  goal: {
    list: oc.input(zProjectGoalListInput).output(zProjectGoalListResult),
    create: oc.input(zProjectGoalCreateInput.extend({ idempotencyKey: zId })).output(zProjectGoalMutateResult),
    update: oc
      .input(
        zProjectGoalUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectGoalUpdateInput, PROJECT_GOAL_UPDATE_ISSUE),
      )
      .output(zProjectGoalMutateResult),
    delete: oc.input(zProjectGoalDeleteInput.extend({ idempotencyKey: zId })).output(zProjectGoalDeleteResult),
    link: oc
      .input(
        zProjectGoalLinkFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectGoalLinkTarget, PROJECT_GOAL_LINK_TARGET_ISSUE),
      )
      .output(zProjectGoalLinkResult),
    unlink: oc
      .input(
        z.union([
          zProjectGoalUnlinkByIdInput.extend({ idempotencyKey: zId }),
          zProjectGoalUnlinkByTupleFields
            .extend({ idempotencyKey: zId })
            .refine(validProjectGoalLinkTarget, PROJECT_GOAL_LINK_TARGET_ISSUE),
        ]),
      )
      .output(zProjectGoalUnlinkResult),
    checkin: oc.input(zProjectGoalCheckinInput.extend({ idempotencyKey: zId })).output(zProjectGoalMutateResult),
    checkins: oc.input(zProjectGoalCheckinsInput).output(zProjectGoalCheckinsResult),
    draftCheckin: oc.input(zProjectGoalDraftCheckinInput).output(zProjectGoalDraftCheckinOutput),
  },
  milestones: {
    list: oc.input(zProjectMilestonesListInput).output(zProjectMilestonesListResult),
    create: oc
      .input(zProjectMilestoneCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectMilestoneMutateResult),
    update: oc
      .input(
        zProjectMilestoneUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validMilestoneUpdateInput, PROJECT_MILESTONE_UPDATE_ISSUE),
      )
      .output(zProjectMilestoneMutateResult),
    updateBilling: oc
      .input(zProjectMilestoneUpdateBillingInput.extend({ idempotencyKey: zId }))
      .output(zProjectMilestoneMutateResult),
    linkAcceptanceEnvelope: oc
      .input(zProjectMilestoneLinkAcceptanceEnvelopeInput.extend({ idempotencyKey: zId }))
      .output(zProjectMilestoneMutateResult),
    requestBillingProposal: oc
      .input(zProjectMilestoneRequestBillingProposalInput.extend({ idempotencyKey: zId }))
      .output(zProjectMilestoneRequestBillingProposalResult),
    liveBillingStatus: oc
      .input(zProjectMilestoneLiveBillingStatusInput)
      .output(zProjectMilestoneLiveBillingStatusResult),
    delete: oc
      .input(zProjectMilestoneDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectMilestoneDeleteResult),
  },
  roadmap: {
    boards: oc.input(z.strictObject({})).output(zRoadmapBoardListResult),
    boardDetail: oc.input(zRoadmapBoardDetailInput).output(zRoadmapBoardDetailResult),
    boardCreate: oc
      .input(zRoadmapBoardCreateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ board: zRoadmapBoardSummary })),
    boardUpdate: oc
      .input(zRoadmapBoardUpdateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ board: zRoadmapBoardSummary })),
    itemCreate: oc
      .input(zRoadmapItemCreateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ item: zRoadmapAdminItem })),
    itemModerate: oc
      .input(zRoadmapItemModerateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ item: zRoadmapAdminItem })),
    itemMerge: oc
      .input(zRoadmapItemMergeInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ sourceItem: zRoadmapAdminItem, targetItem: zRoadmapAdminItem })),
    itemConvertToTask: oc
      .input(zRoadmapItemConvertToTaskInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ item: zRoadmapAdminItem, projectId: zId, taskId: zId })),
    itemSyncStage: oc
      .input(zRoadmapItemSyncStageInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ item: zRoadmapAdminItem })),
    announcementCreate: oc
      .input(zRoadmapAnnouncementCreateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ announcement: zRoadmapAnnouncement })),
    announcementUpdate: oc
      .input(zRoadmapAnnouncementUpdateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ announcement: zRoadmapAnnouncement })),
    announcementPublish: oc
      .input(zRoadmapAnnouncementPublishInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ announcement: zRoadmapAnnouncement })),
    announcementDelete: oc
      .input(zRoadmapAnnouncementDeleteInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ deleted: z.boolean() })),
    announcementSendNotifications: oc
      .input(zRoadmapAnnouncementSendNotificationsInput.extend({ idempotencyKey: zId }))
      .output(zRoadmapAnnouncementSendNotificationsResult),
    dedupeSuggest: oc.input(zRoadmapDedupeInput).output(zRoadmapDedupeResult),
    changelogDraft: oc.input(zRoadmapChangelogDraftInput).output(zRoadmapChangelogDraftResult),
    signalList: oc.input(zRoadmapSignalListInput).output(zRoadmapSignalListResult),
    signalRollup: oc.input(zRoadmapSignalRollupInput).output(zRoadmapSignalRollupResult),
    signalCreate: oc
      .input(zRoadmapSignalCreateInput.extend({ idempotencyKey: zId }))
      .output(zRoadmapSignalCreateResult),
    signalDelete: oc
      .input(zRoadmapSignalDeleteInput.extend({ idempotencyKey: zId }))
      .output(zRoadmapSignalDeleteResult),
    signalMatchSuggest: oc.input(zRoadmapSignalMatchInput).output(zRoadmapSignalMatchResult),
  },
  startTime: oc
    .input(zProjectTimeStartInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeStartResult),
  stopTime: oc
    .input(zProjectTimeStopInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeStopResult),
  logTime: oc
    .input(zProjectTimeLogFields.extend({ idempotencyKey: zId }).refine(validTimeLogRange, PROJECT_TIME_LOG_RANGE_ISSUE))
    .output(zProjectTimeMutateResult),
  updateTimeEntry: oc
    .input(zProjectTimeUpdateFields.extend({ idempotencyKey: zId }).refine(validTimeUpdateRange, PROJECT_TIME_UPDATE_RANGE_ISSUE))
    .output(zProjectTimeMutateResult),
  deleteTimeEntry: oc
    .input(zProjectTimeDeleteInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeDeleteResult),
  timeSummary: oc.input(zProjectTimeSummaryInput).output(zProjectTimeSummaryResult),
  exportTimeCsv: oc.input(zProjectTimeExportCsvInput).output(zProjectTimeExportCsvResult),
  timeInvoiceHandoff: oc.input(zProjectTimeInvoiceHandoffInput).output(zProjectTimeInvoiceHandoffResult),
  markTimeBilled: oc
    .input(zProjectTimeMarkBilledInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeMarkBilledResult),
  unmarkTimeBilled: oc
    .input(zProjectTimeUnmarkBilledInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeUnmarkBilledResult),
  retainerRollover: oc.input(zProjectRetainerRolloverInput).output(zProjectRetainerRolloverResult),
  retainer: {
    getStatus: oc.input(zProjectRetainerStatusInput).output(zProjectRetainerStatusResult),
    updateConfig: oc
      .input(zProjectRetainerUpdateConfigInput.extend({ idempotencyKey: zId }))
      .output(zProjectRetainerStatusResult),
    rolloverCycle: oc
      .input(zProjectRetainerRolloverCycleInput.extend({ idempotencyKey: zId }))
      .output(zProjectRetainerRolloverCycleResult),
    advisor: oc.input(zProjectRetainerAdvisorInput).output(zProjectRetainerAdvisorResult),
    monthEndConsole: oc
      .input(zProjectRetainerMonthEndConsoleInput)
      .output(zProjectRetainerMonthEndConsoleResult),
    batchMonthEndRollover: oc
      .input(zProjectRetainerBatchMonthEndRolloverInput.extend({ idempotencyKey: zId }))
      .output(zProjectRetainerBatchMonthEndRolloverResult),
    batchSpawnNextMonthTasks: oc
      .input(zProjectRetainerBatchSpawnNextMonthTasksInput.extend({ idempotencyKey: zId }))
      .output(zProjectRetainerBatchSpawnNextMonthTasksResult),
    batchRequestBillingProposals: oc
      .input(zProjectRetainerBatchRequestBillingProposalsInput.extend({ idempotencyKey: zId }))
      .output(zProjectRetainerBatchRequestBillingProposalsResult),
    monthEndBrief: oc
      .input(zProjectRetainerMonthEndBriefInput)
      .output(zProjectRetainerMonthEndBriefResult),
  },
  cashForecast: {
    upcomingInflows: oc
      .input(zProjectCashForecastUpcomingInflowsInput)
      .output(zProjectCashForecastUpcomingInflowsResult),
  },
  sopPlaybooks: {
    previewFromNote: oc
      .input(zSopPlaybookPreviewFromNoteInput)
      .output(zSopPlaybookPreviewFromNoteResult),
    list: oc.input(zSopPlaybookListInput).output(zSopPlaybookListResult),
    runs: oc.input(zSopPlaybookRunsInput).output(zSopPlaybookRunsResult),
    create: oc
      .input(
        zSopPlaybookCreateFields
          .extend({ idempotencyKey: zId })
          .refine(validSopPlaybookCreateInput, SOP_PLAYBOOK_CREATE_STEPS_OR_NOTE_ISSUE),
      )
      .output(zSopPlaybookMutateResult),
    update: oc
      .input(
        zSopPlaybookUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validSopPlaybookUpdateInput, SOP_PLAYBOOK_UPDATE_EMPTY_ISSUE),
      )
      .output(zSopPlaybookMutateResult),
    archive: oc
      .input(zSopPlaybookArchiveInput.extend({ idempotencyKey: zId }))
      .output(zSopPlaybookMutateResult),
    runNow: oc
      .input(zSopPlaybookRunNowInput.extend({ idempotencyKey: zId }))
      .output(zSopPlaybookRunNowResult),
    bottlenecks: oc
      .input(zSopPlaybookBottlenecksInput)
      .output(zSopPlaybookBottlenecksResult),
    vyAdviseImprovements: oc
      .input(zSopPlaybookVyAdviseInput)
      .output(zSopPlaybookVyAdviseResult),
  },
  mobile: {
    daily_brief: oc.input(zTeamworkMobileDailyBriefInput).output(zTeamworkMobileDailyBriefResult),
  },
  budgetHealthBrief: oc.input(zProjectBudgetHealthBriefInput).output(zProjectBudgetHealthBriefResult),
  crmKickoffPlan: oc.input(zProjectCrmKickoffPlanInput).output(zProjectCrmKickoffPlanResult),
  expenses: {
    list: oc.input(zProjectExpenseListInput).output(zProjectExpenseListResult),
    create: oc
      .input(zProjectExpenseCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectExpenseMutateResult),
    update: oc
      .input(
        zProjectExpenseUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectExpenseUpdateInput, PROJECT_EXPENSE_UPDATE_ISSUE),
      )
      .output(zProjectExpenseMutateResult),
    delete: oc
      .input(zProjectExpenseDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectExpenseDeleteResult),
    proposeFinanceVoucher: oc
      .input(zProjectExpenseProposeFinanceVoucherInput.extend({ idempotencyKey: zId }))
      .output(zProjectExpenseProposeFinanceVoucherResult),
    resetRejectedProposal: oc
      .input(zProjectExpenseResetRejectedProposalInput.extend({ idempotencyKey: zId }))
      .output(zProjectExpenseResetRejectedProposalResult),
    passthroughHandoff: oc
      .input(zProjectExpensePassthroughHandoffInput)
      .output(zProjectExpensePassthroughHandoffResult),
    createPassthroughInvoiceDraft: oc
      .input(zProjectExpenseCreatePassthroughInvoiceDraftInput.extend({ idempotencyKey: zId }))
      .output(zProjectExpenseCreatePassthroughInvoiceDraftResult),
    unmarkBilled: oc
      .input(zProjectExpenseUnmarkBilledInput.extend({ idempotencyKey: zId }))
      .output(zProjectExpenseUnmarkBilledResult),
    liveFinanceStatus: oc
      .input(zProjectExpenseLiveFinanceStatusInput)
      .output(zProjectExpenseLiveFinanceStatusResult),
    vyCostAudit: oc
      .input(zProjectExpenseCostAuditInput)
      .output(zProjectExpenseCostAuditResult),
  },
  timesheet: {
    weeklyGrid: oc.input(zProjectTimeWeeklyGridInput).output(zProjectTimeWeeklyGridResult),
    batchSubmit: oc
      .input(
        zProjectTimeBatchSubmitFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectTimeBatchSubmitInput, PROJECT_TIME_BATCH_SUBMIT_ISSUE),
      )
      .output(zProjectTimeBatchSubmitResult),
    batchApprove: oc
      .input(zProjectTimeBatchApproveInput.extend({ idempotencyKey: zId }))
      .output(zProjectTimeBatchApproveResult),
    createFinanceInvoiceDraft: oc
      .input(zProjectTimeCreateFinanceInvoiceDraftInput.extend({ idempotencyKey: zId }))
      .output(zProjectTimeCreateFinanceInvoiceDraftResult),
    unmarkFinanceDraft: oc
      .input(zProjectTimeUnmarkFinanceDraftInput.extend({ idempotencyKey: zId }))
      .output(zProjectTimeUnmarkFinanceDraftResult),
    handoffHrContractorPayout: oc
      .input(zProjectTimeHandoffHrContractorPayoutInput.extend({ idempotencyKey: zId }))
      .output(zProjectTimeHandoffHrContractorPayoutResult),
    unmarkHrPayout: oc
      .input(zProjectTimeUnmarkHrPayoutInput.extend({ idempotencyKey: zId }))
      .output(zProjectTimeUnmarkHrPayoutResult),
    vyBillingAudit: oc
      .input(zProjectTimeBillingAuditInput)
      .output(zProjectTimeBillingAuditResult),
  },
  handoverPack: {
    generateDraft: oc
      .input(zProjectHandoverPackGenerateDraftInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverPackMutateResult),
    list: oc.input(zProjectHandoverPackListInput).output(zProjectHandoverPackListResult),
    get: oc.input(zProjectHandoverPackGetInput).output(zProjectHandoverPackMutateResult),
    update: oc
      .input(
        zProjectHandoverPackUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectHandoverPackUpdateInput, PROJECT_HANDOVER_PACK_UPDATE_ISSUE),
      )
      .output(zProjectHandoverPackMutateResult),
    approve: oc
      .input(zProjectHandoverPackApproveInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverPackMutateResult),
    publishToPortal: oc
      .input(zProjectHandoverPackPublishToPortalInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverPackPublishToPortalResult),
    saveRetroToWiki: oc
      .input(zProjectHandoverPackSaveRetroToWikiInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverPackSaveRetroToWikiResult),
    vyDraftClientSummary: oc
      .input(zProjectHandoverPackVyDraftClientSummaryInput)
      .output(zProjectHandoverPackVyDraftClientSummaryResult),
    vyDraftRetrospective: oc
      .input(zProjectHandoverPackVyDraftRetrospectiveInput)
      .output(zProjectHandoverPackVyDraftRetrospectiveResult),
    emailEnrollOptions: oc
      .input(zProjectHandoverEmailEnrollOptionsInput)
      .output(zProjectHandoverEmailEnrollOptionsResult),
    linkEsign: oc
      .input(zProjectHandoverPackLinkEsignInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverPackLinkEsignResult),
    syncEsign: oc
      .input(zProjectHandoverPackSyncEsignInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverPackSyncEsignResult),
    esignStatus: oc
      .input(zProjectHandoverPackEsignStatusInput)
      .output(zProjectHandoverPackEsignStatusResult),
  },
  triageAssist: oc.input(zProjectTriageIntakeAssistInput).output(zProjectTriageIntakeAssistResult),
  intakeReplyDraft: oc.input(zProjectIntakeReplyDraftInput).output(zProjectIntakeReplyDraftResult),
  triage: {
    create: oc
      .input(
        zProjectTriageCreateFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectTriageSourcePair, PROJECT_TRIAGE_SOURCE_PAIR_ISSUE)
          .refine(validProjectTriageSourceMessage, PROJECT_TRIAGE_SOURCE_MESSAGE_ISSUE),
      )
      .output(zProjectTriageMutateResult),
    list: oc.input(zProjectTriageListInput).output(zProjectTriageListResult),
    byConversation: oc.input(zProjectTriageByConversationInput).output(zProjectTriageByConversationResult),
    markClientNotified: oc
      .input(zProjectTriageMarkClientNotifiedInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMarkClientNotifiedResult),
    accept: oc
      .input(zProjectTriageAcceptInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageAcceptResult),
    merge: oc
      .input(zProjectTriageMergeInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMutateResult),
    snooze: oc
      .input(zProjectTriageSnoozeInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMutateResult),
    decline: oc
      .input(zProjectTriageDeclineInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMutateResult),
    reopen: oc
      .input(zProjectTriageReopenInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMutateResult),
    assist: oc.input(zProjectTriageAssistInput).output(zProjectTriageAssistResult),
    extractFromThread: oc
      .input(zProjectTriageExtractFromThreadInput)
      .output(zProjectTriageExtractFromThreadResult),
    draftResolutionReply: oc
      .input(zProjectTriageDraftResolutionReplyInput)
      .output(zProjectTriageDraftResolutionReplyResult),
  },
  github: {
    bindingGet: oc.input(zGithubBindingGetInput).output(zGithubBindingGetResult),
    bindingSave: oc
      .input(zGithubBindingSaveInput.extend({ idempotencyKey: zId }))
      .output(zGithubBindingSaveResult),
    connectPat: oc.input(zGithubConnectPatRpcInput).output(zGithubConnectPatRpcResult),
    connectGitlab: oc.input(zGitlabConnectRpcInput).output(zGithubConnectPatRpcResult),
    connectBitbucket: oc.input(zBitbucketConnectRpcInput).output(zGithubConnectPatRpcResult),
    appOAuthStart: oc.input(zGithubAppOAuthStartRpcInput).output(zGithubAppOAuthStartRpcResult),
    connectApp: oc.input(zGithubConnectAppRpcInput).output(zGithubConnectAppRpcResult),
    rotatePatHook: oc.input(zGithubRotatePatHookRpcInput).output(zGithubRotatePatHookRpcResult),
    listAvailableRepos: oc.input(zGithubListAvailableReposRpcInput).output(zGithubListAvailableReposRpcResult),
    accounts: oc.input(zGitAccountsListInput).output(zGitAccountsListResult),
    accountConnect: oc.input(zGitAccountConnectRpcInput).output(zGitAccountConnectRpcResult),
    accountRotateHook: oc.input(zGitAccountRotateHookRpcInput).output(zGitAccountRotateHookRpcResult),
    accountAppOAuthStart: oc.input(zGitAccountAppOAuthStartRpcInput).output(zGithubAppOAuthStartRpcResult),
    accountConnectApp: oc.input(zGitAccountConnectAppRpcInput).output(zGitAccountConnectAppRpcResult),
    accountRepos: oc.input(zGitAccountReposRpcInput).output(zGithubListAvailableReposRpcResult),
    repoBind: oc
      .input(zGithubRepoBindInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ binding: zGithubProjectBindingView })),
    repoUnbind: oc
      .input(zGithubRepoUnbindInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ binding: zGithubProjectBindingView })),
    taskLinks: oc.input(zGithubTaskLinksQueryInput).output(zGithubTaskLinksQueryResult),
    taskLinkAdd: oc.input(zGithubTaskLinkAddRpcInput).output(zGithubTaskLinkAddRpcResult),
    taskLinkRemove: oc
      .input(zGithubTaskLinkRemoveInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ removed: z.boolean() })),
    syncLog: oc.input(zGithubSyncLogQueryInput).output(zGithubSyncLogQueryResult),
    aiPrSummary: oc.input(zGithubPrSummaryRpcInput).output(zGithubPrSummaryRpcResult),
    aiIssueMatch: oc.input(zGithubIssueMatchRpcInput).output(zGithubIssueMatchRpcResult),
    createIssue: oc.input(zGithubCreateIssueRpcInput).output(zGithubCreateIssueResult),
  },
  portal: {
    linkList: oc.input(zProjectPortalLinkListInput).output(zProjectPortalLinkListResult),
    linkCreate: oc
      .input(zProjectPortalLinkCreateInput)
      .output(zProjectPortalLinkCreateResult),
    linkUpdate: oc
      .input(zProjectPortalLinkUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalLinkMutateResult),
    linkRotate: oc
      .input(zProjectPortalLinkRotateInput)
      .output(zProjectPortalLinkCreateResult),
    linkRevoke: oc
      .input(zProjectPortalLinkRevokeInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalLinkMutateResult),
    taskAdd: oc
      .input(zProjectPortalTaskAddInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalTaskMutateResult),
    taskUpdate: oc
      .input(zProjectPortalTaskUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalTaskMutateResult),
    taskRemove: oc
      .input(zProjectPortalTaskRemoveInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalTaskRemoveResult),
    taskReorder: oc
      .input(zProjectPortalTaskReorderInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalTaskReorderResult),
    feedbackList: oc
      .input(zProjectPortalFeedbackListInput)
      .output(zProjectPortalFeedbackListResult),
    feedbackReply: oc
      .input(zProjectPortalFeedbackReplyInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalFeedbackReplyResult),
    feedback: {
      shareToComms: oc
        .input(zProjectPortalFeedbackShareToCommsInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalFeedbackShareToCommsResult),
      convertToTask: oc
        .input(zProjectPortalFeedbackConvertToTaskInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalFeedbackConvertToTaskResult),
      resolve: oc
        .input(zProjectPortalFeedbackResolveInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalFeedbackResolutionResult),
      reopen: oc
        .input(zProjectPortalFeedbackReopenInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalFeedbackResolutionResult),
      digest: oc
        .input(zProjectPortalFeedbackDigestInput)
        .output(zProjectPortalFeedbackDigestResult),
      draftReplyWithVy: oc
        .input(zProjectPortalFeedbackDraftReplyInput)
        .output(zProjectPortalFeedbackDraftReplyResult),
    },
    updateSaveDraft: oc
      .input(zProjectPortalUpdateSaveDraftInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalUpdateMutateResult),
    updatePublish: oc
      .input(zProjectPortalUpdatePublishInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalUpdateMutateResult),
    updateDelete: oc
      .input(zProjectPortalUpdateDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalUpdateDeleteResult),
    updateDraftWithVy: oc
      .input(zProjectPortalUpdateDraftWithVyInput)
      .output(zProjectPortalUpdateDraftWithVyResult),
    docRequests: {
      list: oc
        .input(zProjectPortalDocRequestListInput)
        .output(zProjectPortalDocRequestListResult),
      create: oc
        .input(zProjectPortalDocRequestCreateInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalDocRequestMutateResult),
      review: oc
        .input(zProjectPortalDocRequestReviewInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalDocRequestMutateResult),
      delete: oc
        .input(zProjectPortalDocRequestDeleteInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalDocRequestDeleteResult),
      reminderDraft: oc
        .input(zProjectPortalDocRequestReminderDraftInput)
        .output(zProjectPortalDocRequestReminderDraftResult),
    },
    paymentBankOptions: oc
      .input(zProjectPortalPaymentBankOptionsInput)
      .output(zProjectPortalPaymentBankOptionsResult),
    csat: {
      list: oc
        .input(zProjectPortalCsatListInput)
        .output(zProjectPortalCsatListResult),
      resolve: oc
        .input(zProjectPortalCsatResolveInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalCsatResolveResult),
    },
    vyCashCsatDraft: oc
      .input(zProjectPortalCashCsatVyDraftInput)
      .output(zProjectPortalCashCsatVyDraftResult),
    messagingSettings: {
      get: oc
        .input(zPortalMessagingSettingsGetInput)
        .output(zPortalMessagingSettingsGetResult),
      set: oc
        .input(zPortalMessagingSettingsSetInput.extend({ idempotencyKey: zId }))
        .output(zPortalMessagingSettingsSetResult),
    },
    znsConsent: {
      confirm: oc
        .input(zPortalZnsConsentConfirmInput.extend({ idempotencyKey: zId }))
        .output(zPortalZnsConsentResult),
      revoke: oc
        .input(zPortalZnsConsentRevokeInput.extend({ idempotencyKey: zId }))
        .output(zPortalZnsConsentResult),
    },
    notifications: {
      recipients: oc
        .input(zPortalNotificationRecipientsInput)
        .output(zPortalNotificationRecipientsResult),
      list: oc
        .input(zPortalNotificationListInput)
        .output(zPortalNotificationListResult),
      createAndSend: oc
        .input(zPortalNotificationCreateAndSendInput.extend({ idempotencyKey: zId }))
        .output(zPortalNotificationSendResult),
      approveSend: oc
        .input(zPortalNotificationApproveSendInput.extend({ idempotencyKey: zId }))
        .output(zPortalNotificationSendResult),
      dismiss: oc
        .input(zPortalNotificationDismissInput.extend({ idempotencyKey: zId }))
        .output(zPortalNotificationDismissResult),
      vyDraft: oc
        .input(zPortalNotificationVyDraftInput)
        .output(zPortalNotificationVyDraftResult),
    },
  },
  intakeForms: {
    list: oc.input(zProjectIntakeFormListInput).output(zProjectIntakeFormListResult),
    create: oc.input(zProjectIntakeFormCreateInput).output(zProjectIntakeFormCreateResult),
    update: oc
      .input(zProjectIntakeFormUpdateRpcInput)
      .output(zProjectIntakeFormUpdateResult),
    revoke: oc
      .input(zProjectIntakeFormRevokeInput.extend({ idempotencyKey: zId }))
      .output(zProjectIntakeFormMutateResult),
  },
  calendarFeed: {
    get: oc.input(zProjectCalendarFeedGetInput).output(zProjectCalendarFeedView.nullable()),
    upsert: oc.input(zProjectCalendarFeedUpsertInput).output(zProjectCalendarFeedUpsertResult),
    rotate: oc.input(zProjectCalendarFeedRotateInput).output(zProjectCalendarFeedRotateResult),
    revoke: oc
      .input(zProjectCalendarFeedRevokeInput.extend({ idempotencyKey: zId }))
      .output(zProjectCalendarFeedRevokeResult),
  },
  deliveryAnalytics: oc.input(zProjectDeliveryAnalyticsInput).output(zProjectDeliveryAnalytics),
  automationSlaSummary: oc.input(zProjectAutomationSlaSummaryInput).output(zProjectAutomationSlaSummaryResult),
  delivery: {
    insights: oc.input(zProjectDeliveryInsightsInput).output(zProjectDeliveryInsightsResult),
  },
  automations: {
    rulesList: oc.input(zProjectAutomationRulesListInput).output(zProjectAutomationRulesListResult),
    ruleCreate: oc.input(zProjectAutomationRuleCreateInput).output(z.strictObject({ rule: zProjectAutomationRule })),
    ruleUpdate: oc.input(zProjectAutomationRuleUpdateInput).output(z.strictObject({ rule: zProjectAutomationRule })),
    ruleDelete: oc.input(zProjectAutomationRuleDeleteInput).output(z.strictObject({ deleted: z.boolean() })),
    recommendations: oc
      .input(zProjectAutomationRecommendationsInput)
      .output(zProjectAutomationRecommendationsResult),
    runsList: oc.input(zProjectAutomationRunsListInput).output(zProjectAutomationRunsListResult),
    runRetry: oc.input(zProjectAutomationRunRetryInput).output(zProjectAutomationRunRetryResult),
    proposalsList: oc.input(zProjectAutomationProposalsListInput).output(zProjectAutomationProposalsListResult),
    proposalCreate: oc
      .input(zProjectAutomationProposalCreateInput)
      .output(z.strictObject({ proposal: zProjectAutomationProposal })),
    proposalApprove: oc.input(zProjectAutomationProposalApproveInput).output(zProjectAutomationProposalApproveResult),
    proposalReject: oc
      .input(zProjectAutomationProposalDecideInput)
      .output(z.strictObject({ proposal: zProjectAutomationProposal })),
    proposalUpdateDraft: oc
      .input(zProjectAutomationProposalUpdateDraftInput)
      .output(z.strictObject({ proposal: zProjectAutomationProposal })),
    proposalHydrateVy: oc
      .input(zProjectAutomationProposalHydrateVyInput)
      .output(zProjectAutomationProposalHydrateVyOutput),
    draftRule: oc.input(zProjectAutomationDraftRuleInput).output(zProjectAutomationDraftRuleResult),
    vySuggest: oc.input(zProjectAutomationVySuggestInput).output(zProjectAutomationVySuggestResult),
    simulate: oc.input(zProjectAutomationSimulateInput).output(zProjectAutomationSimulateResult),
  },
  messenger: {
    taskFromMessage: oc
      .input(zProjectTaskFromMessengerMessageInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskFromMessengerMessageResult),
    cardPreview: oc
      .input(zProjectMessengerCardPreviewInput)
      .output(zProjectMessengerCardPreviewResult),
    threadActions: oc
      .input(zProjectMessengerThreadActionsInput)
      .output(zProjectMessengerThreadActionsResult),
  },
  changeOrders: {
    list: oc.input(zProjectChangeOrderListInput).output(zProjectChangeOrderListResult),
    get: oc.input(zProjectChangeOrderGetInput).output(zProjectChangeOrderGetResult),
    create: oc
      .input(zProjectChangeOrderCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectChangeOrderMutateResult),
    update: oc
      .input(zProjectChangeOrderUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectChangeOrderMutateResult),
    sendToPortal: oc
      .input(zProjectChangeOrderSendToPortalInput.extend({ idempotencyKey: zId }))
      .output(zProjectChangeOrderMutateResult),
    recordInternalDecision: oc
      .input(zProjectChangeOrderRecordInternalDecisionInput.extend({ idempotencyKey: zId }))
      .output(zProjectChangeOrderMutateResult),
    apply: oc
      .input(zProjectChangeOrderApplyInput.extend({ idempotencyKey: zId }))
      .output(zProjectChangeOrderApplyResult),
    cancel: oc
      .input(zProjectChangeOrderCancelInput.extend({ idempotencyKey: zId }))
      .output(zProjectChangeOrderMutateResult),
    vyDraft: oc
      .input(zProjectChangeOrderVyDraftInput)
      .output(zProjectChangeOrderVyDraftResult),
    linkEsign: oc
      .input(zProjectChangeOrderLinkEsignInput.extend({ idempotencyKey: zId }))
      .output(zProjectChangeOrderLinkEsignResult),
    syncEsign: oc
      .input(zProjectChangeOrderSyncEsignInput.extend({ idempotencyKey: zId }))
      .output(zProjectChangeOrderSyncEsignResult),
    esignStatus: oc
      .input(zProjectChangeOrderEsignStatusInput)
      .output(zProjectChangeOrderEsignStatusResult),
  },
  esignHandoff: {
    vyDraft: oc
      .input(zProjectEsignHandoffVyDraftInput)
      .output(zProjectEsignHandoffVyDraftResult),
  },
  workOrders: {
    list: oc.input(zProjectWorkOrderListInput).output(zProjectWorkOrderListResult),
    get: oc.input(zProjectWorkOrderGetInput).output(zProjectWorkOrderGetResult),
    create: oc.input(zProjectWorkOrderCreateInput).output(zProjectWorkOrderCreateResult),
    update: oc
      .input(zProjectWorkOrderUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectWorkOrderMutateResult),
    rotateLink: oc
      .input(zProjectWorkOrderRotateLinkInput)
      .output(zProjectWorkOrderRotateLinkResult),
    revokeLink: oc
      .input(zProjectWorkOrderRevokeLinkInput.extend({ idempotencyKey: zId }))
      .output(zProjectWorkOrderMutateResult),
    cancel: oc
      .input(zProjectWorkOrderCancelInput.extend({ idempotencyKey: zId }))
      .output(zProjectWorkOrderMutateResult),
    requestRevision: oc
      .input(zProjectWorkOrderRequestRevisionInput.extend({ idempotencyKey: zId }))
      .output(zProjectWorkOrderMutateResult),
    accept: oc
      .input(zProjectWorkOrderAcceptInput.extend({ idempotencyKey: zId }))
      .output(zProjectWorkOrderAcceptResult),
    draftBrief: oc
      .input(zProjectWorkOrderDraftBriefInput)
      .output(zProjectWorkOrderDraftBriefResult),
    auditSubmission: oc
      .input(zProjectWorkOrderAuditSubmissionInput)
      .output(zProjectWorkOrderAuditSubmissionResult),
  },
  cashAdvances: {
    list: oc.input(zProjectCashAdvanceListInput).output(zProjectCashAdvanceListResult),
    get: oc.input(zProjectCashAdvanceGetInput).output(zProjectCashAdvanceGetResult),
    liveFinanceStatus: oc
      .input(zProjectCashAdvanceLiveFinanceStatusInput)
      .output(zProjectCashAdvanceLiveFinanceStatusResult),
    create: oc
      .input(zProjectCashAdvanceCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceMutateResult),
    update: oc
      .input(zProjectCashAdvanceUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceMutateResult),
    cancel: oc
      .input(zProjectCashAdvanceCancelInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceMutateResult),
    settleExpense: oc
      .input(zProjectCashAdvanceSettleExpenseInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceSettleExpenseResult),
    recordCashReturn: oc
      .input(zProjectCashAdvanceRecordCashReturnInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceRecordCashReturnResult),
    proposeFinanceAdvance: oc
      .input(zProjectCashAdvanceProposeFinanceAdvanceInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceProposeFinanceAdvanceResult),
    linkFinanceAdvance: oc
      .input(zProjectCashAdvanceLinkFinanceAdvanceInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceLinkFinanceAdvanceResult),
    proposeFinanceSettlement: oc
      .input(zProjectCashAdvanceProposeFinanceSettlementInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceProposeFinanceSettlementResult),
    resetFinanceLink: oc
      .input(zProjectCashAdvanceResetFinanceLinkInput.extend({ idempotencyKey: zId }))
      .output(zProjectCashAdvanceResetFinanceLinkResult),
  },
  materials: {
    list: oc.input(zProjectMaterialListInput).output(zProjectMaterialListResult),
    get: oc.input(zProjectMaterialGetInput).output(zProjectMaterialGetResult),
    financeCatalog: oc
      .input(zProjectMaterialFinanceCatalogInput)
      .output(zProjectMaterialFinanceCatalogResult),
    issue: oc
      .input(zProjectMaterialIssueInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialIssueMutateResult),
    linkFinanceMove: oc
      .input(zProjectMaterialLinkFinanceMoveInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialIssueMutateResult),
    updateManual: oc
      .input(zProjectMaterialUpdateManualInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialIssueMutateResult),
    returnMaterial: oc
      .input(zProjectMaterialReturnInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialReturnResult),
    syncFinanceCosts: oc
      .input(
        zProjectMaterialSyncFinanceCostsFields
          .extend({ idempotencyKey: zId })
          .refine(
            validProjectMaterialSyncFinanceCostsInput,
            PROJECT_MATERIAL_SYNC_MUTUALLY_EXCLUSIVE_ISSUE,
          ),
      )
      .output(zProjectMaterialSyncFinanceCostsResult),
  },
  budgetLines: {
    list: oc.input(zProjectBudgetLineListInput).output(zProjectBudgetLineListResult),
    varianceSummary: oc
      .input(zProjectBudgetLineVarianceSummaryInput)
      .output(zProjectBudgetLineVarianceSummaryResult),
    create: oc
      .input(
        zProjectBudgetLineCreateFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectBudgetLineCreateAmount, PROJECT_BUDGET_LINE_CREATE_AMOUNT_ISSUE),
      )
      .output(zProjectBudgetLineMutateResult),
    update: oc
      .input(
        zProjectBudgetLineUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectBudgetLineUpdateInput, PROJECT_BUDGET_LINE_UPDATE_ISSUE),
      )
      .output(zProjectBudgetLineMutateResult),
    delete: oc
      .input(zProjectBudgetLineDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectBudgetLineDeleteResult),
    bulkUpsert: oc
      .input(zProjectBudgetLineBulkUpsertInput.extend({ idempotencyKey: zId }))
      .output(zProjectBudgetLineBulkUpsertResult),
    reorder: oc
      .input(zProjectBudgetLineReorderInput.extend({ idempotencyKey: zId }))
      .output(zProjectBudgetLineReorderResult),
    batchAssign: oc
      .input(zProjectBudgetLineBatchAssignInput.extend({ idempotencyKey: zId }))
      .output(zProjectBudgetLineBatchAssignResult),
    vyAdvise: oc
      .input(zProjectBoqAdvisorInput)
      .output(zProjectBoqAdvisorResult),
  },
  snags: {
    list: oc.input(zProjectSnagListInput).output(zProjectSnagListResult),
    get: oc.input(zProjectSnagGetInput).output(zProjectSnagMutateResult),
    create: oc
      .input(zProjectSnagCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSnagMutateResult),
    update: oc
      .input(zProjectSnagUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSnagMutateResult),
    transition: oc
      .input(zProjectSnagTransitionInput.extend({ idempotencyKey: zId }))
      .output(zProjectSnagMutateResult),
    delete: oc
      .input(zProjectSnagDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectSnagDeleteResult),
    linkTask: oc
      .input(zProjectSnagLinkTaskInput.extend({ idempotencyKey: zId }))
      .output(zProjectSnagLinkTaskResult),
    dispatchWorkOrder: oc
      .input(zProjectSnagDispatchWorkOrderInput.extend({ idempotencyKey: zId }))
      .output(zProjectSnagDispatchWorkOrderResult),
  },
  warranties: {
    list: oc.input(zProjectWarrantyListInput).output(zProjectWarrantyListResult),
    summary: oc.input(zProjectWarrantySummaryInput).output(zProjectWarrantySummaryResult),
    create: oc
      .input(zProjectWarrantyCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectWarrantyMutateResult),
    update: oc
      .input(zProjectWarrantyUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectWarrantyMutateResult),
    delete: oc
      .input(zProjectWarrantyDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectWarrantyDeleteResult),
    requestRetentionRelease: oc
      .input(zProjectWarrantyRequestRetentionReleaseInput.extend({ idempotencyKey: zId }))
      .output(zProjectWarrantyRequestRetentionReleaseResult),
    markRetentionStatus: oc
      .input(zProjectWarrantyMarkRetentionStatusInput.extend({ idempotencyKey: zId }))
      .output(zProjectWarrantyMutateResult),
    spawnMaintenanceTask: oc
      .input(zProjectWarrantySpawnMaintenanceTaskInput.extend({ idempotencyKey: zId }))
      .output(zProjectWarrantySpawnMaintenanceTaskResult),
    advise: oc
      .input(zProjectWarrantyAdvisorInput)
      .output(zProjectWarrantyAdvisorResult),
  },
  proofs: {
    list: oc.input(zProjectProofListInput).output(zProjectProofListResult),
    get: oc.input(zProjectProofGetInput).output(zProjectProofDetail),
    create: oc
      .input(zProjectProofCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectProofMutateResult),
    update: oc
      .input(zProjectProofUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectProofMutateResult),
    pinCreate: oc
      .input(zProjectProofPinCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectProofPinMutateResult),
    pinResolve: oc
      .input(zProjectProofPinResolveInput.extend({ idempotencyKey: zId }))
      .output(zProjectProofPinMutateResult),
    pinLinkTask: oc
      .input(zProjectProofPinLinkTaskInput.extend({ idempotencyKey: zId }))
      .output(zProjectProofPinLinkTaskResult),
    decide: oc
      .input(zProjectProofDecideInput.extend({ idempotencyKey: zId }))
      .output(zProjectProofMutateResult),
    archive: oc
      .input(zProjectProofArchiveInput.extend({ idempotencyKey: zId }))
      .output(zProjectProofArchiveResult),
    advise: oc
      .input(zProjectProofAdvisorInput)
      .output(zProjectProofAdvisorResult),
    applyProposal: oc
      .input(zProjectProofApplyProposalInput.extend({ idempotencyKey: zId }))
      .output(zProjectProofApplyProposalResult),
  },
  siteLogs: {
    list: oc.input(zProjectSiteLogListInput).output(zProjectSiteLogListResult),
    get: oc.input(zProjectSiteLogGetInput).output(zProjectSiteLogDetail),
    create: oc
      .input(zProjectSiteLogCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSiteLogMutateResult),
    update: oc
      .input(zProjectSiteLogUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSiteLogMutateResult),
    publish: oc
      .input(zProjectSiteLogPublishInput.extend({ idempotencyKey: zId }))
      .output(zProjectSiteLogMutateResult),
    delete: oc
      .input(zProjectSiteLogDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectSiteLogDeleteResult),
    photoUpdate: oc
      .input(zProjectSiteLogPhotoUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSiteLogPhotoMutateResult),
    photoDelete: oc
      .input(zProjectSiteLogPhotoDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectSiteLogPhotoDeleteResult),
    advisor: oc
      .input(zProjectSiteLogAdvisorInput)
      .output(zProjectSiteLogAdvisorResult),
    applyProposal: oc
      .input(zProjectSiteLogApplyProposalInput.extend({ idempotencyKey: zId }))
      .output(zProjectSiteLogApplyProposalResult),
  },
  subcontracts: {
    list: oc.input(zProjectSubcontractListInput).output(zProjectSubcontractListResult),
    get: oc.input(zProjectSubcontractGetInput).output(zProjectSubcontractDetail),
    summary: oc.input(zProjectSubcontractSummaryInput).output(zProjectSubcontractSummaryResult),
    create: oc
      .input(zProjectSubcontractCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSubcontractMutateResult),
    update: oc
      .input(zProjectSubcontractUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSubcontractMutateResult),
    delete: oc
      .input(zProjectSubcontractDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectSubcontractDeleteResult),
    createCert: oc
      .input(zProjectSubcontractCertCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSubcontractCertMutateResult),
    updateCert: oc
      .input(zProjectSubcontractCertUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectSubcontractCertMutateResult),
    decideCert: oc
      .input(zProjectSubcontractCertDecideInput.extend({ idempotencyKey: zId }))
      .output(zProjectSubcontractCertDecideResult),
    deleteCert: oc
      .input(zProjectSubcontractCertDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectSubcontractCertDeleteResult),
    advisor: oc
      .input(zProjectSubcontractAdvisorInput)
      .output(zProjectSubcontractAdvisorResult),
    applyProposal: oc
      .input(zProjectSubcontractApplyProposalInput.extend({ idempotencyKey: zId }))
      .output(zProjectSubcontractApplyProposalResult),
  },
  materialReceipts: {
    list: oc.input(zProjectMaterialReceiptListInput).output(zProjectMaterialReceiptListResult),
    get: oc.input(zProjectMaterialReceiptGetInput).output(zProjectMaterialReceiptDetail),
    summary: oc
      .input(zProjectMaterialReceiptSummaryInput)
      .output(zProjectMaterialReceiptSummaryResult),
    create: oc
      .input(zProjectMaterialReceiptCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialReceiptMutateResult),
    update: oc
      .input(zProjectMaterialReceiptUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialReceiptMutateResult),
    delete: oc
      .input(zProjectMaterialReceiptDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialReceiptDeleteResult),
    decide: oc
      .input(zProjectMaterialReceiptDecideInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialReceiptDecideResult),
    advisor: oc
      .input(zProjectMaterialReceiptAdvisorInput)
      .output(zProjectMaterialReceiptAdvisorResult),
    applyProposal: oc
      .input(zProjectMaterialReceiptApplyProposalInput.extend({ idempotencyKey: zId }))
      .output(zProjectMaterialReceiptApplyProposalResult),
  },
  punchItems: {
    list: oc.input(zProjectPunchItemListInput).output(zProjectPunchItemListResult),
    get: oc.input(zProjectPunchItemGetInput).output(zProjectPunchItemDetail),
    summary: oc
      .input(zProjectPunchListSummaryInput)
      .output(zProjectPunchListSummaryResult),
    create: oc
      .input(zProjectPunchItemCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectPunchItemMutateResult),
    update: oc
      .input(zProjectPunchItemUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectPunchItemMutateResult),
    transition: oc
      .input(zProjectPunchItemTransitionInput.extend({ idempotencyKey: zId }))
      .output(zProjectPunchItemMutateResult),
    delete: oc
      .input(zProjectPunchItemDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectPunchItemDeleteResult),
    deletePhoto: oc
      .input(zProjectPunchItemPhotoDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectPunchItemPhotoDeleteResult),
  },
  handovers: {
    list: oc.input(zProjectHandoverListInput).output(zProjectHandoverListResult),
    get: oc.input(zProjectHandoverGetInput).output(zProjectHandoverDetail),
    create: oc
      .input(zProjectHandoverCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverMutateResult),
    update: oc
      .input(zProjectHandoverUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverMutateResult),
    markReady: oc
      .input(zProjectHandoverMarkReadyInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverMutateResult),
    sign: oc
      .input(zProjectHandoverSignInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverMutateResult),
    void: oc
      .input(zProjectHandoverVoidInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverMutateResult),
    delete: oc
      .input(zProjectHandoverDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectHandoverDeleteResult),
  },
  punchHandover: {
    advisor: oc
      .input(zProjectPunchHandoverAdvisorInput)
      .output(zProjectPunchHandoverAdvisorResult),
    applyProposal: oc
      .input(zProjectPunchHandoverApplyProposalInput.extend({ idempotencyKey: zId }))
      .output(zProjectPunchHandoverApplyProposalResult),
  },
  equipmentAssets: {
    list: oc.input(zProjectEquipmentAssetListInput).output(zProjectEquipmentAssetListResult),
    get: oc.input(zProjectEquipmentAssetGetInput).output(zProjectEquipmentAssetDetail),
    create: oc
      .input(zProjectEquipmentAssetCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentAssetMutateResult),
    update: oc
      .input(zProjectEquipmentAssetUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentAssetMutateResult),
    delete: oc
      .input(zProjectEquipmentAssetDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentAssetDeleteResult),
  },
  equipmentCheckouts: {
    list: oc.input(zProjectEquipmentCheckoutListInput).output(zProjectEquipmentCheckoutListResult),
    get: oc.input(zProjectEquipmentCheckoutGetInput).output(zProjectEquipmentCheckoutDetail),
    summary: oc
      .input(zProjectEquipmentCheckoutSummaryInput)
      .output(zProjectEquipmentCheckoutSummaryResult),
    create: oc
      .input(zProjectEquipmentCheckoutCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentCheckoutMutateResult),
    update: oc
      .input(zProjectEquipmentCheckoutUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentCheckoutMutateResult),
    returnCheckout: oc
      .input(zProjectEquipmentCheckoutReturnInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentCheckoutMutateResult),
    cancel: oc
      .input(zProjectEquipmentCheckoutCancelInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentCheckoutMutateResult),
    deletePhoto: oc
      .input(zProjectEquipmentPhotoDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentPhotoDeleteResult),
  },
  equipmentAdvisor: {
    analyze: oc
      .input(zProjectEquipmentAdvisorAnalyzeInput)
      .output(zProjectEquipmentAdvisorResult),
    applyProposal: oc
      .input(zProjectEquipmentApplyProposalInput.extend({ idempotencyKey: zId }))
      .output(zProjectEquipmentApplyProposalResult),
  },
  drawings: {
    list: oc.input(zProjectDrawingListInput).output(zProjectDrawingListResult),
    get: oc.input(zProjectDrawingGetInput).output(zProjectDrawingDetail),
    create: oc
      .input(zProjectDrawingCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectDrawingMutateResult),
    update: oc
      .input(zProjectDrawingUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectDrawingMutateResult),
    archive: oc
      .input(zProjectDrawingArchiveInput.extend({ idempotencyKey: zId }))
      .output(zProjectDrawingMutateResult),
    delete: oc
      .input(zProjectDrawingDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectDrawingDeleteResult),
    listRevisions: oc
      .input(zProjectDrawingRevisionListInput)
      .output(zProjectDrawingRevisionListResult),
    approveIfc: oc
      .input(zProjectDrawingRevisionApproveIfcInput.extend({ idempotencyKey: zId }))
      .output(zProjectDrawingRevisionMutateResult),
    supersede: oc
      .input(zProjectDrawingRevisionSupersedeInput.extend({ idempotencyKey: zId }))
      .output(zProjectDrawingRevisionMutateResult),
    deleteRevision: oc
      .input(zProjectDrawingRevisionDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectDrawingRevisionDeleteResult),
  },
  drawingAdvisor: {
    analyze: oc
      .input(zProjectDrawingAdvisorAnalyzeInput)
      .output(zProjectDrawingAdvisorResult),
  },
  rfiSubmittals: {
    list: oc.input(zProjectRfiSubmittalListInput).output(zProjectRfiSubmittalListResult),
    get: oc.input(zProjectRfiSubmittalGetInput).output(zProjectRfiSubmittalDetail),
    create: oc
      .input(zProjectRfiSubmittalCreateRpcInput)
      .output(zProjectRfiSubmittalMutateResult),
    update: oc
      .input(zProjectRfiSubmittalUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectRfiSubmittalMutateResult),
    handoff: oc
      .input(zProjectRfiSubmittalHandoffInput.extend({ idempotencyKey: zId }))
      .output(zProjectRfiSubmittalEntryMutateResult),
    entryAdd: oc
      .input(zProjectRfiSubmittalEntryAddRpcInput)
      .output(zProjectRfiSubmittalEntryMutateResult),
    close: oc
      .input(zProjectRfiSubmittalCloseInput.extend({ idempotencyKey: zId }))
      .output(zProjectRfiSubmittalEntryMutateResult),
    void: oc
      .input(zProjectRfiSubmittalVoidInput.extend({ idempotencyKey: zId }))
      .output(zProjectRfiSubmittalEntryMutateResult),
  },
  costControl: {
    summary: oc
      .input(zProjectCostControlAuditInput)
      .output(zProjectCostControlSummaryResult),
    vyAudit: oc
      .input(zProjectCostControlAuditInput)
      .output(zProjectCostControlAuditResult),
  },
  importAssist: {
    vySuggest: oc
      .input(zProjectImportAssistInput)
      .output(zProjectImportAssistResult),
  },
  voiceCapture: {
    context: oc
      .input(zProjectVoiceCaptureContextInput)
      .output(zProjectVoiceCaptureContextResult),
    structure: oc
      .input(zProjectVoiceCaptureInput)
      .output(zProjectVoiceCaptureResult),
  },
};

