// SPDX-License-Identifier: AGPL-3.0-only
import {
  zAccountingPartnerDirectory,
  zPartnerAuditListInput,
  zPartnerAuditListItem,
  zPartnerDocumentRequestFulfillInput,
  zPartnerDocumentRequestFulfillResult,
  zPartnerGrantListItem,
  zPartnerGrantRevokeInput,
  zPartnerGrantRevokedOutput,
  zPartnerInboxInput,
  zPartnerInboxResponse,
} from './accounting-partner-connect.ts';
import {
  zEInvoiceLifecycleCheckExportInput,
  zEInvoiceLifecycleCheckExportResult,
  zEInvoicePullPreviewInput,
  zEInvoicePullPreviewResult,
} from './finance-einvoice-pull.ts';
import { zBooksConfigureGlobalInput, zBooksConfigureGlobalResult, zBooksEffective, zBooksEffectiveInput } from './finance-books.ts';
import { zFinanceBooksHealthInput, zFinanceBooksHealthResult } from './finance-books-health.ts';
import {
  zFinanceCfoFlashDraftInput,
  zFinanceCfoFlashDraftOut,
  zFinanceClosingDossierInput,
  zFinanceClosingDossierPollInput,
  zFinanceClosingDossierPreviewOut,
  zFinanceClosingDossierRenderPdfOut,
} from './finance-cfo-dossier.ts';
import {
  zCashflowTaxTrendsAsk,
  zCashflowTaxTrendsOut,
  zCloseSummaryDraftAsk,
  zCloseSummaryDraftOut,
  zVarianceMemoAsk,
  zVarianceMemoOut,
} from './finance-close-intelligence.ts';
import {
  zCloseAutopilotBriefOut,
  zFinanceCloseAutopilotPrepareInput,
  zFinanceCloseAutopilotPrepareResult,
  zFinanceCloseAutopilotPreviewInput,
  zFinanceCloseAutopilotPreviewResult,
} from './finance-close-autopilot.ts';
import {
  zVyLyDispatchLookupRpcInput,
  zVyLyDispatchResult,
  zVyLyDispatchRpcInput,
  zVyLyDispatchRpcOutcome,
  zVyLyReadinessResult,
} from './finance-vy-ly-dispatch.ts';
import {
  EXPENSE_CAT_RULE_PRIORITY_MAX,
  EXPENSE_CAT_RULE_PRIORITY_MIN,
  zExpenseCatRule,
  zExpenseCatRuleApproveInput,
  zExpenseCatRuleDeleteInput,
  zExpenseCatRuleRejectInput,
  zExpenseCatRuleSetEnabledInput,
  zExpenseCatRulesListInput,
  zExpenseCatRuleUpdatePriorityInput,
} from './finance-expense-cat-rules.ts';
import {
  zPeriodReviewQueryCreateInput,
  zPeriodReviewQueryReplyInput,
  zPeriodReviewQueryResolveInput,
  zPeriodReviewQueryRow,
  zPeriodReviewSignoffSetInput,
  zPeriodReviewSignoffView,
  zPeriodReviewSummaryInput,
  zPeriodReviewSummaryOut,
} from './period-review.ts';
import {
  zAdvanceRequestCancelInput,
  zAdvanceRequestCreateInput,
  zAdvanceRequestGetInput,
  zAdvanceRequestListInput,
  zAdvanceRequestListResult,
  zEmployeeAdvanceView,
  zExpenseClaimCancelInput,
  zExpenseClaimCreateInput,
  zExpenseClaimDetailView,
  zExpenseClaimGetInput,
  zExpenseClaimListInput,
  zExpenseClaimListResult,
} from './finance-employee-advances.ts';
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  zAssignVirtualAccountInput,
  zCancelPaymentCollectionIntentInput,
  zCloseVirtualAccountInput,
  zCreatePaymentCollectionIntentInput,
  zListPaymentCollectionIntentsInput,
  zListVirtualAccountsInput,
  zPaymentCollectionHookCreated,
  zPaymentCollectionHookInput,
  zPaymentCollectionHookStatus,
  zPaymentCollectionIntentView,
  zRequestLivePaymentLinkInput,
  zRequestLiveVirtualAccountInput,
  zVirtualAccountAssignmentView,
} from './payment-collection.ts';
import {
  zFinanceAdInvoicePostingStatusRequest,
  zFinanceAdInvoicePostingStatusResult,
} from './journal-voucher.ts';
import {
  zAccount,
  zBankAccountRule,
  zBankPartyRule,
  zCategorizationRule,
  zConnectorProbeResult,
  zDocumentDirection,
  zAccountCode,
  zId,
  zJournalEntry,
  zLocalDate,
  zVatPeriod,
  zVatLedgerTie,
  zVatOffsetCheck,
  zVatReport,
  zSalesNumberGaps,
  zInputVatCheckOutcome,
  zVatReturnMark,
  zAccountLedger,
  zFinancialStatements,
  zLedgerPeriod,
  zLedgerReport,
  zLegalEntityChoice,
  zPeriodLockInput,
  zPeriodLockState,
  zArchiveYear,
  zPeriodArchive,
  zYearArchive,
  zYearArchives,
  zPeriodUnlockInput,
  zBooksRegimeCancelInput,
  zBooksRegimeResult,
  zBooksRegimeSetInput,
  zBooksRegimeState,
  zVoucherType,
} from './schemas.ts';
import { zMonth, zJournalVoucherRequest, zPreparedJournalVoucher, zAdInvoicePostingRequest } from "./journal-voucher.ts";
import { zBankMultiMatch, zBankMultiMatchInput } from "./bank-multi-match.ts";
import { zMarketplaceVatRateSet, zMarketplaceVatRates, zMarketplaceVatRatesGet } from './marketplace-vat-rate.ts';
import { zFinanceWorkbenchSummary, zFinanceWorkbenchSummaryInput } from './finance-workbench.ts';
import { zForm01TndnInput, zForm01TndnReport } from './finance-form-01-tndn.ts';
import {
  zFctAssessmentView,
  zFctPeriodInput,
  zFctPeriodReport,
  zFctSuggestInput,
  zFctSuggestResult,
  zFctUpsertInput,
  zFctVoidInput,
  zFctVoidResult,
} from './finance-fct.ts';
import {
  zTaxCalendarBriefInput,
  zTaxCalendarBriefOut,
  zTaxCalendarHubInput,
  zTaxCalendarHubOut,
} from './finance-tax-calendar.ts';
import { zFinanceRecoveryVoidedListInput, zFinanceRecoveryVoidedListResult } from './finance-voucher-recovery.ts';
import { zCapitalizationGuardInput, zCapitalizationGuardReport } from './capitalization-guard.ts';
import {
  zStatementLineDrilldown,
  zStatementLineDrilldownInput,
  zStatementVarianceCommentaryInput,
  zStatementVarianceCommentaryOut,
} from './finance-statement-variance.ts';
import {
  zIntakeApproveBatchInput,
  zIntakeApproveBatchOutput,
  zIntakeBatch,
  zIntakeBatchCreateInput,
  zIntakeBatchDetail,
  zIntakeEfficiencySummary,
  zIntakeEfficiencySummaryInput,
  zIntakeItemAddInput,
  zIntakeItemAddOutput,
  zIntakeMovePeriodInput,
  zIntakeMovePeriodOutput,
  zIntakeReclassifyInput,
  zIntakeReclassifyOutput,
  zIntakeRule,
  zInvoiceAdjustmentMatchInput,
  zInvoiceAdjustmentMatchOutput,
} from './finance-intake.ts';
import { zBankReconciliationSummary, zBankReconciliationSummaryInput } from './finance-bank-reconciliation.ts';
import {
  zMarketplaceAuthorizeReturn,
  zMarketplaceAuthorizeStarted,
  zMarketplaceAutoConfirmResult,
  zMarketplaceAutoConfirmSet,
  zMarketplaceConnect,
  zMarketplaceConnection,
  zMarketplaceConnectionTestAnswer,
  zMarketplaceProviders,
  zMarketplacePushHookCreated,
  zMarketplacePushHookSet,
  zMarketplacePushHookStatus,
  zMarketplaceTestDraft,
  zPosConnectInput,
  zPosConnectionSummary,
  zPosDraftProposalInput,
  zPosDraftProposalResult,
  zPosProvider,
  zPosReconciliationPreview,
  zPosTestDraftResult,
} from './marketplace-connections.ts';
import {
  zMarketplaceStockAnomalyBriefInput,
  zMarketplaceStockAnomalyBriefResult,
  zMarketplaceStockListing,
  zMarketplaceStockListingListInput,
  zMarketplaceStockListingSaveInput,
  zMarketplaceStockListingSaveResult,
  zMarketplaceStockPreview,
  zMarketplaceStockPreviewInput,
  zMarketplaceStockPushBatchDetail,
  zMarketplaceStockPushBatchSummary,
  zMarketplaceStockPushListInput,
  zMarketplaceStockPushQueueInput,
  zMarketplaceStockPushQueued,
  zMarketplaceStockWritebackSetInput,
  zMarketplaceStockWritebackSetResult,
} from './marketplace-stock-writeback.ts';
import { zLyActionDraftInput, zLyActionDraftOutput } from './ly-ops.ts';
import {
  zCostingOverheadNoteAsk,
  zCostingOverheadNoteOut,
  zCostingOverheadPreviewInput,
  zCostingOverheadPreviewOut,
  zCostingOverheadProposeOut,
  zCostingProfitabilityInput,
  zCostingProfitabilityReport,
  zCostingProjectPnlInput,
  zCostingProjectPnlReport,
  zCostingTargetListInput,
  zCostingTargetListOutput,
  zCostingTargetSetInput,
  zCostingTargetSetOutput,
} from './finance-costing.ts';
import { zFinancePeriodicChecklist, zFinancePeriodicChecklistInput } from './finance-periodic-ops.ts';
import { zFinanceRiskControlSummary, zFinanceRiskControlSummaryInput } from './finance-risk-control.ts';
import {
  zMisaAmisConnect,
  zMisaAmisConnection,
  zMisaAmisDefaultItem,
  zMisaAmisStatus,
  zMisaAmisTestDraft,
  zMisaAmisUnitAlias,
  zMisaAmisUnitRow,
  zMisaAmisUnitsAsk,
} from './misa-amis-connections.ts';
import {
  zMisaAmisItemLookup,
  zMisaAmisItemLookupAsk,
  zMisaAmisItemLookupQueued,
  zMisaAmisItemLookupRequest,
} from './misa-amis-item-lookup.ts';
import {
  zMisaAmisMatchCheckQueued,
  zMisaAmisNameDecided,
  zMisaAmisNameDecision,
  zMisaAmisNameProposal,
  zMisaAmisNameProposalsAsk,
} from './misa-amis-match.ts';
import {
  zMisaAmisPushConfirm,
  zMisaAmisPushConfirmed,
  zMisaAmisPushListAsk,
  zMisaAmisPushResolveAsk,
  zMisaAmisPushRow,
} from './misa-amis-push.ts';
import {
  zMisaCheck,
  zMisaCheckAsk,
  zMisaCheckLine,
  zMisaCheckLineAsk,
} from './misa-check.ts';
import {
  zMisaAmisPreview,
  zMisaAmisBlockerNotes,
  zMisaAmisBlockerNotesAsk,
  zMisaAmisPreviewAsk,
} from './misa-amis-preview.ts';
import {
  zMarketplaceColumnsCheckAsk,
  zMarketplaceColumnsCheckQueued,
  zMarketplaceColumnsFile,
  zMarketplaceColumnsProposal,
  zMarketplaceColumnsProposalAsk,
  zMarketplaceColumnsStatus,
} from './marketplace-columns.ts';
import {
  zMarketplaceColumnProfile,
  zMarketplaceColumnProfileQuery,
  zMarketplaceColumnsConfirm,
  zMarketplaceColumnsConfirmed,
} from './marketplace-column-profile.ts';
import { zOriginalExplain, zOriginalExplainAsk, zOriginalRemedy } from './original-difference.ts';
import {
  zExportTemplate,
  zExportTemplateCreate,
  zExportTemplateDelete,
  zExportTemplateListInput,
  zExportTemplateListResult,
  zExportTemplateSuggestInput,
  zExportTemplateSuggestResult,
  zExportTemplateUpdate,
} from './finance-export-templates.ts';
import {
  zMisaCatalogClearInput,
  zMisaCatalogClearResult,
  zMisaCatalogGetInput,
  zMisaCatalogListInput,
  zMisaCatalogSlotSummary,
  zMisaCatalogSlotView,
  zMisaCatalogUploadAndSyncInput,
  zMisaCatalogUploadAndSyncResult,
} from './misa-master-catalog.ts';
import { zIntegrationProbeInput, zIntegrationProbeResult } from './finance-integration-probe.ts';
import {
  zMarketplaceBalance,
  zMarketplaceBalanceInput,
  zMarketplaceFacts,
  zMarketplaceFeeNotes,
  zMarketplaceFeeNotesAsk,
  zMarketplaceProposalNoteAsk,
  zMarketplaceProposalNote,
  zMarketplaceLine,
  zMarketplaceLineAsk,
  zMarketplaceWorklist,
} from './marketplace-balance.ts';
import {
  zMarketplaceAssign,
  zMarketplaceConfirmResult,
  zMarketplaceReturnDecide,
  zMarketplaceReturnDecided,
  zMarketplaceIncomeConfirmResult,
  zMarketplaceIncomePreview,
  zMarketplaceIncomeStaged,
  zMarketplaceOrder,
  zMarketplaceOrdersInput,
  zMarketplacePreview,
  zMarketplaceStaged,
  zMarketplaceSuggested,
  zMarketplaceSuggestInput,
  zMarketplaceUnassign,
  zMarketplaceUnassignedInput,
  zMarketplaceUnassignedLine,
} from './marketplace.ts';
import {
  zStockAliasTeach,
  zStockAlias,
  zStockAliasListInput,
  zStockAssign,
  zStockCard,
  zStockCardInput,
  zStockCloseCheck,
  zStockCloseEmptyResult,
  zStockCloseRequest,
  zStockCostingExplainInput,
  zStockCostingExplainResult,
  zStockCostingGet,
  zStockCostingSet,
  zStockCostingView,
  zStockCount,
  zStockCountCreate,
  zStockCountIdInput,
  zStockCountListInput,
  zStockCountPreviewInput,
  zStockCountPreviewRow,
  zStockExpiryAlertInput,
  zStockExpiryAlertResult,
  zStockItem,
  zStockItemInput,
  zStockItemListInput,
  zStockLot,
  zStockLotExpiringInput,
  zStockLotExpiringResult,
  zStockLotFefoPlan,
  zStockLotFefoPlanInput,
  zStockLotListInput,
  zStockLotSaveInput,
  zStockLowInput,
  zStockLowItem,
  zStockMove,
  zStockMoveRecord,
  zStockMoveReturn,
  zStockMoveReverse,
  zStockOpeningCheck,
  zStockOpeningCheckInput,
  zStockOpeningRecordInput,
  zStockOpeningRecordResult,
  zStockPeriod,
  zStockPeriodsInput,
  zStockReorderAsk,
  zStockReorderDraft,
  zStockReportInput,
  zStockReportRow,
  zStockSetting,
  zStockSettingSet,
  zStockSuggested,
  zStockSuggestInput,
  zStockSurplusNote,
  zStockSurplusNoteInput,
  zStockUnassignedInput,
  zStockUnassignedLine,
  zStockTransfer,
  zStockTransferCreateInput,
  zStockTransferIdInput,
  zStockTransferListInput,
  zStockTransferReverseInput,
  zStockTransferSuggestInput,
  zStockTransferSuggestResult,
  zStockWarehouseListInput,
  zStockWarehouseListResult,
  zStockWarehouseSave,
  zStockWarehouseSetActive,
  zStockWarehouseSetDefault,
} from './stock.ts';
import {
  zSupplierBankAccount,
  zSupplierBankAccountAdd,
  zSupplierBankAccountErase,
  zSupplierBankAccountErased,
  zSupplierBankAccountList,
  zSupplierBankAccountListInput,
  zSupplierBankAccountReplace,
  zSupplierBankAccountRetire,
} from './supplier-bank.ts';
import {
  zBankSupplierMatch,
  zBankSupplierMatches,
  zBankSupplierMatchesInput,
  zSupplierPayableLine,
  zSupplierPayableLineAsk,
  zSupplierPayableList,
  zSupplierPayment,
  zSupplierPaymentCancel,
  zSupplierPaymentConfirm,
  zSupplierPaymentList,
  zSupplierPaymentListInput,
  zSupplierPaymentVietQr,
  zSupplierPaymentVietQrHandover,
  zSupplierPaymentVietQrHandoverResult,
  zSupplierPaymentVietQrQuery,
} from './supplier-payment.ts';
import {
  zEInvoiceNotice,
  zEInvoiceNoticeList,
  zEInvoiceNoticeListInput,
  zEInvoiceNoticeOpen,
  zEInvoiceNoticeSend,
  zEInvoiceNoticeSendResult,
  zEInvoiceNoticeStep,
} from './einvoice-notice.ts';
import {
  zEInvoiceConnect,
  zEInvoiceConnection,
  zEInvoiceConnectionTested,
  zEInvoiceCorrectionOptions,
  zEInvoiceCorrectionRateExplained,
  zEInvoiceCorrectionRateInput,
  zEInvoiceReasonInput,
  zEInvoiceReasonSuggested,
  zEInvoiceDraft,
  zEInvoiceDraftCheck,
  zEInvoiceDraftCheckInput,
  zEInvoiceDraftSave,
  zEInvoiceDraftSummary,
  zEInvoiceIssueView,
  zEInvoicePrevious,
  zEInvoicePreviousInput,
  zEInvoiceProviderInfo,
  zEInvoiceSeries,
  zEInvoiceSeriesSetDefault,
  zEInvoiceSeriesSync,
  zEInvoiceSeriesSynced,
  zEInvoiceStartCorrection,
  zEInvoiceStatus,
  zEInvoiceSuggested,
  zEInvoiceSuggestInput,
  zEInvoiceTestDraft,
} from './einvoice.ts';
import {
  zRecurringSalesBriefExplanation,
  zRecurringSalesInvoice,
  zRecurringSalesInvoiceCreateInput,
  zRecurringSalesInvoiceDeleteInput,
  zRecurringSalesInvoiceDetail,
  zRecurringSalesInvoiceGenerateForMonthInput,
  zRecurringSalesInvoiceGenerateForMonthResult,
  zRecurringSalesInvoiceGetInput,
  zRecurringSalesInvoiceList,
  zRecurringSalesInvoiceListInput,
  zRecurringSalesInvoiceRunPeriodInput,
  zRecurringSalesInvoiceRunResult,
  zRecurringSalesInvoiceSetStatusInput,
  zRecurringSalesInvoiceSummary,
  zRecurringSalesInvoiceSummaryInput,
  zRecurringSalesInvoiceUpdateInput,
} from './finance-recurring-sales.ts';
import {
  zCollectionSetting,
  zCustomerCollection,
  zCustomerCollectionList,
  zCustomerCollectionSet,
  zPaymentReminderDraft,
  zPaymentReminderList,
  zPaymentReminderSend,
  zPaymentReminderSent,
  zPaymentReminderWording,
  zPaymentReminderWordingAsk,
  zReminderStage,
} from './payment-reminder.ts';
import { zVatLateExplainAsk, zVatLateExplanation } from './vat-late.ts';
import { zVatWorkingExplainAsk, zVatWorkingExplanation } from './vat-working.ts';
import {
  zCashForecast,
  zCashForecastExplanation,
  zCashForecastImportColumnsAsk,
  zCashForecastImportColumnsProposal,
  zCashForecastItemRemove,
  zCashForecastItems,
  zCashForecastItemSaved,
  zCashForecastItemSet,
  zFinanceCashForecastExplainAsk,
  zFinanceCashForecastInput,
} from './finance-cash-forecast.ts';
import { zAskBooksAnswer, zFinanceAskBooksInput } from './finance-ask-books.ts';
import {
  zCashBasisPnl,
  zCashBasisPnlInput,
  zFinanceOverview,
  zFinanceOverviewExplainAsk,
  zFinanceOverviewInput,
  zOverviewExplanation,
} from './finance-overview.ts';
import { zFinanceHomeMoney, zFinanceHomeMoneyInput } from './finance-home-money.ts';
import {
  zFinanceMonthCloseExplainAsk,
  zFinanceMonthCloseInput,
  zMonthClose,
  zMonthCloseNote,
} from './finance-month-close.ts';
import {
  zCustomsParseAsk,
  zCustomsParseOut,
  zCustomsReconcileAsk,
  zCustomsReconcileOut,
  zCustomsStageProposalAsk,
  zCustomsStageProposalOut,
  zCustomsXmlPreviewAsk,
  zCustomsXmlPreviewOut,
} from './finance-customs.ts';
import {
  zEtaxReceiptMatchPreviewAsk,
  zEtaxReceiptMatchPreviewOut,
  zHtkkDraftCit03Ask,
  zHtkkDraftCnkdAsk,
  zHtkkDraftXmlOut,
} from './finance-htkk-draft.ts';
import {
  zFinanceMonthEndSummaryAsk,
  zFinanceMonthEndSummaryOut,
  zManagerialPnlAsk,
  zManagerialPnlOut,
  zTaxFilingReceiptDownloadAsk,
  zTaxFilingReceiptDownloadOut,
  zTaxFilingReceiptListAsk,
  zTaxFilingReceiptListOut,
  zTaxFilingReceiptParseAsk,
  zTaxFilingReceiptParseOut,
  zTaxFilingReceiptRecordAsk,
  zTaxFilingReceiptRecordOut,
  zTaxRiskAuditAsk,
  zTaxRiskAuditOut,
  zSupplierRiskScanAsk,
  zSupplierRiskScanOut,
  zSupplierRiskSummaryAsk,
  zSupplierRiskSummaryOut,
  zTaxRiskExplanationHistoryAsk,
  zTaxRiskExplanationHistoryOut,
  zTaxRiskExplanationDraftAsk,
  zTaxRiskExplanationDraftOut,
  zTaxRiskExplanationRecordAsk,
  zTaxRiskExplanationRecordOut,
  zOwnerTaxBriefAsk,
  zOwnerTaxBriefOut,
  zOwnerTaxBriefNoteAsk,
  zOwnerTaxBriefNoteOut,
  zOwnerTaxBriefConfirmAsk,
  zOwnerTaxBriefConfirmOut,
  zCarryForwardListAsk,
  zCarryForwardListOut,
  zCarryForwardResolveAsk,
  zCarryForwardResolveOut,
} from './finance-month-end.ts';
import {
  zCitEvidenceChecklistAsk,
  zCitEvidenceChecklistOut,
  zCitEvidenceSummaryAsk,
  zCitEvidenceSummaryOut,
} from './finance-cit-evidence.ts';
import {
  zTbSupportingRollForwardAsk,
  zTbSupportingRollForwardOut,
  zTaxAuditDossierAsk,
  zTaxAuditDossierExportAsk,
  zTaxAuditDossierExportOut,
  zTaxAuditDossierPreviewOut,
  zTaxAuditDossierReadinessAsk,
  zTaxAuditDossierReadinessOut,
} from './finance-tax-audit-dossier.ts';
import {
  zFinanceWorkingCapitalAsk,
  zFinanceWorkingCapitalCommentaryAsk,
  zFinanceWorkingCapitalCommentaryOut,
  zFinanceWorkingCapitalOut,
} from './finance-working-capital.ts';
import {
  zFinanceInventoryHealthAsk,
  zFinanceInventoryHealthCommentaryAsk,
  zFinanceInventoryHealthCommentaryOut,
  zFinanceInventoryHealthOut,
} from './finance-inventory-health.ts';
import {
  zFinanceYearEndExplainAsk,
  zFinanceYearEndInput,
  zYearEnd,
  zYearEndNote,
} from './finance-year-end.ts';
import { zBadDebtProvision, zBadDebtProvisionInput } from './finance-bad-debt-provision.ts';
import { zFxRevaluation, zFxRevaluationInput } from './finance-fx-revaluation.ts';
import { zFxRatesHubReferenceInput, zFxRatesHubReferenceResult } from './finance-fx-rates.ts';
import {
  zExpenseVarianceExplanation,
  zFinanceExpenseVariance,
  zFinanceExpenseVarianceExplainAsk,
  zFinanceExpenseVarianceInput,
} from './finance-expense-variance.ts';
import {
  zBudgetAlertExplanation,
  zFinanceExpenseBudgetResetDefaultsInput,
  zFinanceExpenseBudgetResetDefaultsResult,
  zFinanceExpenseBudgetSaved,
  zFinanceExpenseBudgetSetInput,
  zFinanceExpenseBudgets,
  zFinanceExpenseBudgetsExplainAsk,
  zFinanceExpenseBudgetsGetInput,
  zFinanceExpenseBudgetsRollup,
  zFinanceExpenseBudgetsRollupInput,
  zFinanceRecurringExpenseGenerateDraftsInput,
  zFinanceRecurringExpenseGenerateDraftsResult,
  zFinanceRecurringExpenseTemplateRemoveInput,
  zFinanceRecurringExpenseTemplateRemoved,
  zFinanceRecurringExpenseTemplateSaved,
  zFinanceRecurringExpenseTemplateSetInput,
  zFinanceRecurringExpenseTemplatesList,
  zFinanceRecurringExpenseTemplatesListInput,
} from './finance-expense-budgets.ts';
import {
  zFinanceUnusualEntries,
  zFinanceUnusualEntriesExplainAsk,
  zFinanceUnusualEntriesInput,
  zFinanceUnusualEntryReviewInput,
  zFinanceUnusualEntryReviewOutput,
  zUnusualEntriesExplanation,
} from './finance-unusual-entries.ts';
import {
  zBankFeeSettlementCandidates,
  zBankFeeSettlementCandidatesInput,
  zBankMatchWithFeeInput,
  zBankMatchWithFeeResult,
} from './finance-bank-fee-settlement.ts';
import {
  zFinanceQuarterSummary,
  zFinanceQuarterSummaryExplainAsk,
  zFinanceQuarterSummaryInput,
  zQuarterSummaryExplanation,
} from './finance-quarter-summary.ts';
import { zReceivableReview, zReceivableReviewInput } from './receivable-review.ts';
import {
  zAdvanceSettleCandidates,
  zAdvanceSettleCandidatesInput,
  zAdvanceSettleProposal,
  zAdvanceSettleProposeInput,
  zAdvanceSettlePrepareInput,
  zStaffAdvances,
  zStaffAdvancesInput,
} from './staff-advances.ts';
import { zDebtOffsetCandidatesInput, zDebtOffsetCandidates, zDebtOffsetProposeInput } from './finance-debt-offset.ts';
import { zCitEstimateExplanation, zCitYearInputSaved, zCitYearInputSet, zFinanceCitEstimate, zFinanceCitEstimateExplainAsk, zFinanceCitEstimateInput } from './finance-cit-estimate.ts';
import { zCashCountWorksheet, zCashCountWorksheetInput } from './cash-count.ts';
import { zCashVoucherPage, zCashVoucherPrintView, zOpenForeignInvoice, zVoucherCursor } from './cash-voucher.ts';
import { zFinanceVoucherPrintPayloadInput, zFinanceVoucherPrintPayloadResult } from './finance-voucher-print.ts';
import {
  zDepreciationPreflightInput,
  zDepreciationPreflightReport,
  zFixedAsset,
  zFixedAssetCreate,
  zFixedAssetEnd,
  zFixedAssetEndResult,
  zFixedAssetOpeningCheck,
  zUnregisteredAssets,
} from './fixed-asset.ts';
import { zCashFlowMethod, zStatementsHtkkCheck, zStatementsHtkkExport, zStatementsHtkkYear } from './statements-htkk.ts';
import { zBookEntity } from './legal-entity.ts';
import {
  zEInvoiceDraftFromOrder,
  zOrderLineInvoiceStates,
  zOrderLineInvoiceStatesInput,
  zSalesOrderSettlement,
  zSalesOrderSettlementInput,
  zStockMoveFromOrderLine,
  zStockMoveFromOrderLineResult,
} from './finance-orders.ts';
import { zOpeningBalanceImport, zOpeningBalancePreview } from './opening-balance.ts';
import {
  zOpeningInvoiceCarryOverInput,
  zOpeningInvoiceCarryOverPreviewResult,
  zOpeningInvoiceCarryOverResult,
  zOpeningInvoiceList,
  zOpeningInvoiceListResult,
  zOpeningInvoiceReplace,
  zOpeningInvoiceReplaceResult,
} from './opening-invoice.ts';
import { zOpeningInvoiceDraftFromStatement, zOpeningInvoiceDraftFromStatementResult } from './opening-invoice-draft.ts';
import {
  MISSING_INVOICE_REMINDER_DAY_MAX,
  PORTAL_LIST_DIRECTIONS,
  zMissingInvoiceStatus,
  zPortalExportXlsxOutput,
  zPortalReconcileInput,
  zPortalReconciliation,
  zPortalThreeWayBriefInput,
  zPortalThreeWayBriefOut,
  zPortalThreeWayInput,
  zPortalThreeWayReconciliation,
} from './portal-list.ts';
import {
  zPortalCaptcha,
  zPortalListResult,
  zPortalLoginInput,
  zPortalSession,
  zPortalTestLoginInput,
  zPortalXmlResult,
} from './portal-sync.ts';
import {
  zHouseholdCnkd,
  zHouseholdCnkdGet,
  zHouseholdQtt,
  zHouseholdQttExpenseOverrideResult,
  zHouseholdQttExpenseOverrideSet,
  zHouseholdQttExplainAsk,
  zHouseholdQttExplanation,
  zHouseholdQttGet,
  zHouseholdProfileGet,
  zHouseholdS1a,
  zHouseholdS1aGet,
  zHouseholdS2a,
  zHouseholdS2aGet,
  zHouseholdS2b,
  zHouseholdS2bGet,
  zHouseholdS2c,
  zHouseholdS2cGet,
  zHouseholdS2d,
  zHouseholdS2dGet,
  zHouseholdS2e,
  zHouseholdS2eGet,
  zHouseholdProfileSet,
  zHouseholdProfileView,
  zHouseholdRules,
  zHouseholdRulesGet,
} from './household.ts';
import { zHouseholdTaxCalendar, zHouseholdTaxCalendarGet } from './household-calendar.ts';
import { zTt58ProfileGetInput, zTt58ProfileSetInput, zTt58ProfileView } from './tt58-profile.ts';
import {
  zTt58StatementsExportXlsxOutput,
  zTt58StatementsInput,
  zTt58StatementsView,
} from './tt58-statements.ts';
import {
  zTt58BookExportXlsxInput,
  zTt58BookExportXlsxOutput,
  zTt58BooksInput,
  zTt58BooksView,
} from './tt58-books.ts';
import {
  zBankAccountSuggestion,
  zBankBalanceCheck,
  zBankBalanceCheckInput,
  zBankAccountSuggestionAsk,
  zBankCandidatesLine,
  zBankCandidatesLineAsk,
  zBankAccountNumberSet,
  zBankAccountNumberView,
  zBankFeedAccountView,
  zBankFeedConnectTingee,
  zBankFeedConnectSepay,
  zBankFeedConnectWise,
  zBankFeedConnectStripe,
  zBankFeedPlaidLinkStart,
  zBankFeedPlaidLinkStartResult,
  zBankFeedPlaidLinkComplete,
  zBankFeedGocardlessInstitutions,
  zBankFeedGocardlessInstitution,
  zBankFeedGocardlessStart,
  zBankFeedGocardlessStartResult,
  zBankFeedGocardlessComplete,
  zBankFeedTestTingee,
  zBankFeedTestSepay,
  zBankFeedConnectionView,
  zBankFeedDisconnect,
  zBankFeedHookCreated,
  zBankFeedHookSet,
  zBankFeedHookStatus,
  zBankFeedMap,
  zBankImportPreview,
  zBankImportResult,
  zBankLinkVoucherInput,
  zBankLinkVoucherResult,
  zBankLinkableVouchers,
  zBankLineVoucher,
  zBankLines,
  zBankMatchGroups,
  zBankMatched,
  zBankOpenLines,
  zBankPayrollExplainAsk,
  zBankPayrollExplanation,
  zBankPayrollMatch,
  zBankPayrollMatches,
  zBankPayrollMatchesInput,
  zBankPlatformLines,
  zBankSignDepositExplainAsk,
  zBankSignDepositExplanation,
  zBankSignDepositMatch,
  zBankInternalTransferMatches,
  zBankInternalTransferMatchesInput,
  zBankSignDepositMatches,
  zBankSignDepositMatchesInput,
  zBankStatementImport,
  zBankStatementParsePdfInput,
  zBankStatementParsePdfResult,
  zBankFeedCurrency,
  zBankUnlinkVoucherInput,
  zBankUnlinkVoucherResult,
  zStatementLines,
} from './bank-statement.ts';
import { zMisaCode, zMisaGoodsCode } from './misa-goods.ts';

import {
  zDocumentRequestCreateInput,
  zDocumentRequestCreateResult,
  zDocumentRequestCancelInput,
  zDocumentRequestRemindInput,
  zDocumentRequestRemindResult,
  zDocumentRequestLinkRotateInput,
  zDocumentRequestLinkRotateResult,
  zDocumentRequestLinkRevokeInput,
  zDocumentRequestLinkRevokeResult,
  zDocumentRequestListInput,
  zDocumentRequestRow,
  zDocumentRequestByBankLinesInput,
  zDocumentRequestByBankLineRow,
  zDocumentRequestMatchCandidatesInput,
  zDocumentRequestMatchCandidatesResult,
  zDocumentRequestApproveMatchInput,
  zDocumentRequestApproveMatchResult,
} from './finance-document-request.ts';
import {
  zBalanceConfirmationCancelInput,
  zBalanceConfirmationCreateInput,
  zBalanceConfirmationCreateResult,
  zBalanceConfirmationGetInput,
  zBalanceConfirmationLinkRevokeInput,
  zBalanceConfirmationLinkRevokeResult,
  zBalanceConfirmationLinkRotateInput,
  zBalanceConfirmationLinkRotateResult,
  zBalanceConfirmationListInput,
  zBalanceConfirmationMarkSentInput,
  zBalanceConfirmationRow,
  zBalanceConfirmationTriageDisputeInput,
  zBalanceConfirmationTriageResult,
} from './finance-balance-confirmation.ts';

export const financeContractParts = {
  periodReview: {
    summary: oc.input(zPeriodReviewSummaryInput).output(zPeriodReviewSummaryOut),
    queryCreate: oc.input(zPeriodReviewQueryCreateInput).output(zPeriodReviewQueryRow),
    queryReply: oc.input(zPeriodReviewQueryReplyInput).output(zPeriodReviewQueryRow),
    queryResolve: oc.input(zPeriodReviewQueryResolveInput).output(zPeriodReviewQueryRow),
    signoffSet: oc.input(zPeriodReviewSignoffSetInput).output(zPeriodReviewSignoffView),
  },
  documentRequests: {
    create: oc.input(zDocumentRequestCreateInput).output(zDocumentRequestCreateResult),
    cancel: oc.input(zDocumentRequestCancelInput).output(z.object({ success: z.boolean() })),
    remind: oc.input(zDocumentRequestRemindInput).output(zDocumentRequestRemindResult),
    linkRotate: oc.input(zDocumentRequestLinkRotateInput).output(zDocumentRequestLinkRotateResult),
    linkRevoke: oc.input(zDocumentRequestLinkRevokeInput).output(zDocumentRequestLinkRevokeResult),
    list: oc.input(zDocumentRequestListInput).output(z.array(zDocumentRequestRow)),
    byBankLines: oc.input(zDocumentRequestByBankLinesInput).output(z.array(zDocumentRequestByBankLineRow)),
    matchCandidates: oc.input(zDocumentRequestMatchCandidatesInput).output(zDocumentRequestMatchCandidatesResult),
    approveMatch: oc.input(zDocumentRequestApproveMatchInput).output(zDocumentRequestApproveMatchResult),
  },
  balanceConfirmations: {
    create: oc.input(zBalanceConfirmationCreateInput).output(zBalanceConfirmationCreateResult),
    linkRotate: oc.input(zBalanceConfirmationLinkRotateInput).output(zBalanceConfirmationLinkRotateResult),
    linkRevoke: oc.input(zBalanceConfirmationLinkRevokeInput).output(zBalanceConfirmationLinkRevokeResult),
    cancel: oc.input(zBalanceConfirmationCancelInput).output(z.object({ success: z.boolean() })),
    markSent: oc.input(zBalanceConfirmationMarkSentInput).output(z.object({ success: z.boolean() })),
    triageDispute: oc.input(zBalanceConfirmationTriageDisputeInput).output(zBalanceConfirmationTriageResult),
    list: oc.input(zBalanceConfirmationListInput).output(z.array(zBalanceConfirmationRow)),
    get: oc.input(zBalanceConfirmationGetInput).output(zBalanceConfirmationRow),
  },
  adInvoicePosting: {
    postingStatus: oc.input(zFinanceAdInvoicePostingStatusRequest).output(zFinanceAdInvoicePostingStatusResult),
  },
  journalVoucher: {
    prepare: oc.input(zAdInvoicePostingRequest).output(zPreparedJournalVoucher),
  },
  journal: {
    // Newest first. limit (up to 1000) and before (the id of the last entry of the page shown) read the journal a page at a time (#8172); without a limit the newest 1000 come back, as before.
    list: oc
      .input(z.object({ from: zLocalDate.optional(), to: zLocalDate.optional(), legalEntityId: zId.optional(), limit: z.number().int().min(1).max(1000).optional(), before: zId.optional() }))
      .output(z.array(zJournalEntry)),
    // How many entries the same filters match, for "N of M" (#8172). JOURNAL_CURSOR_NOT_FOUND (404) when `before` names no entry of the org.
    count: oc.input(z.object({ from: zLocalDate.optional(), to: zLocalDate.optional(), legalEntityId: zId.optional() })).output(z.object({ total: z.number().int().nonnegative() })),
    // One entry, for example the one a reversal proposal names.
    get: oc.input(z.object({ id: zId })).output(zJournalEntry),
  },
  // Cash and bank vouchers (#327): the posted vouchers of a date range, newest first, VOUCHER_PAGE_SIZE at a time
  // (before: the last voucher of the page shown; more: older ones follow). A voucher is entered with inbox.request
  // (command finance.voucher.record) and posted when its proposal is approved.
  vouchers: {
    list: oc
      .input(
        z.object({
          from: zLocalDate.optional(),
          to: zLocalDate.optional(),
          type: zVoucherType.optional(),
          partyId: zId.optional(),
          before: zVoucherCursor.optional(),
          legalEntityId: zId.optional(),
        }),
      )
      .output(zCashVoucherPage),
    // One posted voucher by its id, for its print view (#6814): null when there is none or the caller may not read its legal entity. The entry's lines are read with journal.get.
    get: oc.input(z.object({ id: zId })).output(zCashVoucherPrintView.nullable()),
    printPayload: oc.input(zFinanceVoucherPrintPayloadInput).output(zFinanceVoucherPrintPayloadResult),
    // Open foreign-currency invoices for a party & direction (#963), available for settlement with FX gain/loss.
    openForeignInvoices: oc
      .input(z.object({ partyId: zId, direction: z.enum(['purchase', 'sale']), search: z.string().trim().max(50).optional(), legalEntityId: zId.optional() }))
      .output(z.array(zOpenForeignInvoice)),
    // What MISA's import will refuse or cut in one of the seven MISA SME voucher exports (#3848), found by code over the rows the file is built from, before the download. A read; the export is unchanged and never blocked.
    misaCheck: oc.input(zMisaCheckAsk).output(zMisaCheck),
    // The finance coworker's one line above that list (#3848 slice B): the check run again on the server and one metered sentence about its counts when there is a model. A read; it changes no voucher.
    misaCheckLine: oc.input(zMisaCheckLineAsk).output(zMisaCheckLine),
    // What would be sent to MISA AMIS Kế toán for a period and a voucher kind (#3901): the vouchers as the push would write them, with the blockers that keep one from being sent. A read; nothing is sent.
    misaAmisPreview: oc.input(zMisaAmisPreviewAsk).output(zMisaAmisPreview),
    // The accounting coworker's note on each kind of blocker on the AMIS preview (#3904): a read that runs the preview again on the server; the list decides, the notes only explain it.
    misaAmisBlockerNotes: oc.input(zMisaAmisBlockerNotesAsk).output(zMisaAmisBlockerNotes),
    // A person confirms a previewed batch for MISA AMIS (#3902, S3b): the requests are queued and the worker sends them. Owner or admin, never an agent. MISA_AMIS_PUSH_DISABLED (404) while the deployment has not
    // switched the push on, MISA_AMIS_NOT_TESTED, CHANNEL_NOT_ACTIVE, MISA_AMIS_CONNECTION_NOT_FOUND (404), MISA_AMIS_ENTITY_MISMATCH, MISA_AMIS_PUSH_TOO_MANY, MISA_AMIS_PUSH_EMPTY (422), MISA_AMIS_PUSH_BLOCKED and
    // MISA_AMIS_PUSH_STALE (409: the data changed since the preview; nothing is queued), MISA_AMIS_CHECK_REQUIRED (409: no check of this batch against the catalogue in the last 15 minutes, #4124), FORBIDDEN (403).
    misaAmisPush: oc.input(zMisaAmisPushConfirm).output(zMisaAmisPushConfirmed),
  },
  // Opening balances from Excel (#320), owners and admins. preview checks a trial balance read from the template and
  // writes nothing; post checks it again and posts it as the org's one opening entry (R3: fresh MFA). A retry with the
  // same idempotencyKey returns the first result. To replace an opening entry, reverse it first.
  openingBalance: {
    preview: oc.input(zOpeningBalanceImport).output(zOpeningBalancePreview),
    post: oc
      .input(zOpeningBalanceImport.extend({ idempotencyKey: zId }))
      .output(z.object({ journalEntryId: zId, lines: z.number().int().positive(), invoices: z.number().int().nonnegative() })),
  },
  // The open invoices behind the opening balance of a customer (131) or supplier (331) (#6898), so they age like any other open invoice. list: every member who reads the books; replace (R2, owners and
  // admins, humans only, audited) swaps the whole breakdown of one party's opening line, an empty list clears it. Errors: OPENING_INVOICE_NO_OPENING_ENTRY (409), OPENING_INVOICE_NO_OPENING_LINE (404),
  // OPENING_INVOICE_EXCEEDS_LINE, OPENING_INVOICE_ISSUE_AFTER_OPENING, OPENING_INVOICE_DUPLICATE_NUMBER, OPENING_INVOICE_DUE_BEFORE_ISSUE, OPENING_INVOICE_AMOUNT_INVALID (422).
  openingInvoice: {
    list: oc.input(zOpeningInvoiceList).output(zOpeningInvoiceListResult),
    replace: oc.input(zOpeningInvoiceReplace).output(zOpeningInvoiceReplaceResult),
    draftFromStatement: oc.input(zOpeningInvoiceDraftFromStatement).output(zOpeningInvoiceDraftFromStatementResult),
    carryOverPreview: oc.input(zOpeningInvoiceCarryOverInput).output(zOpeningInvoiceCarryOverPreviewResult),
    carryOver: oc.input(zOpeningInvoiceCarryOverInput).output(zOpeningInvoiceCarryOverResult),
  },
  // The org's chart: the TT133 accounts and its own sub-accounts (#319), inactive ones included (pickers hide them).
  accounts: {
    list: oc.input(z.object({ legalEntityId: zId.optional(), date: zLocalDate.optional() }).optional()).output(z.array(zAccount)),
    // Owners and admins (R1): a sub-account under a TT133 account or a digit sub-account (11211, 1121.VCB).
    create: oc
      .input(z.object({ parentCode: zAccountCode, code: zAccountCode, name: z.string().trim().min(1).max(200) }))
      .output(z.object({ id: zId, code: zAccountCode })),
    // Owners and admins (R1): renames, deactivates or reactivates a sub-account. TT133 accounts are read-only; an
    // account stays active while it is a vendor's default or has active sub-accounts.
    update: oc
      .input(z.object({ code: zAccountCode, name: z.string().trim().min(1).max(200).optional(), active: z.boolean().optional() }))
      .output(z.object({ code: zAccountCode, name: z.string(), active: z.boolean() })),
  },
  // The org's MISA SME item and warehouse codes per stock account (#1398), for the goods purchase export
  // (GET /api/export/misa/goods-purchases.xlsx). Every member lists them; owners and admins (R1, audited) set one
  // account's codes (NOT_STOCK_ACCOUNT, UNKNOWN_ACCOUNT: 422) and remove them, so the account falls back to its
  // parent's codes or the defaults.
  misaGoodsCodes: {
    list: oc.output(z.array(zMisaGoodsCode)),
    set: oc.input(z.object({ accountCode: zAccountCode, itemCode: zMisaCode, warehouseCode: zMisaCode.nullable() })).output(zMisaGoodsCode),
    remove: oc.input(z.object({ accountCode: zAccountCode })).output(z.object({ removed: z.boolean() })),
  },
  // Learned account rules (#1399, #1452), shown in Settings. list: every role, newest first (at most 500). create:
  // owners and admins (R1), a keyword rule for purchases or sales, for every counterparty or for one; RULE_TEXT_TOO_SHORT
  // (422) when fewer than two letters or digits are left once normalized, RULE_EXISTS (409) for the same direction,
  // keyword and counterparty, REVENUE_ACCOUNT_ON_PURCHASE / NOT_REVENUE_ACCOUNT (422) when the account mismatches direction.
  // remove: owners and admins (R1), any rule, learned or added; RULE_NOT_FOUND (404). Approving a purchase or sales
  // invoice writes the rules learned from it.
  // The learned rules that point a bank line's text at a party (#2402): list (every role) and remove (owners and admins,
  // R1, audited; RULE_NOT_FOUND 404). Approving the voucher of a bank line whose party a person chose writes the rule.
  bankPartyRules: {
    list: oc.input(zLegalEntityChoice.optional()).output(z.array(zBankPartyRule)),
    remove: oc.input(z.object({ id: zId })).output(z.object({ id: zId })),
  },
  // The learned rules that point a bank line's words with no party at a chart account (#5427): list (every role) and
  // remove (owners and admins, R1, audited; RULE_NOT_FOUND 404). Approving a voucher from a bank line with no party
  // writes the rule.
  bankAccountRules: {
    list: oc.input(zLegalEntityChoice.optional()).output(z.array(zBankAccountRule)),
    remove: oc.input(z.object({ id: zId })).output(z.object({ id: zId })),
  },
  // Customer payment reminders (#2488, "nhắc thu nợ"). list (every role): the customers with a sales invoice past its due date and an amount
  // left, in the entity the caller names or sees, longest overdue first. draft (every role): one customer's overdue invoices as the books
  // stand, the fixed words for its notice level and the bank accounts it may ask to be paid into; NOTHING_OVERDUE (409). send (owners,
  // admins, members; R2, a mail): queues the reminder the person approved, its facts rebuilt from the books; STALE_REMINDER (409) when the
  // level or total moved since the draft, CUSTOMER_EMAIL_REQUIRED (409), ALREADY_REMINDED (409) for a second one of the level within three days
  // unless confirm is true, PAY_TO_NOT_FOUND (422).
  // The household business kind (#2517, plan stock-and-marketplaces.md 8.5): the profile of a legal entity of kind household and the law as dated data. Every role reads;
  // owners and admins set a new row from a date (R1, audited). A row of the law that is still `commentary` is marked so in the answer.
  household: {
    profile: oc.input(zHouseholdProfileGet).output(zHouseholdProfileView),
    profileSet: oc.input(zHouseholdProfileSet).output(zHouseholdProfileView),
    rules: oc.input(zHouseholdRulesGet.optional()).output(zHouseholdRules),
    // S1a-HKD, the sales listing of a household of group 1, from the ledger's account 511; refused for an entity whose profile does not require it.
    s1a: oc.input(zHouseholdS1aGet).output(zHouseholdS1a),
    // The 01/CNKD return worksheet of a household that pays by a percentage of revenue, one quarter (#2518); a worksheet, never filed by Ludy.
    cnkd: oc.input(zHouseholdCnkdGet).output(zHouseholdCnkd),
    // The declarations a household owes for a year and their due dates, from its profile and the year's revenue (#6784); a calendar, never a filing.
    taxCalendar: oc.input(zHouseholdTaxCalendarGet).output(zHouseholdTaxCalendar),
    qtt: oc.input(zHouseholdQttGet).output(zHouseholdQtt),
    qttExpenseOverride: oc.input(zHouseholdQttExpenseOverrideSet).output(zHouseholdQttExpenseOverrideResult),
    qttExplain: oc.input(zHouseholdQttExplainAsk).output(zHouseholdQttExplanation),
    // S2a-HKD, the revenue book of a household that pays a percentage of revenue: S1a split by business line, with VAT and PIT per line (#2517 slice 2a); labelled provisional while its rows are unconfirmed.
    s2a: oc.input(zHouseholdS2aGet).output(zHouseholdS2a),
    // S2b-HKD, the revenue book of a household that pays PIT on income: the S2a split by business line with the VAT per line and no PIT column, labelled provisional while its rows are `commentary` (#2517 slice 2c).
    s2b: oc.input(zHouseholdS2bGet).output(zHouseholdS2b),
    // S2c-HKD, the revenue and expense detail of a household that pays PIT on income: expenses by the dated account-to-group map, unmapped ones apart (#2517 slice 2b); labelled provisional while its rows are unconfirmed.
    s2c: oc.input(zHouseholdS2cGet).output(zHouseholdS2c),
    // S2d-HKD, the goods book of a household that pays PIT on income: per item the quantity and value in, out and on hand for one month, from the stock data of #2513 (#2517 slice 2d); the cost is provisional until the month is closed.
    s2d: oc.input(zHouseholdS2dGet).output(zHouseholdS2d),
    // S2e-HKD, the cash and bank book of a household that pays PIT on income: per account of 111 and 112 the opening balance, the lines and the closing balance (#2517 slice 2e); labelled provisional while its layout row is unconfirmed.
    s2e: oc.input(zHouseholdS2eGet).output(zHouseholdS2e),
  },
  // A supplier's bank accounts and the history of their changes (#3113 S1). Owners and admins only; a change needs a fresh second factor (STEP_UP_REQUIRED otherwise). The full number is sealed
  // and never returned: an account is its bank and its last four digits. SUPPLIER_NOT_FOUND, SUPPLIER_BANK_ACCOUNT_NOT_FOUND (404), SUPPLIER_BANK_NUMBER_INVALID (422),
  // SUPPLIER_BANK_ACCOUNT_EXISTS, SUPPLIER_BANK_ACCOUNT_NOT_ACTIVE, SUPPLIER_BANK_ACCOUNT_SAME (409).
  supplierBank: {
    list: oc.input(zSupplierBankAccountListInput).output(zSupplierBankAccountList),
    add: oc.input(zSupplierBankAccountAdd).output(zSupplierBankAccount),
    replace: oc.input(zSupplierBankAccountReplace).output(zSupplierBankAccount),
    retire: oc.input(zSupplierBankAccountRetire).output(zSupplierBankAccount),
    // The supplier's key is shredded, so the sealed number and holder can never be opened again: owners only.
    erase: oc.input(zSupplierBankAccountErase).output(zSupplierBankAccountErased),
  },
  // The payments to a supplier approved in Ludy (#3113 S2). Owners and admins only; the request for approval is a proposal (kernel.proposal.request with command finance.supplier_payment.record and
  // `purchaseDocumentId`). Marking that the supplier confirmed the account needs a fresh second factor (STEP_UP_REQUIRED otherwise). SUPPLIER_PAYMENT_NOT_FOUND, SUPPLIER_PAYMENT_INVOICE_NOT_FOUND (404),
  // SUPPLIER_PAYMENT_NO_ACCOUNT, SUPPLIER_PAYMENT_ACCOUNT_AMBIGUOUS, SUPPLIER_PAYMENT_EXISTS, SUPPLIER_PAYMENT_PENDING, SUPPLIER_PAYMENT_CHANGED, SUPPLIER_PAYMENT_NOT_APPROVED,
  // SUPPLIER_PAYMENT_ALREADY_CONFIRMED (409).
  supplierPayment: {
    list: oc.input(zSupplierPaymentListInput).output(zSupplierPaymentList),
    // The received invoices that can be asked for payment (#3113 S4b), oldest first.
    payable: oc.input(z.strictObject({})).output(zSupplierPayableList),
    // The finance coworker's one line above that list (#3113 S4c): the facts by code, and one metered sentence when there is a model. A read; it asks for no payment.
    payableLine: oc.input(zSupplierPayableLineAsk).output(zSupplierPayableLine),
    confirmAccount: oc.input(zSupplierPaymentConfirm).output(zSupplierPayment),
    cancel: oc.input(zSupplierPaymentCancel).output(zSupplierPayment),
    // MFA-gated VietQR scan-to-pay read for one approved VND supplier payment (#10711).
    vietqr: oc.input(zSupplierPaymentVietQrQuery).output(zSupplierPaymentVietQr),
    // Explicit MFA-gated hand-over confirmation after paying via VietQR (#10711); stamps export_count/first_exported_at for settlement matching and double-payment protection.
    confirmVietqrHandover: oc.input(zSupplierPaymentVietQrHandover).output(zSupplierPaymentVietQrHandoverResult),
  },
  disbursement: {
    limitGet: oc.input(z.strictObject({})).output(
      z.object({
        maxBatchAmountVnd: z.string(),
        maxDailyAmountVnd: z.string(),
        isCustom: z.boolean(),
        updatedAt: z.string().nullable(),
        dailySpentVnd: z.string(),
        systemCeilingBatchVnd: z.string(),
        systemCeilingDailyVnd: z.string(),
        liveEnabled: z.boolean(),
        sandboxEnabled: z.boolean(),
      }),
    ),
    limitUpdate: oc
      .input(z.strictObject({ maxBatchAmountVnd: z.string(), maxDailyAmountVnd: z.string() }))
      .output(z.object({ maxBatchAmountVnd: z.string(), maxDailyAmountVnd: z.string() })),
    batchList: oc.input(z.strictObject({ limit: z.number().int().min(1).max(100).default(50) }).optional()).output(
      z.array(
        z.object({
          id: zId,
          legalEntityId: zId,
          provider: z.enum(['disbursement_tingee', 'disbursement_sandbox']),
          proposalId: zId,
          approvedBy: zId.nullable(),
          totalAmount: z.string(),
          currency: z.literal('VND'),
          holdUntil: z.string().nullable(),
          status: z.enum(['queued', 'submitting', 'submitted', 'partial', 'succeeded', 'failed', 'ambiguous', 'cancelled']),
          createdAt: z.string(),
          updatedAt: z.string(),
          items: z.array(
            z.object({
              id: zId,
              supplierPaymentId: zId,
              purchaseDocumentId: zId,
              idempotencyKey: z.string(),
              amount: z.string(),
              status: z.enum(['queued', 'submitting', 'submitted', 'succeeded', 'failed', 'ambiguous', 'cancelled']),
              providerTxId: z.string().nullable(),
              providerCode: z.string().nullable(),
              settledAt: z.string().nullable(),
              voucherProposalId: zId.nullable(),
            }),
          ),
        }),
      ),
    ),
    batchPrepare: oc
      .input(
        z.strictObject({
          provider: z.enum(['disbursement_tingee', 'disbursement_sandbox']),
          supplierPaymentIds: z.array(zId).min(1).max(100),
        }),
      )
      .output(
        z.object({
          proposalId: zId,
        }),
      ),
    batchCancel: oc
      .input(z.strictObject({ batchId: zId, reason: z.string().trim().min(1).max(300) }))
      .output(z.object({ batchId: zId, status: z.literal('cancelled') })),
    itemResolveAmbiguous: oc
      .input(
        z.strictObject({
          itemId: zId,
          resolution: z.enum(['failed', 'succeeded']),
          reason: z.string().trim().min(1).max(300),
          confirmedAmountVnd: z.string().trim().min(1).max(32).optional(),
          providerTxId: z.string().trim().min(1).max(128).optional(),
          settledAt: z.string().trim().min(1).max(64).optional(),
        }),
      )
      .output(
        z.object({
          itemId: zId,
          batchId: zId,
          status: z.enum(['failed', 'succeeded']),
          batchStatus: z.enum(['queued', 'submitting', 'submitted', 'partial', 'succeeded', 'failed', 'ambiguous', 'cancelled']),
          voucherProposalId: zId.nullable(),
        }),
      ),
    connectionGet: oc
      .input(z.strictObject({}))
      .output(
        z
          .object({
            connectionId: zId,
            displayName: z.string(),
            externalAccountId: z.string(),
            connectedAt: z.string(),
            inFlightCount: z.number().int().nonnegative(),
          })
          .nullable(),
      ),
    connectTingee: oc
      .input(
        z.strictObject({
          clientId: z.string().trim().min(1).max(200),
          secretToken: z.string().trim().min(1).max(200),
          displayName: z.string().trim().min(1).max(200).optional(),
        }),
      )
      .output(z.object({ connectionId: zId })),
    disconnectTingee: oc
      .input(z.strictObject({ connectionId: zId }))
      .output(z.object({ connectionId: zId, status: z.literal('revoked') })),
    suggestBatch: oc
      .input(z.strictObject({ legalEntityId: zId.optional() }).optional())
      .output(
        z.object({
          legalEntityId: zId.nullable(),
          asOfDate: z.string(),
          maxBatchAmountVnd: z.string(),
          maxDailyAmountVnd: z.string(),
          dailySpentVnd: z.string(),
          remainingDailyVnd: z.string(),
          effectiveBatchCapVnd: z.string(),
          suggested: z.array(
            z.object({
              paymentId: zId,
              partyId: zId,
              supplierName: z.string(),
              purchaseDocumentId: zId,
              invoiceNumber: z.string(),
              invoiceDate: z.string(),
              dueDate: z.string().nullable(),
              daysUntilDue: z.number().int().nullable(),
              urgency: z.enum(['overdue', 'due_soon', 'upcoming', 'no_due_date']),
              amount: z.string(),
              currency: z.string(),
              bankName: z.string().nullable(),
              last4: z.string().nullable(),
            }),
          ),
          flagged: z.array(
            z.object({
              paymentId: zId,
              partyId: zId,
              supplierName: z.string(),
              purchaseDocumentId: zId,
              invoiceNumber: z.string(),
              invoiceDate: z.string(),
              dueDate: z.string().nullable(),
              daysUntilDue: z.number().int().nullable(),
              urgency: z.enum(['overdue', 'due_soon', 'upcoming', 'no_due_date']),
              amount: z.string(),
              currency: z.string(),
              bankName: z.string().nullable(),
              last4: z.string().nullable(),
              reasons: z.array(
                z.enum([
                  'HOLD_24H',
                  'CAP_EXCEEDED_BATCH',
                  'CAP_EXCEEDED_DAILY',
                  'DUPLICATE_INVOICE_RISK',
                  'DUPLICATE_AMOUNT_RISK',
                  'BANK_ACCOUNT_INACTIVE',
                  'ALREADY_IN_DISBURSEMENT',
                  'ALREADY_EXPORTED',
                  'NON_VND_CURRENCY',
                  'VOIDED_DOCUMENT',
                  'AMOUNT_MISMATCH',
                ]),
              ),
              payableAfter: z.string().nullable(),
            }),
          ),
          summary: z.object({
            totalCandidates: z.number().int(),
            suggestedCount: z.number().int(),
            suggestedTotalVnd: z.string(),
            flaggedCount: z.number().int(),
            flaggedTotalVnd: z.string(),
            overdueSuggestedCount: z.number().int(),
            dueSoonSuggestedCount: z.number().int(),
            heldCount: z.number().int(),
            capExceededCount: z.number().int(),
            duplicateRiskCount: z.number().int(),
            missingBankCount: z.number().int(),
            alreadyInDisbursementCount: z.number().int(),
          }),
        }),
      ),
  },
  paymentCollection: {
    createIntent: oc.input(zCreatePaymentCollectionIntentInput).output(zPaymentCollectionIntentView),
    requestLiveLink: oc.input(zRequestLivePaymentLinkInput).output(zPaymentCollectionIntentView),
    cancelIntent: oc.input(zCancelPaymentCollectionIntentInput).output(zPaymentCollectionIntentView),
    listIntents: oc.input(zListPaymentCollectionIntentsInput.optional()).output(z.array(zPaymentCollectionIntentView)),
    assignVa: oc.input(zAssignVirtualAccountInput).output(zVirtualAccountAssignmentView),
    requestLiveVa: oc.input(zRequestLiveVirtualAccountInput).output(zVirtualAccountAssignmentView),
    closeVa: oc.input(zCloseVirtualAccountInput).output(zVirtualAccountAssignmentView),
    listVas: oc.input(zListVirtualAccountsInput.optional()).output(z.array(zVirtualAccountAssignmentView)),
    hookStatus: oc.input(zPaymentCollectionHookInput).output(zPaymentCollectionHookStatus),
    rotateHook: oc.input(zPaymentCollectionHookInput).output(zPaymentCollectionHookCreated),
  },
  paymentReminders: {
    list: oc.input(z.object({ legalEntityId: zId.optional(), stage: zReminderStage.optional() }).optional()).output(zPaymentReminderList),
    draft: oc.input(z.object({ partyId: zId, legalEntityId: zId.optional(), stage: zReminderStage.optional() })).output(zPaymentReminderDraft),
    send: oc.input(zPaymentReminderSend).output(zPaymentReminderSent),
    // The finance coworker's wording of the lead-in and the closing (#2488, slice 2), read-only and stored nowhere: the model is told the notice level, the
    // language and the sender's name, never a fact of the books, and its text is refused when it holds a figure or a link. Any refusal leaves words null and the
    // screen on the fixed template words.
    wording: oc.input(zPaymentReminderWordingAsk).output(zPaymentReminderWording),
    // The org's terms and weekly switch (#2488, slice 3): get for every role, set for owners and admins (R1, audited). The terms date the invoices of every customer
    // that has none of its own; the weekly switch only adds a "Hôm nay cần bạn" item, it drafts and sends nothing.
    settings: {
      get: oc.output(zCollectionSetting),
      set: oc.input(zCollectionSetting).output(zCollectionSetting),
    },
    // One customer's own terms (null: the org's) and its pause (the last day with no reminder; null: not paused): list and get for every role, set for owners, admins and
    // members (R1, audited). The settings sit on the kept party of a duplicate group. PARTY_NOT_FOUND (404), PAUSE_DATE_INVALID and PAUSE_TOO_LONG (422).
    customer: {
      list: oc.output(zCustomerCollectionList),
      get: oc.input(z.object({ partyId: zId })).output(zCustomerCollection),
      set: oc.input(zCustomerCollectionSet).output(zCustomerCollection),
    },
  },
  // Sales e-invoice drafts and the series they are issued from (#2500, ADR-0044). Nothing issues an invoice and no provider is called: a draft is made, checked,
  // edited and deleted while it is a draft; the amounts are computed by the server from the lines. Every role reads; owners, admins and members write drafts;
  // owners and admins read a series from the provider (the offline sandbox, when EINVOICE_SANDBOX is on).
  einvoice: {
    status: oc.output(zEInvoiceStatus),
    series: {
      list: oc.output(z.array(zEInvoiceSeries)),
      // EINVOICE_DISABLED (404) when the sandbox is off; LEGAL_ENTITY_NOT_ALLOWED (403) for an entity the caller may not see.
      sync: oc.input(zEInvoiceSeriesSync).output(zEInvoiceSeriesSynced),
      // The entity's default series: owners and admins; EINVOICE_SERIES_NOT_FOUND (404).
      setDefault: oc.input(zEInvoiceSeriesSetDefault).output(z.object({ series: z.array(zEInvoiceSeries) })),
    },
    // The org's own account at a provider (#2501, ADR-0044 point 2). The credential is sealed in the kernel and never in an answer, a log or an audit row. Every member
    // reads the connections and their last test; owners and admins connect, test and disconnect.
    providers: oc.output(z.array(zEInvoiceProviderInfo)),
    connections: {
      list: oc.output(z.array(zEInvoiceConnection)),
      // EINVOICE_DISABLED (404) for a provider this deployment does not offer, EINVOICE_SIGNING_TOKEN (422) for a provider whose signature needs the seller's own token,
      // EINVOICE_FIELDS (422) when the fields are not the adapter's, EINVOICE_TAX_CODE_NEEDED and EINVOICE_TAX_CODE_MISMATCH (422), EINVOICE_CONNECTION_EXISTS (409),
      // FORBIDDEN (403) unless owner or admin.
      connect: oc.input(zEInvoiceConnect).output(z.object({ id: zId })),
      // Reads the provider's templates and series and records the state; the series it finds are added to the connection's entity. EINVOICE_PROVIDER_NOT_READY (503)
      // for a provider that is reached through the worker.
      test: oc.input(z.object({ id: zId })).output(zEInvoiceConnectionTested),
      // Stateless pre-save probe for an unsaved e-invoice draft connection (#8836, PROBE-2): owner/admin user-only, fixed origins, zero DB writes.
      testDraft: oc.input(zEInvoiceTestDraft).output(zConnectorProbeResult),
      disconnect: oc.input(z.object({ id: zId })).output(z.object({ removed: z.boolean() })),
    },
    drafts: {
      // The drafts of one legal entity, or of every entity the caller may see when none is named.
      list: oc.input(z.object({ legalEntityId: zId.optional() }).optional()).output(z.array(zEInvoiceDraftSummary)),
      // Keyset-paginated drafts list with LIMIT + 1 truncation detection (#8507).
      listPage: oc
        .input(
          z
            .object({
              legalEntityId: zId.optional(),
              before: z.object({ invoiceDate: zLocalDate, id: zId }).optional(),
              limit: z.number().int().positive().max(200).optional(),
            })
            .optional(),
        )
        .output(
          z.object({
            items: z.array(zEInvoiceDraftSummary),
            truncated: z.boolean(),
            nextCursor: z.object({ invoiceDate: zLocalDate, id: zId }).nullable(),
          }),
        ),
      get: oc.input(z.object({ draftId: zId })).output(zEInvoiceDraft),
      // The live check of the form as it stands: the computed lines, the totals and the issues, nothing stored.
      check: oc.input(zEInvoiceDraftCheckInput).output(zEInvoiceDraftCheck),
      // EINVOICE_DRAFT_NOT_FOUND (404), EINVOICE_NOT_DRAFT (409), EINVOICE_SERIES_NOT_FOUND (404), EINVOICE_SERIES_ENTITY (422), EINVOICE_ENTITY_FIXED (422),
      // EINVOICE_DRAFT_INVALID (422), PARTY_NOT_FOUND (404). A draft that fails a check is saved all the same, with its issues.
      save: oc.input(zEInvoiceDraftSave).output(zEInvoiceDraft),
      delete: oc.input(z.object({ draftId: zId })).output(z.object({ deleted: z.literal(true) })),
      // "Điều chỉnh" or "Thay thế" from an issued invoice (#2504): a correcting draft with a copy of the original's buyer and lines (the lines of an adjustment start empty, the difference per line is
      // typed with its sign). Owners, admins and members. It issues nothing: issuing is the same R3 approval as any invoice. See zEInvoiceStartCorrection for the refusals.
      startCorrection: oc.input(zEInvoiceStartCorrection).output(zEInvoiceDraft),
      // The reason codes a correction may carry (#2504); empty until Appendix XVII is entered. Owners, admins and members.
      correctionOptions: oc.input(z.object({})).output(zEInvoiceCorrectionOptions),
      // The VAT rate a correction proposes for the nature a person picked (#3709): the basis and the rate by code, the fixed reason and the Official Letter 2121/TCT-CS note, and the accounting
      // coworker's plain explanation when the model is on and the AI budget allows (`ai` says why not). Read only; the person confirms by starting the correction. Owners, admins and members.
      correctionRate: oc.input(zEInvoiceCorrectionRateInput).output(zEInvoiceCorrectionRateExplained),
      // The accounting coworker's proposal of the reason code of an adjusting or replacing invoice (#3690): a read that never stores; the code is one of the entered list, picked by number and checked in code,
      // and the person confirms by starting the correction (`ai` says why there is none). The note typed is never stored or logged. Owners, admins and members.
      suggestReason: oc.input(zEInvoiceReasonInput).output(zEInvoiceReasonSuggested),
      // An error only in the non-core content of an issued invoice (#2504, #3697): records it with the text that is right, sends the code-built buyer notice through Ludy's mail queue once a
      // person approves, or lets a person tick both steps manually (form 04/SS-HĐĐT stays filed outside Ludy). Owners, admins and members.
      noticeOpen: oc.input(zEInvoiceNoticeOpen).output(zEInvoiceNotice),
      noticeStep: oc.input(zEInvoiceNoticeStep).output(zEInvoiceNotice),
      noticeSend: oc.input(zEInvoiceNoticeSend).output(zEInvoiceNoticeSendResult),
      noticeList: oc.input(zEInvoiceNoticeListInput).output(zEInvoiceNoticeList),
      // The draft of a sales order (#2818, ADR-0050): the hand-off Engage's crm.salesOrders.handoff read, with the line numbers to invoice (none: every open item line); whole lines only. Owners, admins and members;
      // the idempotency key replays the same draft. ORDER_PAYLOAD_MISMATCH, ORDER_LINE_UNKNOWN, ORDER_LINE_NOT_INVOICEABLE, ORDER_LINE_DISCOUNTED, ORDER_TOO_MANY_LINES, EINVOICE_TOTAL_TOO_LARGE (422),
      // ORDER_LINE_ALREADY_INVOICED and ORDER_NOTHING_TO_INVOICE (409), LEGAL_ENTITY_NOT_ALLOWED (403). Nothing is issued: issuing needs finance's approval.
      fromOrder: oc.input(zEInvoiceDraftFromOrder.extend({ idempotencyKey: zId })).output(zEInvoiceDraft),
      // Which lines of these orders (1 to 50) a draft names, and whether it is issued (#3477): `draft` or `issued`, no other fact of the draft. Every role reads it, by the drafts' own row policy
      // (a member limited to some legal entities sees only the drafts of theirs). A line no draft names is not listed. The screen is a hint: ORDER_LINE_ALREADY_INVOICED stays the server's refusal.
      orderLines: oc.input(zOrderLineInvoiceStatesInput).output(zOrderLineInvoiceStates),
      // The request to issue a draft as the Inbox card shows it (#2502): the draft now, and whether it is still what was asked for. Owners, admins and members.
      issueRequest: oc.input(z.object({ proposalId: zId })).output(zEInvoiceIssueView),
      // The coworker's proposal for the form from a text a person typed (#2505): lines, the VAT rate the text states, and the buyer from the org's customers. Owners, admins and members. Read only;
      // the model is asked outside any transaction, and an answer with a figure or a rate the text or the date does not allow is refused (ai: refused).
      suggest: oc.input(zEInvoiceSuggestInput).output(zEInvoiceSuggested),
      // The previous issued invoice to a customer, to copy with no model (#2721): the buyer and the lines it held, each line marked with whether its VAT rate is still allowed on the date given.
      // `invoice: null` when the customer has none in the books the caller may see. Owners, admins and members.
      previousInvoice: oc.input(zEInvoicePreviousInput).output(zEInvoicePrevious),
    },
    // Recurring sales invoice schedules and idempotent draft generation (#10100, Wave 5C-A1; Refs #10099).
    // Generates unissued e-invoice drafts (source_kind = NULL) so accountants review and approve before issuing.
    recurringSales: {
      list: oc.input(zRecurringSalesInvoiceListInput.optional()).output(zRecurringSalesInvoiceList),
      get: oc.input(zRecurringSalesInvoiceGetInput).output(zRecurringSalesInvoiceDetail),
      summary: oc.input(zRecurringSalesInvoiceSummaryInput.optional()).output(zRecurringSalesInvoiceSummary),
      brief: oc
        .input(
          z
            .object({
              legalEntityId: zId.optional(),
              horizonDays: z.number().int().min(1).max(90).optional(),
              lang: z.enum(['vi', 'en']).optional(),
            })
            .optional(),
        )
        .output(zRecurringSalesBriefExplanation),
      create: oc.input(zRecurringSalesInvoiceCreateInput).output(zRecurringSalesInvoice),
      update: oc.input(zRecurringSalesInvoiceUpdateInput).output(zRecurringSalesInvoice),
      setStatus: oc.input(zRecurringSalesInvoiceSetStatusInput).output(zRecurringSalesInvoice),
      delete: oc.input(zRecurringSalesInvoiceDeleteInput).output(z.object({ deleted: z.literal(true) })),
      runPeriod: oc.input(zRecurringSalesInvoiceRunPeriodInput).output(zRecurringSalesInvoiceRunResult),
      generateForMonth: oc.input(zRecurringSalesInvoiceGenerateForMonthInput).output(zRecurringSalesInvoiceGenerateForMonthResult),
    },
  },
  // Marketplace order reports (#2515, ADR-0045): a Shopee, TikTok Shop or Lazada report read from a file waits, staged, for a member; nothing is stored as an order until the member confirms.
  // staged lists the reports waiting; preview says how one stands against the org's orders and stock items now; confirm stores the orders once and moves stock for the lines that name an
  // item (MARKETPLACE_NOT_STAGED, 409, when it was already decided or read again); reject skips it, storing nothing. orders lists the confirmed orders. No buyer data of any kind.
  // The originals (XML) that arrived after a proposal was posted (#2376): what each says differently from the posted document, worked out by code from the stored proposal, and the finance coworker's three sentences on it
  // when a model is on, within the AI budget. Read only: it stores nothing, posts nothing and has no action. Null for a proposal that is not posted or has no original.
  originals: {
    explain: oc.input(zOriginalExplainAsk).output(zOriginalExplain.nullable()),
    // What a person may do about an original that differs or is not verified (#2376 B2): reverse the posting, then read the original again, each step an existing command a person presses; the answer says which step is open
    // and, where it is not, why, in codes. Read only. Null for a proposal that is not posted, has no original that needs a look, or whose posting has no document.
    remedy: oc.input(z.strictObject({ proposalId: zId })).output(zOriginalRemedy.nullable()),
  },
  marketplace: {
    staged: oc.input(z.object({}).optional()).output(z.array(zMarketplaceStaged)),
    preview: oc.input(z.object({ fileId: zId })).output(zMarketplacePreview),
    confirm: oc.input(z.object({ fileId: zId, idempotencyKey: zId })).output(zMarketplaceConfirmResult),
    reject: oc.input(z.object({ fileId: zId, idempotencyKey: zId })).output(z.object({ fileId: zId })),
    orders: oc.input(zMarketplaceOrdersInput.optional()).output(z.array(zMarketplaceOrder)),
    // The order lines that move stock and name no item yet, newest first, and the assignment of one: the shipment (and the return) move stock through the item, once.
    // MARKETPLACE_LINE_ASSIGNED, MARKETPLACE_LINE_NOT_SHIPPED (409), MARKETPLACE_LINE_NOT_FOUND (404), STOCK_ITEM_ENTITY_MISMATCH (422), STOCK_ITEM_INACTIVE (409).
    unassigned: oc.input(zMarketplaceUnassignedInput.optional()).output(z.array(zMarketplaceUnassignedLine)),
    assign: oc.input(zMarketplaceAssign.extend({ idempotencyKey: zId })).output(z.object({ moves: z.number().int() })),
    // The coworker's proposal of the item for unassigned lines (#2686): a read that never stores; it sees the product name and the SKU text of each line and the entity's items, nothing else of the order. A person
    // fills the picker and assigns. Owners, admins and members.
    suggest: oc.input(zMarketplaceSuggestInput).output(zMarketplaceSuggested),
    // Takes a line back from its item: its stock comes back and it waits to be assigned again (#2633). MARKETPLACE_LINE_NOT_ASSIGNED (409) for a line that names no item, MARKETPLACE_LINE_CANCELLED (409) for one cancelled after it shipped (its stock came back by itself). forgot: whether the taught name of that SKU went too (only the one that put the line on its item).
    unassign: oc.input(zMarketplaceUnassign.extend({ idempotencyKey: zId })).output(z.object({ moves: z.number().int(), forgot: z.boolean() })),
    // The income reports (#2516): the platform's own statement of what it paid for the orders of a period, staged from a file until a member confirms. incomeStaged lists the reports waiting,
    // incomePreview says how one stands against the org's orders and settlements now and what blocks it (MARKETPLACE_INCOME_NOT_STAGED, 409, when it was already decided or read again), incomeConfirm
    // stores the settlement and its lines in one transaction (MARKETPLACE_INCOME_PERIOD_UNKNOWN, MARKETPLACE_INCOME_TOTAL_MISMATCH, MARKETPLACE_INCOME_UNKNOWN_ORDERS 422; MARKETPLACE_INCOME_OVERLAP,
    // MARKETPLACE_INCOME_REPEATED_LINES, MARKETPLACE_INCOME_BUSY 409), incomeReject skips it, storing nothing. No buyer data of any kind.
    incomeStaged: oc.input(z.object({}).optional()).output(z.array(zMarketplaceIncomeStaged)),
    incomePreview: oc.input(z.object({ fileId: zId })).output(zMarketplaceIncomePreview),
    incomeConfirm: oc.input(z.object({ fileId: zId, idempotencyKey: zId })).output(zMarketplaceIncomeConfirmResult),
    incomeReject: oc.input(z.object({ fileId: zId, idempotencyKey: zId })).output(z.object({ fileId: zId })),
    // The org's own seller account at a marketplace (#2519, ADR-0045 point 7): the adapters this deployment enabled and, for the platforms none serves, the file the org brings.
    // The credential is sealed in the kernel and never in an answer, a log or an audit row. Every member reads the connections; owners and admins connect, test, pull and disconnect.
    // A pull only stages what it reads, in the Inbox, for a member to confirm exactly as for an uploaded file; it never writes an order or moves stock by itself.
    providers: oc.output(zMarketplaceProviders),
    connections: {
      list: oc.output(z.array(zMarketplaceConnection)),
      // MARKETPLACE_DISABLED (404) for an adapter this deployment does not offer, MARKETPLACE_PLATFORM (422) for a platform the adapter does not serve, MARKETPLACE_FIELDS (422) when the
      // fields are not the adapter's, MARKETPLACE_CONNECTION_EXISTS (409), FORBIDDEN (403) unless owner or admin.
      connect: oc.input(zMarketplaceConnect).output(z.object({ id: zId })),
      // The offline adapter answers the state at once; an adapter that reaches the platform answers `{queued: true}` and the worker records the state (the list shows it). CHANNEL_NOT_ACTIVE (409), MARKETPLACE_DISABLED (404).
      test: oc.input(z.object({ id: zId })).output(zMarketplaceConnectionTestAnswer),
      // Stateless pre-save probe for an unsaved marketplace draft connection (#8836, PROBE-2): owner/admin user-only, fixed origins, zero DB writes.
      testDraft: oc.input(zMarketplaceTestDraft).output(zConnectorProbeResult),
      // With `deleteStaged` the reports of this connection still waiting in the Inbox are rejected first (each is the member's own decision, nothing is posted; their originals follow the retention that
      // already exists), and `discarded` says how many. MARKETPLACE_TOO_MANY_STAGED (409) when there are more than can be discarded at once: nothing is done then.
      disconnect: oc.input(z.object({ id: zId, deleteStaged: z.boolean().optional() })).output(z.object({ removed: z.boolean(), discarded: z.number().int().min(0).optional() })),
      // Asks for the orders now: the offline adapter only (a real one is polled by the worker on its own schedule). The job is queued; the answer is whether it was. MARKETPLACE_DISABLED (404),
      // MARKETPLACE_PROVIDER_NOT_READY (503), CHANNEL_NOT_ACTIVE (409).
      pollNow: oc.input(z.object({ id: zId })).output(z.object({ queued: z.boolean() })),
      // The seller's authorization of a connection on the platform's own page (#4238, Lazada). Start: the address of that page, with a one-time state bound to this connection and this member (10 minutes).
      // MARKETPLACE_AUTHORIZE_UNSUPPORTED (422), MARKETPLACE_PARTNER_APP_CHANGED (409, a partner connection whose Ludy app changed: disconnect and connect again), MARKETPLACE_APP_KEY_MISSING (409), CHANNEL_NOT_ACTIVE (409), FORBIDDEN (403) unless owner or admin.
      authorizeStart: oc.input(z.object({ id: zId })).output(zMarketplaceAuthorizeStarted),
      // Finish: the page the platform returns the seller to calls this with the state and the one-time code. The code is sealed here and traded by the worker; the answer is only the connection. MARKETPLACE_AUTHORIZE_INVALID (400)
      // for a state that is wrong, used, ended, another member's or another org's.
      authorizeFinish: oc.input(zMarketplaceAuthorizeReturn).output(z.object({ id: zId })),
      // The push address of one connection (#4348, S3b of #4315): owners and admins make it or replace it (the old one stops at once) and see it ONCE; the status never carries it. MARKETPLACE_CONNECTION_NOT_FOUND (404),
      // MARKETPLACE_PUSH_UNSUPPORTED (422) for an adapter that takes no push or a deployment that does not run it, CHANNEL_NOT_ACTIVE (409), FORBIDDEN (403) unless owner or admin.
      pushHookSet: oc.input(zMarketplacePushHookSet).output(zMarketplacePushHookCreated),
      pushHook: oc.input(zMarketplacePushHookSet).output(zMarketplacePushHookStatus),
      // Lets owners and admins opt an active connection in to auto-confirming polled order reports (#2802).
      // System confirmation still requires >= 1 prior human-confirmed import for that platform; otherwise polled files stay staged in the Inbox.
      // MARKETPLACE_CONNECTION_NOT_FOUND (404), CHANNEL_NOT_ACTIVE (409), FORBIDDEN (403) unless owner or admin.
      setAutoConfirm: oc.input(zMarketplaceAutoConfirmSet).output(zMarketplaceAutoConfirmResult),
    },
    // Read-only Vietnamese SME POS Open API connections (KiotViet, Sapo, Haravan; Wave 39-5, Refs #13903).
    // Credentials are sealed via the existing CredentialBroker inside kernel.channel.connect; never returned in cleartext.
    pos: {
      list: oc.output(z.array(zPosConnectionSummary)),
      connect: oc.input(zPosConnectInput).output(z.object({ id: zId, provider: zPosProvider, displayName: z.string() })),
      disconnect: oc.input(z.strictObject({ id: zId })).output(z.object({ removed: z.boolean() })),
      testDraft: oc.input(zPosConnectInput).output(zPosTestDraftResult),
      test: oc.input(z.strictObject({ id: zId })).output(z.object({ queued: z.literal(true) })),
      syncPreview: oc
        .input(z.strictObject({ id: zId, periodYm: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }))
        .output(z.object({ queued: z.literal(true), periodYm: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) })),
      preview: oc.input(z.strictObject({ id: zId })).output(zPosReconciliationPreview.nullable()),
      proposeDraft: oc.input(zPosDraftProposalInput).output(zPosDraftProposalResult),
    },
    // Marketplace stock write-back (#7360, Build 14e-1, Refs #2525, #2499): per-connection opt-in, explicit SKU listing mappings,
    // deterministic preview + SHA-256 batchDigest, digest-bound R2 external push queue, and batch history.
    stockWriteback: {
      setEnabled: oc.input(zMarketplaceStockWritebackSetInput).output(zMarketplaceStockWritebackSetResult),
      listings: oc.input(zMarketplaceStockListingListInput).output(z.array(zMarketplaceStockListing)),
      saveListing: oc.input(zMarketplaceStockListingSaveInput).output(zMarketplaceStockListingSaveResult),
      preview: oc.input(zMarketplaceStockPreviewInput).output(zMarketplaceStockPreview),
      pushQueue: oc.input(zMarketplaceStockPushQueueInput).output(zMarketplaceStockPushQueued),
      pushList: oc.input(zMarketplaceStockPushListInput).output(z.array(zMarketplaceStockPushBatchSummary)),
      pushGet: oc.input(z.strictObject({ batchId: zId })).output(zMarketplaceStockPushBatchDetail),
      // Read-only Ly anomaly brief over deterministic preview + latest push batch (#7362, Build 14e-3).
      anomalyBrief: oc.input(zMarketplaceStockAnomalyBriefInput).output(zMarketplaceStockAnomalyBriefResult),
    },
    // The VAT method and rate of an entity's marketplace sales (#4303 S3a): dated entries, by effective date and, within a date, in the order entered (the last of a date is in force); every role reads, owners and admins add rows from a date
    // (R1, audited; append-only, a wrong row is corrected by a later entry for any date outside a locked period). The suggested schedule on the settings field applies only when a person picks the method and confirms it.
    // MARKETPLACE_VAT_RATE_LOCKED (409) inside a locked period, MARKETPLACE_VAT_RATE_DATE (422), FORBIDDEN (403) unless owner or admin.
    vatRates: {
      list: oc.input(zMarketplaceVatRatesGet).output(zMarketplaceVatRates),
      set: oc.input(zMarketplaceVatRateSet.extend({ idempotencyKey: zId })).output(zMarketplaceVatRates),
    },
    // The answer to "are the goods back?" for a marketplace line that came back (#4355, rule 8 of #2520): `back` writes the stock-in, `not_back` moves nothing; the work list offers the lines (`returns`). Owners, admins and
    // members, a person only (R1, audited). MARKETPLACE_RETURN_NOT_FOUND (404), MARKETPLACE_RETURN_NOT_OFFERED (422), MARKETPLACE_RETURN_DECIDED (409), MARKETPLACE_RETURN_COMPENSATED (409), FORBIDDEN (403) for an agent.
    returns: {
      decide: oc.input(zMarketplaceReturnDecide.extend({ idempotencyKey: zId })).output(zMarketplaceReturnDecided),
    },
    // Where each platform's money stands in the books (#2516, the Sàn screen): sales posted to 131, paid out, the difference and the fees awaiting an invoice (1388), per entity and platform,
    // read from the ledger by the platform's party. Every role reads; facts only, no model call, no order or buyer data.
    balance: oc.input(zMarketplaceBalanceInput.optional()).output(zMarketplaceBalance),
    // The facts the coworker's line is written from (#2516 slice E): stored settlements not yet posted, the platforms' balance and the fees awaiting an invoice. Every role reads; facts only.
    facts: oc.input(zMarketplaceBalanceInput.optional()).output(zMarketplaceFacts),
    // What the Sàn screen lets a person act on (#2516 slice F): the settlements to post, the posted settlements waiting for their payout with the bank lines it may be, the fee invoices that can clear, and
    // whether the account map is confirmed. A read: the actions themselves are inbox.request of the finance commands.
    worklist: oc.input(zMarketplaceBalanceInput.optional()).output(zMarketplaceWorklist),
    // The finance coworker's one line on the Sàn screen: the facts always, and one checked sentence when a model is on, within the AI budget. Read only: it stores nothing and posts nothing.
    line: oc.input(zMarketplaceLineAsk).output(zMarketplaceLine),
    // The finance coworker's note under the Sàn table for each platform with fees waiting on its 331 (#3711 slice 7): how old they are and what to do, from the books read again on the server. Read only: it posts nothing and changes no figure.
    feeNotes: oc.input(zMarketplaceFeeNotesAsk).output(zMarketplaceFeeNotes),
    // The finance coworker's note on a pending settlement or payout proposal (#4389): the figures and the Uncertain (#2520) points are chosen by code from the stored proposal; the model only words the figures. Read only: it changes no payload and has no action.
    proposalNote: oc.input(zMarketplaceProposalNoteAsk).output(zMarketplaceProposalNote.nullable()),
    // The columns of a report no platform profile fits (#4036, slice 1c of #3850). The file is read in the extract sandbox, which only the worker reaches, so `columnsCheck` files a request and queues the worker's
    // job (the sheet alone, or a mapping to check on the real file; a press while one waits returns it), `columns` reads what the worker found (the masked sheet, the check's refusal and a preview of at most 20
    // parsed lines), and `columnsProposal` asks Ly for a first mapping from the masked sheet alone, within the AI budget. Nothing is imported or saved. Owners, admins and members.
    // MARKETPLACE_COLUMNS_NOT_FOUND (404) for a file that is not a staged unrecognised report of the org, MARKETPLACE_COLUMNS_BUSY (409) when another request for the same file filed the row first.
    columnsCheck: oc.input(zMarketplaceColumnsCheckAsk.extend({ idempotencyKey: zId })).output(zMarketplaceColumnsCheckQueued),
    // The unrecognised spreadsheets of the org the screen offers a check for (newest first, at most 10), each with where its check stands.
    columnsFiles: oc.input(z.strictObject({})).output(z.array(zMarketplaceColumnsFile)),
    columns: oc.input(z.object({ fileId: zId })).output(zMarketplaceColumnsStatus),
    columnsProposal: oc.input(zMarketplaceColumnsProposalAsk).output(zMarketplaceColumnsProposal),
    // Saves the mapping of a passed check (#4037, slice 3 of #3850): the file whose check the person looked at and the platform and mapping they saw, which must be the file's last check (done, with parsed lines,
    // the same platform and mapping), or MARKETPLACE_COLUMNS_NOT_CHECKED / MARKETPLACE_COLUMNS_STALE (409); the profile's headers and digest come from what the worker recorded, and the check row is deleted in the
    // same transaction. Owners and admins; a person only. `columnsProfile` reads the org's latest saved mapping of a platform (every member).
    columnsConfirm: oc.input(zMarketplaceColumnsConfirm.extend({ idempotencyKey: zId })).output(zMarketplaceColumnsConfirmed),
    columnsProfile: oc.input(zMarketplaceColumnProfileQuery).output(zMarketplaceColumnProfile.nullable()),
  },
  // An entity's connection to MISA AMIS Kế toán (#3875, S2 of #3854). `status` says whether this deployment offers the connector (it does only when it holds the integrator's ClientID; the value is
  // never in any answer). The customer's access code is sealed in the kernel at the edge and never in an answer, a log or an audit row: the screen shows only "connected since". Every role reads the
  // connections; owners and admins connect and disconnect.
  misaAmis: {
    status: oc.output(zMisaAmisStatus),
    connections: {
      list: oc.output(z.array(zMisaAmisConnection)),
      // MISA_AMIS_DISABLED (404) when this deployment does not offer the connector, MISA_AMIS_CONNECTION_EXISTS (409), FORBIDDEN (403) unless owner or admin.
      connect: oc.input(zMisaAmisConnect).output(z.object({ id: zId })),
      disconnect: oc.input(z.object({ id: zId })).output(z.object({ removed: z.boolean() })),
      // Asks the worker to test the connection (S2b, #3885): it opens the sealed access code, asks AMIS for a token and the company's information, and records only a state (works, wrong_credentials,
      // unreachable) and a time, which the list then shows. Owner or admin. MISA_AMIS_DISABLED (404) when this deployment does not offer the connector, MISA_AMIS_CONNECTION_NOT_FOUND (404),
      // CHANNEL_NOT_ACTIVE (409), FORBIDDEN (403).
      test: oc.input(z.object({ id: zId })).output(z.object({ queued: z.boolean() })),
      // Stateless pre-save probe for an unsaved MISA AMIS/ASP draft (#8835): owner/admin only, validates legalEntityId ownership before any outbound call, zero DB writes, never echoes secrets.
      testDraft: oc.input(zMisaAmisTestDraft).output(zConnectorProbeResult),
      // Keeps (or, with a null code, clears) the default item of the connection for service lines or sales lines (S3b, #4124): a code typed as the MISA catalogue spells it, which the next check validates against
      // the catalogue. Owner or admin. MISA_AMIS_CONNECTION_NOT_FOUND (404), FORBIDDEN (403); not gated by the connector's switch (nothing is sent).
      setDefaultItem: oc.input(zMisaAmisDefaultItem).output(z.object({ saved: z.boolean() })),
      // Keeps (or, with a null name, clears) the MISA name of one unit of Ludy on a MISA ASP connection (#4125): typed as the catalogue spells it, matched exactly by the next check. Owner or admin.
      // MISA_AMIS_CONNECTION_NOT_FOUND (404), MISA_AMIS_UNIT_NOT_ASP (422), MISA_AMIS_UNIT_INVALID (422), MISA_AMIS_UNIT_ALIASES_FULL (422), FORBIDDEN (403).
      setUnitAlias: oc.input(zMisaAmisUnitAlias).output(z.object({ saved: z.boolean() })),
    },
    // The check of a connection's vouchers against the firm's own MISA catalogue (S3a, #4112 of #4103): the worker opens the sealed access code, reads the catalogue pages in its memory, matches the parties
    // (by tax code) and items (by code) of the batch and records only what it found, which the preview then shows ("checked at"). Owner or admin; a second press while a check waits returns it. The ask is the
    // preview's own. MISA_AMIS_DISABLED (404), MISA_AMIS_CONNECTION_NOT_FOUND (404), CHANNEL_NOT_ACTIVE (409), MISA_AMIS_MATCH_ENTITY (422) when the ask names another entity, FORBIDDEN (403).
    matches: {
      check: oc.input(z.strictObject({ id: zId, ask: zMisaAmisPreviewAsk })).output(zMisaAmisMatchCheckQueued),
      // The proposals of the last check (S3b, #4124): a party with no tax code and the one active catalogue entry of its name. Owner or admin. Confirming makes the entry's code the party's code on the vouchers (the
      // preview then changes); rejecting deletes the proposal. MISA_AMIS_NAME_PROPOSAL_GONE (409) when a newer check replaced it, MISA_AMIS_CONNECTION_NOT_FOUND (404), FORBIDDEN (403).
      proposals: oc.input(zMisaAmisNameProposalsAsk).output(z.array(zMisaAmisNameProposal)),
      // The units of the last check of a MISA ASP connection that have no match (or a name typed) (#4125). Owner or admin.
      units: oc.input(zMisaAmisUnitsAsk).output(z.array(zMisaAmisUnitRow)),
      confirmName: oc.input(zMisaAmisNameDecision).output(zMisaAmisNameDecided),
      rejectName: oc.input(zMisaAmisNameDecision).output(zMisaAmisNameDecided),
    },
    // Browsing the items of a connection's catalogue to pick its default item (#4153, follow-up of S3b #4124). The worker opens the sealed access code and reads the item catalogue in its memory; the list (at most 300 active
    // entries, code and name) is private to the member who asked and is emptied when they close it, after 10 minutes, or when the connection is disconnected. A pick only fills the typed code field: `setDefaultItem`
    // still keeps it. Owner or admin only (the same people who keep a default), never an agent. request: MISA_AMIS_DISABLED (404), MISA_AMIS_CONNECTION_NOT_FOUND (404), CHANNEL_NOT_ACTIVE (409), FORBIDDEN (403); a
    // second press within a minute of one that still waits returns it. get: the state of the signed-in member's own list; close: empties it.
    itemLookups: {
      request: oc.input(zMisaAmisItemLookupRequest).output(zMisaAmisItemLookupQueued),
      get: oc.input(zMisaAmisItemLookupAsk).output(zMisaAmisItemLookup),
      close: oc.input(zMisaAmisItemLookupAsk).output(z.object({ closed: z.boolean() })),
    },
    // The vouchers pushed through a connection, with their state (#3902, S3b-2). Every role reads; a row's reason is MISA's own text (untrusted).
    pushes: {
      list: oc.input(zMisaAmisPushListAsk).output(z.array(zMisaAmisPushRow)),
      // An owner or admin settles a row MISA never answered for (a `sent` one after 24 hours, an `ambiguous` one after three days): nothing is sent. MISA_AMIS_PUSH_STATE (409) when the row cannot be settled now,
      // FORBIDDEN (403).
      resolve: oc.input(zMisaAmisPushResolveAsk).output(z.object({ resolved: z.boolean() })),
    },
  },
  // Stock (#2512, ADR-0045): the items of goods, the names a source uses for them, the append-only moves and the goods lines of posted documents not yet assigned to an item.
  // Every role reads; owners, admins and members write. A move is never edited or removed: a correction is a reversing move.
  stock: {
    items: {
      // The items of one legal entity, or of every entity the caller may see; the inactive ones only when asked. Supports optional search and limit/offset pagination (#8440, #8505). On hand is the sum of the item's moves.
      list: oc.input(zStockItemListInput.optional()).output(z.array(zStockItem)),
      // STOCK_ITEM_CODE_EXISTS (409), STOCK_ITEM_CODE_FIXED, STOCK_ITEM_ENTITY_FIXED, STOCK_ITEM_IN_USE (the unit and the account stay once a move names the item),
      // STOCK_ACCOUNT_UNKNOWN, STOCK_ACCOUNT_INACTIVE, STOCK_ACCOUNT_KIND (422), STOCK_ITEM_NOT_FOUND (404).
      save: oc.input(zStockItemInput).output(z.object({ id: zId })),
      setActive: oc.input(z.object({ itemId: zId, active: z.boolean() })).output(z.object({ active: z.boolean() })),
    },
    aliases: {
      // STOCK_ALIAS_TAKEN and STOCK_ALIAS_FACTOR (409), STOCK_ALIAS_EMPTY (422), STOCK_ITEM_INACTIVE (409).
      teach: oc.input(zStockAliasTeach).output(z.object({ id: zId, existing: z.boolean() })),
      forget: oc.input(z.object({ aliasId: zId })).output(z.object({ removed: z.boolean() })),
      // The names taught to one item, newest first, at most STOCK_ALIAS_LIST_MAX (#7467): every role reads, as the stock screen does. STOCK_ITEM_NOT_FOUND (404).
      list: oc.input(zStockAliasListInput).output(z.array(zStockAlias)),
    },
    moves: {
      list: oc.input(z.object({ itemId: zId, limit: z.number().int().min(1).max(500).optional(), warehouseId: zId.optional() })).output(z.array(zStockMove)),
      // Records a manual stock-in or stock-out move (#7042), optionally scoped to a warehouse and lot.
      record: oc.input(zStockMoveRecord.extend({ idempotencyKey: zId })).output(z.object({ id: zId })),
      // The correction of a move: a reversing move of the opposite quantity. STOCK_MOVE_NOT_FOUND (404), STOCK_MOVE_IS_REVERSAL and STOCK_MOVE_REVERSED (409).
      reverse: oc.input(zStockMoveReverse).output(z.object({ id: zId })),
      // A partial return of the goods of a sale (#3712, a document line or a delivered CRM order line; not a marketplace order line): a stock-in of the same item naming the sale's stock-out, today's date, priced by the month close like any return in; no entry is posted.
      // STOCK_MOVE_NOT_FOUND (404), STOCK_RETURN_NOT_SALE, STOCK_RETURN_REVERSED, STOCK_RETURN_EXCEEDS (409).
      // The key is the identity of the return: a retry with the same key (a lost response) returns the first result and writes no second move.
      return: oc.input(zStockMoveReturn.extend({ idempotencyKey: zId })).output(z.object({ id: zId })),
    },
    // The stock of a delivered CRM order line (#2818, ADR-0050): the hand-off, the line number, the date and 'deliver' (default) or 'return' (a reversing move). Idempotent on (order, line): a retry answers
    // already_moved. A text line is a service and moves nothing. ORDER_PAYLOAD_MISMATCH, ORDER_DATE_FUTURE, STOCK_ORDER_LINE_NO_ITEM, STOCK_LINE_NO_QUANTITY, STOCK_ITEM_ENTITY_MISMATCH (422),
    // ORDER_LINE_UNKNOWN (404), ORDER_LINE_NOT_DELIVERED and ORDER_LINE_RETURNED (409).
    moveFromOrderLine: oc.input(zStockMoveFromOrderLine.extend({ idempotencyKey: zId })).output(zStockMoveFromOrderLineResult),
    // The goods lines of posted documents that moved no stock: they matched no item by code or by a taught name.
    unassigned: oc.input(zStockUnassignedInput.optional()).output(z.array(zStockUnassignedLine)),
    // Writes the move of a line and, unless told not to, teaches its name to the item. STOCK_LINE_NOT_FOUND (404), STOCK_LINE_ASSIGNED and STOCK_LINE_VOIDED (409),
    // STOCK_LINE_NOT_GOODS, STOCK_LINE_NO_QUANTITY and STOCK_ITEM_ENTITY_MISMATCH (422).
    assign: oc.input(zStockAssign).output(z.object({ moveId: zId, aliasId: zId.nullable() })),
    // Nhập xuất tồn of one month and the stock card of an item (#2513): read-only and provisional (the weighted average of the month); every role reads.
    report: oc.input(zStockReportInput).output(z.array(zStockReportRow)),
    card: oc.input(zStockCardInput).output(zStockCard),
    // The months a person has closed, newest first, with the cost posted for each (#2513).
    periods: oc.input(zStockPeriodsInput).output(z.array(zStockPeriod)),
    // Closes a month that has no cost to post, with no entry and so with no approval (owners and admins; R3, a closed month is not reopened). A month with cost goes through inbox.request
    // (finance.stock.close_period). STOCK_CLOSE_NOT_ENDED, STOCK_CLOSE_NEGATIVE, STOCK_CLOSE_UNPRICED (422), STOCK_CLOSE_DONE, STOCK_CLOSE_ORDER, STOCK_CLOSE_HAS_COST (409).
    closeEmpty: oc.input(zStockCloseRequest).output(zStockCloseEmptyResult),
    // What to know before closing a month (#3712 slice 3): the 1381 balance and whether Circular 99 asks it to be expensed at the reporting date. A read, a warning only; never blocks a close.
    closeCheck: oc.input(zStockCloseRequest).output(zStockCloseCheck),
    // The finance coworker on stock (#2514), all read-only. suggest: the item each unassigned line is most likely about (the model sees the line's description and unit and the
    // entity's item codes, names and units, nothing else; a person still assigns, which teaches the name); ai says why there is none. low: the items whose stock will not last the lead
    // days at the pace of the last eight weeks (from the org's setting unless leadDays is given), with the supplier they were last bought from. reorderDraft: the message to that supplier (the model's, or the fixed template when there is
    // none), to copy or send from the person's own mail. STOCK_ITEM_NOT_FOUND and PARTY_NOT_FOUND (404), STOCK_ITEM_ENTITY_MISMATCH and STOCK_ITEM_INACTIVE (422/409).
    suggest: oc.input(zStockSuggestInput).output(zStockSuggested),
    low: oc.input(zStockLowInput.optional()).output(z.array(zStockLowItem)),
    // How many days a supplier takes to deliver (#2685) and early expiry warning window (#7042): every role reads, owners and admins set (R1, audited).
    settings: {
      get: oc.output(zStockSetting),
      set: oc.input(zStockSettingSet).output(zStockSetting),
    },
    // Per-entity fiscal-year costing method (#7039, Refs #2525): monthly_weighted_average (default), moving_average, or fifo.
    // Every role reads and asks Ly for a plain-language explanation; owners and admins set (R2, audited), locked once any month in that fiscal year is closed (STOCK_COSTING_YEAR_LOCKED, 409).
    costing: {
      get: oc.input(zStockCostingGet.optional()).output(zStockCostingView),
      set: oc.input(zStockCostingSet).output(zStockCostingView),
      explain: oc.input(zStockCostingExplainInput.optional()).output(zStockCostingExplainResult),
    },
    // Multiple warehouses per legal entity (#7040, Refs #2525, #2499; Build 14b).
    // Every role lists warehouses; owners and admins create/rename, activate/deactivate (non-default with zero stock), and switch the default warehouse.
    warehouses: {
      list: oc.input(zStockWarehouseListInput.optional()).output(zStockWarehouseListResult),
      save: oc.input(zStockWarehouseSave).output(z.object({ id: zId })),
      setActive: oc.input(zStockWarehouseSetActive).output(z.object({ active: z.boolean() })),
      setDefault: oc.input(zStockWarehouseSetDefault).output(z.object({ id: zId })),
    },
    // Inter-warehouse stock transfers (#7041, Refs #2525, #2499; Build 14c).
    // Every role lists, inspects, and views Ly rebalancing suggestions; owners, admins, and members create/confirm/cancel; owners and admins reverse confirmed transfers with a mandatory reason.
    transfers: {
      list: oc.input(zStockTransferListInput.optional()).output(z.array(zStockTransfer)),
      get: oc.input(zStockTransferIdInput).output(zStockTransfer),
      create: oc.input(zStockTransferCreateInput).output(z.object({ id: zId, transferNo: z.string() })),
      confirm: oc.input(zStockTransferIdInput).output(z.object({ id: zId, moves: z.number().int().min(2) })),
      cancel: oc.input(zStockTransferIdInput).output(z.object({ id: zId })),
      reverse: oc.input(zStockTransferReverseInput).output(z.object({ id: zId, moves: z.number().int().min(2) })),
      suggest: oc.input(zStockTransferSuggestInput.optional()).output(zStockTransferSuggestResult),
    },
    // Optional lot and expiry tracking, FEFO pick planning, and expiry warnings (#7042, Refs #2525, #2499; Build 14d).
    lots: {
      list: oc.input(zStockLotListInput.optional()).output(z.array(zStockLot)),
      save: oc.input(zStockLotSaveInput).output(z.object({ id: zId })),
      fefoPlan: oc.input(zStockLotFefoPlanInput).output(zStockLotFefoPlan),
      expiring: oc.input(zStockLotExpiringInput.optional()).output(zStockLotExpiringResult),
      expiryAlert: oc.input(zStockExpiryAlertInput.optional()).output(zStockExpiryAlertResult),
    },
    reorderDraft: oc.input(zStockReorderAsk).output(zStockReorderDraft),
    // Counts of stock (#2513 part b), newest first (every role reads). create makes a draft with what was counted (owners, admins, members; STOCK_COUNT_FUTURE (422), STOCK_COUNT_CLOSED,
    // STOCK_COUNT_DUPLICATE_ITEM, STOCK_COUNT_ITEM_INACTIVE (409), STOCK_ITEM_NOT_FOUND (404), STOCK_COUNT_ITEM_ENTITY (422)); cancel drops a draft; confirmEmpty confirms a count that differs from the
    // books nowhere, with nothing to post. A count with differences is confirmed through inbox.request (finance.stock.count_confirm).
    counts: {
      list: oc.input(zStockCountListInput.optional()).output(z.array(zStockCount)),
      // Where the surplus of a confirmed count stands and the coworker's words about it (#3712 slice 2b).
      surplusNote: oc.input(zStockSurplusNoteInput).output(zStockSurplusNote),
      preview: oc.input(zStockCountPreviewInput).output(z.array(zStockCountPreviewRow)),
      create: oc.input(zStockCountCreate).output(z.object({ id: zId })),
      cancel: oc.input(zStockCountIdInput).output(z.object({ id: zId })),
      confirmEmpty: oc.input(zStockCountIdInput).output(z.object({ id: zId })),
    },
    // Opening stock on hand when the books begin (#6762): check compares opening stock value per stock account against the active opening balance entry (non-blocking);
    // record (owners and admins; R2, audited, idempotent) writes manual opening stock moves with zero journal entries, allowed once per entity before any other stock move for those items.
    opening: {
      check: oc.input(zStockOpeningCheckInput.optional()).output(zStockOpeningCheck),
      record: oc.input(zStockOpeningRecordInput.extend({ idempotencyKey: zId })).output(zStockOpeningRecordResult),
    },
  },
  accountRules: {
    list: oc.input(zLegalEntityChoice.optional()).output(z.array(zCategorizationRule)),
    create: oc
      .input(
        z.object({
          keyword: z.string().trim().min(1).max(500),
          accountCode: zAccountCode,
          direction: zDocumentDirection.optional(),
          vendorPartyId: zId.nullable().optional(),
          legalEntityId: zId.optional(),
        }),
      )
      .output(z.object({ id: zId })),
    remove: oc.input(z.object({ id: zId })).output(z.object({ id: zId })),
  },
  // VAT working for one month or quarter (issue #316); the Excel file is GET /api/export/vat.xlsx?period=<period>.
  // markPayment (owners, admins, members; R1, audited; #917): the accountant's mark on an input invoice of the period
  // that needs proof of non-cash payment: paid_by_bank (optionally with the bank voucher, báo Nợ, that paid it),
  // not_deductible, or cleared. NOT_FLAGGED (409) when the invoice does not need the check; VOUCHER_NOT_BANK (422)
  // when the voucher is not a báo Nợ of the org.
  vat: {
    period: oc.input(z.object({ period: zVatPeriod, legalEntityId: zId.optional() })).output(zVatReport),
    // The working against the ledger's 133 and 3331 (#6766).
    ledgerTie: oc.input(z.object({ period: zVatPeriod, legalEntityId: zId.optional() })).output(zVatLedgerTie),
    // What the period-end offset leaves on 133 beside the filed return's [43] (#6838).
    offsetCheck: oc.input(z.object({ period: zVatPeriod, legalEntityId: zId.optional() })).output(zVatOffsetCheck),
    // explain (#3540; finance roles, read-only): the coworker's sentence naming each late sales invoice and its original period, from the working's own lists. AI off, spent or refused: `ai` says so
    // and the screen shows the template sentence built from the same lists. Nothing is declared or posted.
    explain: oc.input(zVatLateExplainAsk).output(zVatLateExplanation),
    // workingExplain (#5422; finance roles, read-only): the coworker's plain-words note beside the worksheet (where the lines come from, the carry-forward, the supplementary block, why an invoice is flagged), written from
    // closed facts derived by code (no amount, count, date or name reaches the model; the note states no figure). AI off, spent or refused: `ai` says so and the screen shows no note. Nothing is declared or posted.
    workingExplain: oc.input(zVatWorkingExplainAsk).output(zVatWorkingExplanation),
    // salesNumberGaps (every role; #2140): the numbers missing in the org's own sales e-invoice series, per template,
    // series and year. With period, the runs that may fall in it (VAT working); with fromYear, the series of that year on
    // (Overview); alone, every year. Read-only.
    salesNumberGaps: oc
      .input(z.object({ period: zVatPeriod.optional(), fromYear: z.number().int().min(2000).max(2100).optional(), legalEntityId: zId.optional() }))
      .output(zSalesNumberGaps),
    markPayment: oc
      .input(
        z.object({
          documentId: zId,
          outcome: zInputVatCheckOutcome,
          voucherId: zId.nullable().optional(),
          note: z.string().trim().min(1).max(500).nullable().optional(),
        }),
      )
      .output(z.object({ documentId: zId, outcome: zInputVatCheckOutcome })),
    // markReturn (owners, admins, members; R1, audited; #1400): marks the period's VAT return filed with [22], [25] and
    // [43] as filed (figures; without them Ludy's own working is recorded) and the tax calendar's done mark with it,
    // or takes both back (done false). The next period's [22] is prefilled from this [43].
    markReturn: oc.input(zVatReturnMark).output(z.object({ period: zVatPeriod, done: z.boolean() })),
  },
  // The tax portal's invoice list (issue #465) for one VAT period. direction 'purchase' (the default) is the "mua vào"
  // export compared with Ludy's purchases; 'sale' (#2141) is the "bán ra" export compared with the recorded sales, so a
  // sale missing from the books or booked with another amount is flagged. reconcile: every role; the lists of the
  // period and how their invoices compare with Ludy's. import (owners, admins, members; R1): files an .xlsx
  // uploaded with purpose 'import' as a list of the period; the worker reads it (poll reconcile until no list is
  // pending). remove (owners, admins, members; R1): takes a list out of its period; it is kept.
  portalList: {
    reconcile: oc.input(zPortalReconcileInput).output(zPortalReconciliation),
    exportXlsx: oc.input(zPortalReconcileInput).output(zPortalExportXlsxOutput),
    reconcileThreeWay: oc.input(zPortalThreeWayInput).output(zPortalThreeWayReconciliation),
    threeWayBrief: oc.input(zPortalThreeWayBriefInput).output(zPortalThreeWayBriefOut),
    import: oc.input(z.object({ period: zVatPeriod, fileId: zId, legalEntityId: zId.optional(), direction: z.enum(PORTAL_LIST_DIRECTIONS).optional() })).output(z.object({ listId: zId })),
    remove: oc.input(z.object({ listId: zId })).output(z.object({ listId: zId })),
  },
  // The assisted sync from the tax portal (issue #325, ADR-0036), off unless the deployment sets TAX_PORTAL_SYNC=true
  // (PORTAL_SYNC_DISABLED, 404). Owners, admins and members of the client org; the steps in order: captcha, login (the
  // password goes to the portal and is dropped), fetchList, then fetchXml until done. Errors: PORTAL_SYNC_ERRORS.
  portalSync: {
    captcha: oc.input(z.object({ period: zVatPeriod })).output(zPortalCaptcha),
    login: oc.input(zPortalLoginInput).output(zPortalSession),
    // Stateless pre-flight login probe (#8836, PROBE-2): verifies ephemeral CAPTCHA + password without starting fetchList or writing to DB.
    testLogin: oc.input(zPortalTestLoginInput).output(zConnectorProbeResult),
    fetchList: oc.input(z.object({ period: zVatPeriod, session: zPortalSession.shape.session, direction: z.enum(PORTAL_LIST_DIRECTIONS).optional() })).output(zPortalListResult),
    fetchXml: oc.input(z.object({ period: zVatPeriod, session: zPortalSession.shape.session, listId: zId })).output(zPortalXmlResult),
  },
  // Asking the client company for the purchase invoices the portal lists and Ludy lacks (issue #669). status: every
  // role. request (owners, admins, members; R1): one mail listing a period's missing invoices to the org's contact email,
  // queued and sent by the worker; CONTACT_EMAIL_REQUIRED (409) without a contact email, NOTHING_MISSING (409),
  // REQUEST_TOO_SOON (409) within an hour of the last request for the period; status 'suppressed' when the org stopped
  // mail to the address. setReminder (owners, admins, members; R1): the day of the month of the reminder, or null.
  missingInvoices: {
    status: oc.output(zMissingInvoiceStatus),
    request: oc
      .input(z.object({ period: zVatPeriod, legalEntityId: zId.optional() }))
      .output(z.object({ messageId: zId, status: z.enum(['queued', 'suppressed']), count: z.number().int().positive() })),
    setReminder: oc
      .input(z.object({ day: z.number().int().min(1).max(MISSING_INVOICE_REMINDER_DAY_MAX).nullable() }))
      .output(z.object({ day: z.number().int().min(1).max(MISSING_INVOICE_REMINDER_DAY_MAX).nullable() })),
  },
  // The Tổng quan of the Kế toán app (#2631), every role: get answers the four cards (cash 111 + 112, profit before tax, receivables 131, payables 331) for a
  // period against the period before, the six months' results and the expense mix, all read from the books; explain is the finance coworker's sentence on the
  // biggest change, asked of the model outside any transaction from the aggregated figures only, and its text is dropped when it states a number the figures
  // do not hold (ai says why there is none).
  // The cash count worksheet (kiểm quỹ, #8158 slice 1), every role, read only: the book balance of each cash account (111) of one legal entity on a date. The count, the difference and the voucher it starts are the SPA's.
  cashCount: {
    worksheet: oc.input(zCashCountWorksheetInput).output(zCashCountWorksheet),
  },
  financeCashForecast: {
    get: oc.input(zFinanceCashForecastInput).output(zCashForecast),
    explain: oc.input(zFinanceCashForecastExplainAsk).output(zCashForecastExplanation),
    // The items an owner enters into the forecast (#5326): items (every role) lists an entity's; setItem and removeItem (owners and admins, user actors only) create, edit and delete one.
    items: oc.input(zFinanceCashForecastInput).output(zCashForecastItems),
    setItem: oc.input(zCashForecastItemSet).output(zCashForecastItemSaved),
    removeItem: oc.input(zCashForecastItemRemove).output(zCashForecastItemRemove),
    // Metered zero-PII masked-shape column-mapping suggestion for preview-first CSV/XLSX import (#13683). Read only; zero DB writes.
    suggestImportColumns: oc.input(zCashForecastImportColumnsAsk).output(zCashForecastImportColumnsProposal),
  },
  // "Ask the books in plain words" (#5181): a question typed in words, or a report picked on the card; the answer is a card with every figure from an existing read, run as the asking member.
  financeAskBooks: {
    ask: oc.input(zFinanceAskBooksInput).output(zAskBooksAnswer),
  },
  financeBooksHealth: {
    summary: oc.input(zFinanceBooksHealthInput).output(zFinanceBooksHealthResult),
  },
  financeOverview: {
    get: oc.input(zFinanceOverviewInput).output(zFinanceOverview),
    explain: oc.input(zFinanceOverviewExplainAsk).output(zOverviewExplanation),
  },
  // The three money tiles on Home (#4785): what customers owe, what the org owes suppliers and the money in the bank, as of today, read only and decided by the
  // books; `available: false` for a member who may not see the org's money totals (the finance module decides who).
  financeHomeMoney: {
    get: oc.input(zFinanceHomeMoneyInput).output(zFinanceHomeMoney),
  },
  // The month-close checklist on the Kế toán screen, every role and read only: get answers, for one legal entity and month, the items still open (pending proposals, portal
  // invoices not matched to a voucher, unbooked bank lines, marketplace settlements and payouts, the stock close, the VAT mark, the period lock), each counted by a read of the
  // books; explain is the finance coworker's short note ordering the open items, asked of the model outside any transaction from which items are open (no count, no date) and
  // refused when it states a number, a date, a link, a promise or a done step (ai says why there is none).
  financeMonthClose: {
    get: oc.input(zFinanceMonthCloseInput).output(zMonthClose),
    explain: oc.input(zFinanceMonthCloseExplainAsk).output(zMonthCloseNote),
  },
  // Wave 33-2 (Refs #13539, #13401): CFO Flash Report 5-line snapshot & Closing Dossier PDF export.
  financeCfoFlash: {
    draft: oc.input(zFinanceCfoFlashDraftInput).output(zFinanceCfoFlashDraftOut),
  },
  // Wave 39-3 (Refs #13831): Variance memo, 3-6 month cashflow/tax trend alerts & Email/Zalo close summary draft.
  financeCloseIntelligence: {
    varianceMemo: oc.input(zVarianceMemoAsk).output(zVarianceMemoOut),
    cashflowTaxTrends: oc.input(zCashflowTaxTrendsAsk).output(zCashflowTaxTrendsOut),
    closeSummaryDraft: oc.input(zCloseSummaryDraftAsk).output(zCloseSummaryDraftOut),
  },
  financeClosingDossier: {
    preview: oc.input(zFinanceClosingDossierInput).output(zFinanceClosingDossierPreviewOut),
    renderPdf: oc.input(zFinanceClosingDossierInput).output(zFinanceClosingDossierRenderPdfOut),
    poll: oc.input(zFinanceClosingDossierPollInput).output(zFinanceClosingDossierRenderPdfOut),
  },
  // Wave 31-1 / 31-4 (Refs #13374, #13377): Ly Auto-Close Autopilot preview, idempotent R1 draft pack, and metered zero-PII brief.
  financeCloseAutopilot: {
    preview: oc.input(zFinanceCloseAutopilotPreviewInput).output(zFinanceCloseAutopilotPreviewResult),
    prepare: oc.input(zFinanceCloseAutopilotPrepareInput).output(zFinanceCloseAutopilotPrepareResult),
    brief: oc
      .input(zFinanceCloseAutopilotPreviewInput.extend({ lang: z.enum(['vi', 'en']).optional() }))
      .output(zCloseAutopilotBriefOut),
  },
  // Wave 40-1 (Refs #13966) + Wave 44-2 (Refs #14165) + Wave 45-2 (Refs #14189) + Wave 46-2 (Refs #14245) + Wave 47-3 (Refs #14273) + Wave 48-3 (Refs #14299) + Wave 49-2 (Refs #14335) + Wave 51-4 (Refs #14413): Live oRPC wiring for Vy -> Ly draft-only action-proposal dispatch (all 14 packs).
  financeVyLy: {
    readiness: oc.input(z.strictObject({})).output(zVyLyReadinessResult),
    dispatch: oc.input(zVyLyDispatchRpcInput).output(zVyLyDispatchRpcOutcome),
    dispatchLookup: oc.input(zVyLyDispatchLookupRpcInput).output(zVyLyDispatchResult.nullable()),
  },
  // Wave 31-2 / 31-4 (Refs #13375, #13377): Ly self-learning expense categorization & costObject rules management.
  financeExpenseCatRules: {
    list: oc.input(zExpenseCatRulesListInput).output(z.array(zExpenseCatRule)),
    approve: oc.input(zExpenseCatRuleApproveInput).output(z.object({ id: zId, status: z.literal('active') })),
    reject: oc.input(zExpenseCatRuleRejectInput).output(z.object({ id: zId, status: z.literal('rejected') })),
    setEnabled: oc
      .input(zExpenseCatRuleSetEnabledInput)
      .output(z.object({ id: zId, status: z.enum(['active', 'disabled']) })),
    updatePriority: oc.input(zExpenseCatRuleUpdatePriorityInput).output(
      z.object({
        id: zId,
        priority: z.number().int().min(EXPENSE_CAT_RULE_PRIORITY_MIN).max(EXPENSE_CAT_RULE_PRIORITY_MAX),
      }),
    ),
    delete: oc.input(zExpenseCatRuleDeleteInput).output(z.object({ id: zId })),
  },
  // Wave 64b (#7930; Refs #7891): Ly's 1-page month-end executive summary (aggregate PII-free facts + deterministic fallback)
  // and archived electronic tax filing receipts (record, list, and SHA-256 readVerified download).
  financeMonthEnd: {
    crossAudit: oc.input(zTaxRiskAuditAsk).output(zTaxRiskAuditOut),
    supplierRisk: oc.input(zSupplierRiskScanAsk).output(zSupplierRiskScanOut),
    supplierRiskSummary: oc.input(zSupplierRiskSummaryAsk).output(zSupplierRiskSummaryOut),
    citEvidenceChecklist: oc.input(zCitEvidenceChecklistAsk).output(zCitEvidenceChecklistOut),
    citEvidenceSummary: oc.input(zCitEvidenceSummaryAsk).output(zCitEvidenceSummaryOut),
    tbSupportingRollForward: oc.input(zTbSupportingRollForwardAsk).output(zTbSupportingRollForwardOut),
    taxAuditDossierPreview: oc.input(zTaxAuditDossierAsk).output(zTaxAuditDossierPreviewOut),
    taxAuditDossierExport: oc.input(zTaxAuditDossierExportAsk).output(zTaxAuditDossierExportOut),
    taxAuditDossierReadiness: oc.input(zTaxAuditDossierReadinessAsk).output(zTaxAuditDossierReadinessOut),
    managerialPnl: oc.input(zManagerialPnlAsk).output(zManagerialPnlOut),
    summary: oc.input(zFinanceMonthEndSummaryAsk).output(zFinanceMonthEndSummaryOut),
    recordTaxRiskExplanation: oc.input(zTaxRiskExplanationRecordAsk).output(zTaxRiskExplanationRecordOut),
    taxRiskExplanationHistory: oc.input(zTaxRiskExplanationHistoryAsk).output(zTaxRiskExplanationHistoryOut),
    draftExplanation: oc.input(zTaxRiskExplanationDraftAsk).output(zTaxRiskExplanationDraftOut),
    taxBrief: oc.input(zOwnerTaxBriefAsk).output(zOwnerTaxBriefOut),
    taxBriefNote: oc.input(zOwnerTaxBriefNoteAsk).output(zOwnerTaxBriefNoteOut),
    confirmTaxBrief: oc.input(zOwnerTaxBriefConfirmAsk).output(zOwnerTaxBriefConfirmOut),
    carryForwardList: oc.input(zCarryForwardListAsk).output(zCarryForwardListOut),
    resolveCarryForward: oc.input(zCarryForwardResolveAsk).output(zCarryForwardResolveOut),
    taxFilingReceipts: {
      record: oc.input(zTaxFilingReceiptRecordAsk).output(zTaxFilingReceiptRecordOut),
      list: oc.input(zTaxFilingReceiptListAsk).output(zTaxFilingReceiptListOut),
      download: oc.input(zTaxFilingReceiptDownloadAsk).output(zTaxFilingReceiptDownloadOut),
      parse: oc.input(zTaxFilingReceiptParseAsk).output(zTaxFilingReceiptParseOut),
    },
  },
  // Wave 39-4a (Refs #13836): VNACCS customs declaration parsing, TK 33312 tie-out,
  // 01/GTGT [23a]/[24a] auto-defaults, and staged draft journal proposals (zero auto-posting).
  financeCustoms: {
    parse: oc.input(zCustomsParseAsk).output(zCustomsParseOut),
    reconcile: oc.input(zCustomsReconcileAsk).output(zCustomsReconcileOut),
    stageProposal: oc.input(zCustomsStageProposalAsk).output(zCustomsStageProposalOut),
    xmlPreview: oc.input(zCustomsXmlPreviewAsk).output(zCustomsXmlPreviewOut),
  },
  // Wave 39-4b (Refs #13900): clearly labeled BAN NHAP HTKK XML drafts (01/CNKD & 03/TNDN only;
  // 05/QTT-TNCN out of scope #2535/#2536) and read-only eTax email receipt match preview (#8257 upload-only).
  financeHtkkDraft: {
    cnkd: oc.input(zHtkkDraftCnkdAsk).output(zHtkkDraftXmlOut),
    cit03: oc.input(zHtkkDraftCit03Ask).output(zHtkkDraftXmlOut),
    matchEtaxReceipt: oc.input(zEtaxReceiptMatchPreviewAsk).output(zEtaxReceiptMatchPreviewOut),
  },
  // Wave 69b (Refs #8103): Unified monthly periodic operations checklist (read-only).
  financePeriodic: {
    checklist: oc.input(zFinancePeriodicChecklistInput).output(zFinancePeriodicChecklist),
  },
  // Wave 70b (Refs #8126): SME Costing & Profitability Hub (read-only gross margin by SKU, customer, and channel).
  // Wave 29-2 (Refs #13187): GL-reconciled Project/Contract/Department P&L engine.
  // Wave 30-3 (Refs #13358): Overhead allocation preview, draft PKT proposal, and metered zero-PII AI note.
  // Wave 30-2 (Refs #13357): optional per-project target budget and minimum gross-margin% thresholds.
  financeCosting: {
    profitability: oc.input(zCostingProfitabilityInput).output(zCostingProfitabilityReport),
    projectPnl: oc.input(zCostingProjectPnlInput).output(zCostingProjectPnlReport),
    overheadPreview: oc.input(zCostingOverheadPreviewInput).output(zCostingOverheadPreviewOut),
    overheadPropose: oc.input(zCostingOverheadPreviewInput).output(zCostingOverheadProposeOut),
    overheadNote: oc.input(zCostingOverheadNoteAsk).output(zCostingOverheadNoteOut),
    targets: {
      list: oc.input(zCostingTargetListInput).output(zCostingTargetListOutput),
      set: oc.input(zCostingTargetSetInput).output(zCostingTargetSetOutput),
    },
  },
  // Wave 7C-2A (Refs #10960): Working Capital (DSO/DPO), Live AR/AP Aging, Party Concentration & Credit-Risk Watchlist.
  financeWorkingCapital: {
    workbench: oc.input(zFinanceWorkingCapitalAsk).output(zFinanceWorkingCapitalOut),
    commentary: oc.input(zFinanceWorkingCapitalCommentaryAsk).output(zFinanceWorkingCapitalCommentaryOut),
  },
  // Wave 8C-1 (Refs #11094): Inventory Capital Health (60/90/180d+ aging, negative-stock & unclosed COGS TK 632, GL 152-156 tie-out, TT48 TK 2294 hint & Ly commentary).
  financeInventoryHealth: {
    workbench: oc.input(zFinanceInventoryHealthAsk).output(zFinanceInventoryHealthOut),
    commentary: oc.input(zFinanceInventoryHealthCommentaryAsk).output(zFinanceInventoryHealthCommentaryOut),
  },
  // The year-end checklist on the Kế toán screen (#5283), every role and read only: get answers, for one legal entity and one calendar year, each item's state (balances to review,
  // depreciation through December, the stock count, the closing entry, the period lock, the returns of a company or a household, the e-invoice series of the new year) and the due date of
  // each return from the tax calendar; explain is the finance coworker's short note ordering the open items, asked of the model outside any transaction from which items are open (no count,
  // no date) and refused when it states a number, a date, a link, a promise, a done step, advice to move money or a certainty (ai says why there is none).
  // The year-end revaluation worksheet of foreign-currency balances (#6896, slice 1), read only: for a reporting date, the open foreign-currency invoices and the balances the user typed, set at the rate typed per
  // currency, with the difference and where it goes under the entity's regime. Nothing is posted or stored; the rates, the bank and the typed rows travel with the ask.
  financeBadDebtProvision: {
    get: oc.input(zBadDebtProvisionInput).output(zBadDebtProvision),
  },
  financeFxRevaluation: {
    get: oc.input(zFxRevaluationInput).output(zFxRevaluation),
  },
  // Multi-bank & SBV FX rate lookup hub (#7912), read only and run outside any PostgreSQL transaction.
  financeFxRates: {
    reference: oc.input(zFxRatesHubReferenceInput).output(zFxRatesHubReferenceResult),
  },
  financeYearEnd: {
    get: oc.input(zFinanceYearEndInput).output(zYearEnd),
    explain: oc.input(zFinanceYearEndExplainAsk).output(zYearEndNote),
  },
  // The expense variance card of the Tổng quan (#4392), every role, read only: get answers the flagged expense lines of one ended month against the month before and the average of the three
  // before it, with the suppliers or vouchers behind each; explain is the finance coworker's possible reason per flagged line, asked of the model outside any transaction, and a note that states a number,
  // a date or a name it was not given is dropped.
  financeExpenseVariance: {
    get: oc.input(zFinanceExpenseVarianceInput).output(zFinanceExpenseVariance),
    explain: oc.input(zFinanceExpenseVarianceExplainAsk).output(zExpenseVarianceExplanation),
  },
  // Monthly operating expense budgets (Budget vs Actual, #7929, Wave 65a; Refs #7892) and recurring fixed-expense voucher drafts
  // + Ly finance.budget_alert (Wave 65b): get returns live posted 641/642/154 actuals vs manual caps or trailing 3-month defaults;
  // set/resetDefaults and template CRUD are R1 user-only writes for owners and admins; generateDrafts creates unposted voucher proposals
  // idempotently per (template_id, period_ym) requiring human approval; explain runs Ly outside any transaction with deterministic fallback.
  financeExpenseBudgets: {
    get: oc.input(zFinanceExpenseBudgetsGetInput).output(zFinanceExpenseBudgets),
    rollup: oc.input(zFinanceExpenseBudgetsRollupInput).output(zFinanceExpenseBudgetsRollup),
    explain: oc.input(zFinanceExpenseBudgetsExplainAsk).output(zBudgetAlertExplanation),
    set: oc.input(zFinanceExpenseBudgetSetInput).output(zFinanceExpenseBudgetSaved),
    resetDefaults: oc.input(zFinanceExpenseBudgetResetDefaultsInput).output(zFinanceExpenseBudgetResetDefaultsResult),
    templatesList: oc.input(zFinanceRecurringExpenseTemplatesListInput).output(zFinanceRecurringExpenseTemplatesList),
    templateSet: oc.input(zFinanceRecurringExpenseTemplateSetInput).output(zFinanceRecurringExpenseTemplateSaved),
    templateRemove: oc.input(zFinanceRecurringExpenseTemplateRemoveInput).output(zFinanceRecurringExpenseTemplateRemoved),
    generateDrafts: oc.input(zFinanceRecurringExpenseGenerateDraftsInput).output(zFinanceRecurringExpenseGenerateDraftsResult),
  },
  // The monthly review of posted entries that look unusual (#5182) on the Tổng quan: get answers the entries of one ended month that five rules flag (a second copy of an invoice, a manual voucher on a control
  // account, an amount far outside the usual range, an account never used with this party or kind of voucher, an entry typed on a day off), ranked and capped in SQL, every role, read only; explain is the finance
  // coworker's one possible thing to look at per hit, asked of the model outside any transaction, and a note that states a number, a date, a name or says the entry is wrong is dropped; review is a person's
  // audited, idempotent mark that a hit was looked at (owners, admins and members; it touches no ledger table).
  financeUnusualEntries: {
    get: oc.input(zFinanceUnusualEntriesInput).output(zFinanceUnusualEntries),
    explain: oc.input(zFinanceUnusualEntriesExplainAsk).output(zUnusualEntriesExplanation),
    review: oc.input(zFinanceUnusualEntryReviewInput).output(zFinanceUnusualEntryReviewOutput),
  },
  // The quarter in plain words (#5183), every role, read only: get answers the figures of one ended quarter of one legal entity (revenue, costs, profit, cash, receivables, payables, VAT or the household's tax,
  // stock) with their comparison labels; explain is the finance coworker's three to five sentences, each tied to one figure row, asked of the model outside any transaction from fixed labels only (no figure,
  // date, code or name), and a sentence that states a number, a date, a cause, a promise or advice is dropped.
  financeQuarterSummary: {
    get: oc.input(zFinanceQuarterSummaryInput).output(zFinanceQuarterSummary),
    explain: oc.input(zFinanceQuarterSummaryExplainAsk).output(zQuarterSummaryExplanation),
  },
  // The overdue receivables of a company by invoice with the longer bands of the year-end doubtful-debt review (#6881), every role, read only: a review aid, nothing is posted.
  // The staff advances (account 141) still open per person (#6916), every role, read only: who holds how much and since when; nothing is posted.
  // Slice 2 (#6927): settleCandidates lists eligible purchase documents deterministically; proposeSettle asks Ly outside any DB transaction to propose a batch <= open balance for human approval via journal voucher.
  financeStaffAdvances: {
    get: oc.input(zStaffAdvancesInput).output(zStaffAdvances),
    settleCandidates: oc.input(zAdvanceSettleCandidatesInput).output(zAdvanceSettleCandidates),
    proposeSettle: oc.input(zAdvanceSettleProposeInput).output(zAdvanceSettleProposal),
    prepareSettle: oc.input(zAdvanceSettlePrepareInput).output(zJournalVoucherRequest),
  },
  financeDebtOffset: {
    candidates: oc.input(zDebtOffsetCandidatesInput).output(zDebtOffsetCandidates),
    propose: oc.input(zDebtOffsetProposeInput).output(zJournalVoucherRequest),
  },
  // Universal multi-file intake dropzone, 3-tier classifier & batch approval (Wave 66a, #7989).
  financeIntake: {
    batchCreate: oc.input(zIntakeBatchCreateInput).output(zIntakeBatch),
    batchList: oc.input(z.object({ legalEntityId: zId.optional() })).output(z.array(zIntakeBatch)),
    batchGet: oc.input(z.object({ batchId: zId })).output(zIntakeBatchDetail),
    itemAdd: oc.input(zIntakeItemAddInput).output(zIntakeItemAddOutput),
    reclassify: oc.input(zIntakeReclassifyInput).output(zIntakeReclassifyOutput),
    movePeriod: oc.input(zIntakeMovePeriodInput).output(zIntakeMovePeriodOutput),
    approveBatch: oc.input(zIntakeApproveBatchInput).output(zIntakeApproveBatchOutput),
    ruleList: oc.input(z.object({ legalEntityId: zId.optional() })).output(z.array(zIntakeRule)),
    ruleDelete: oc.input(z.object({ id: zId })).output(z.object({ id: zId })),
    matchInvoiceAdjustment: oc.input(zInvoiceAdjustmentMatchInput).output(zInvoiceAdjustmentMatchOutput),
    efficiencySummary: oc.input(zIntakeEfficiencySummaryInput).output(zIntakeEfficiencySummary),
  },
  // Natural-language Ly action drafts with pre-filled navigation (Wave 68a, #8065): strictly read-only, zero writes.
  financeLy: {
    draftAction: oc.input(zLyActionDraftInput).output(zLyActionDraftOutput),
  },
  financeReceivableReview: {
    get: oc.input(zReceivableReviewInput).output(zReceivableReview),
  },
  // The payment status of CRM sales orders (1 to 100) as the books hold it (#9130, plan cross-app-deep-linking.md section 5.4), by finance.aging's rule: the chip of CRM Deals and the CS Inbox.
  // Owners, admins and members, users only, a whole-books scope only (SIGNAL_PARTIAL_VIEW_CODE, 403, and no amount otherwise). Read only.
  financeSalesOrders: {
    settlement: oc.input(zSalesOrderSettlementInput).output(zSalesOrderSettlement),
  },
  // The quarterly CIT estimate worksheet (#6710), every role, read only, a company only: get answers the profit before tax of the year to date, the estimated CIT at the rate of the dated table, the part this quarter
  // adds and what 3334 already holds, labelled an estimate; explain is the finance coworker's explanation in at most two sentences, asked of the model outside any transaction, and a text that states anything the
  // worksheet does not show is dropped. Ludy files nothing.
  financeCitEstimate: {
    get: oc.input(zFinanceCitEstimateInput).output(zFinanceCitEstimate),
    explain: oc.input(zFinanceCitEstimateExplainAsk).output(zCitEstimateExplanation),
    // What a person tells Ludy about one tax year of an entity (#6774): the founding date, the filed return's revenue, an expected revenue, the related-company flag (owners and admins, user actors only).
    setYearInput: oc.input(zCitYearInputSet).output(zCitYearInputSaved),
  },
  // Circular 78/96 Form 01/TNDN (purchases without invoice / zero VAT, Wave 70d, #8128), Foreign Contractor Tax (FCT-1, #8573), & Unified Tax Calendar Hub (Wave 5A-1, #9886).
  financeTax: {
    form01Tndn: oc.input(zForm01TndnInput).output(zForm01TndnReport),
    fctPeriod: oc.input(zFctPeriodInput).output(zFctPeriodReport),
    fctSuggest: oc.input(zFctSuggestInput).output(zFctSuggestResult),
    fctUpsert: oc.input(zFctUpsertInput.extend({ idempotencyKey: zId })).output(zFctAssessmentView),
    fctVoid: oc.input(zFctVoidInput.extend({ idempotencyKey: zId })).output(zFctVoidResult),
    taxCalendarHub: oc.input(zTaxCalendarHubInput).output(zTaxCalendarHubOut),
    taxCalendarBrief: oc.input(zTaxCalendarBriefInput).output(zTaxCalendarBriefOut),
  },
  // Ledger reports of a month, quarter or year (issue #321): the trial balance and the receivables and payables per
  // party, and the general ledger of one account. The Excel workbook is GET /api/export/ledger.xlsx?period=<period>.
  ledger: {
    period: oc.input(z.object({ period: zLedgerPeriod, legalEntityId: zId.optional() })).output(zLedgerReport),
    // offset and limit (1 to 500) ask for a window of the account's lines (#8172); without a limit every line comes back. total is the number of lines of the whole account, the figures are those of the whole account.
    account: oc.input(z.object({ period: zLedgerPeriod, accountCode: zAccountCode, legalEntityId: zId.optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(500).optional() })).output(zAccountLedger),
    // Issue #154: the DRAFT B01-DNN at the period's last day and B02-DNN for the period. The Excel workbook is
    // GET /api/export/statements.xlsx?period=<period>.
    statements: oc.input(z.object({ period: zLedgerPeriod, legalEntityId: zId.optional() })).output(zFinancialStatements),
    // Issue #920: what the HTKK XML of a year's statements (GET /api/export/statements-htkk.xml?year=<year>) would get
    // wrong or leave out, for the screen to say before the download.
    statementsHtkkCheck: oc.input(z.object({ year: zStatementsHtkkYear, legalEntityId: zId.optional() })).output(zStatementsHtkkCheck),
    // Issue #967: HTKK XML export with optional B03-DNN (PL_LCTTTT) cash flow appendix (records finance.statements.export).
    statementsHtkkExport: oc.input(z.object({ year: zStatementsHtkkYear, legalEntityId: zId.optional(), cashFlowMethod: zCashFlowMethod.optional() })).output(zStatementsHtkkExport),
    // Wave 7C-1A (#10958): line-item GL drilldown for B01/B02/B03 and metered PII-free Ly variance commentary.
    statementLineDrilldown: oc.input(zStatementLineDrilldownInput).output(zStatementLineDrilldown),
    statementVarianceCommentary: oc.input(zStatementVarianceCommentaryInput).output(zStatementVarianceCommentaryOut),
    // Wave 25-4 (#12903): deterministic Cash Basis P&L and Accrual-to-Cash Bridge.
    cashBasisPnl: oc.input(zCashBasisPnlInput).output(zCashBasisPnl),
  },
  // Period lock (#329): every member reads it; owners and admins lock the next month once it has ended; only owners
  // unlock the last locked month (R3: fresh MFA), with a reason. A retry with the same idempotencyKey returns the first
  // result.
  // The legal entities whose books the caller may see (#1280), default first: the finance screens show an entity picker
  // only when there is more than one, and pass the chosen legalEntityId to the calls that take one.
  bookEntities: {
    list: oc.output(z.array(zBookEntity)),
  },
  // Each legal entity locks its own months (#1280): legalEntityId as in zLegalEntityChoice.
  periodLock: {
    state: oc.input(zLegalEntityChoice.optional()).output(zPeriodLockState),
    lock: oc.input(zPeriodLockInput.extend({ idempotencyKey: zId })).output(zPeriodLockState),
    unlock: oc.input(zPeriodUnlockInput.extend({ idempotencyKey: zId })).output(zPeriodLockState),
  },
  // The regime of each legal entity's books (#1403): every member reads what is in force and why a switch is or is not possible; an owner chooses Circular 99 from a fiscal year start (R3, fresh MFA, after
  // saying the tax authority has been told) and an owner or an admin takes back a choice for a year nobody has posted in yet. A retry with the same idempotencyKey returns the first result.
  booksRegime: {
    state: oc.output(zBooksRegimeState),
    effective: oc.input(zBooksEffectiveInput.optional()).output(zBooksEffective),
    set: oc.input(zBooksRegimeSetInput.extend({ idempotencyKey: zId })).output(zBooksRegimeResult),
    configureGlobal: oc.input(zBooksConfigureGlobalInput.extend({ idempotencyKey: zId })).output(zBooksConfigureGlobalResult),
    cancel: oc.input(zBooksRegimeCancelInput.extend({ idempotencyKey: zId })).output(zBooksRegimeResult),
  },
  // Circular 58/2026/TT-BTC micro-enterprise opt-in profile (#8905, TT58-1), Draft/Preview B01-DNSN & B02-DNSN
  // statements (#8906, TT58-2), and S1-DNSN..S3b-DNSN simplified books + streaming Excel export (#8907, TT58-3;
  // parent #8461). Every role reads; owners and admins write append-only profile rows (R1, audited).
  tt58: {
    profileGet: oc.input(zTt58ProfileGetInput.optional()).output(zTt58ProfileView),
    profileSet: oc.input(zTt58ProfileSetInput.extend({ idempotencyKey: zId })).output(zTt58ProfileView),
    statements: oc.input(zTt58StatementsInput).output(zTt58StatementsView),
    exportStatementsXlsx: oc.input(zTt58StatementsInput).output(zTt58StatementsExportXlsxOutput),
    books: oc.input(zTt58BooksInput).output(zTt58BooksView),
    exportBookXlsx: oc.input(zTt58BookExportXlsxInput).output(zTt58BookExportXlsxOutput),
  },
  // The register of fixed assets and prepaid costs (#919): every member reads it with what each asset has posted and
  // what is left; owners, admins and members add an entry (from an approved purchase line or by hand) and stop one
  // early. A month's depreciation is asked for with inbox.request (finance.depreciation.record). The Excel workbook is
  // GET /api/export/fixed-assets.xlsx. A retry with the same idempotencyKey returns the first result.
  fixedAssets: {
    list: oc.input(zLegalEntityChoice.optional()).output(z.array(zFixedAsset)),
    // The purchase lines of the entity booked to 211, 213 or 242 that no register entry names (#6641): what to enter next, each with the line's cost and account. Every member reads it, as the register.
    unregistered: oc.input(zLegalEntityChoice.optional()).output(zUnregisteredAssets),
    // The brought-forward depreciation of the register set against account 214 of the opening entry (#6792): the totals per account, where they differ and the assets registered against another opening date. null when
    // the register has no brought-forward asset. Every member reads it; nothing is refused.
    openingCheck: oc.input(zLegalEntityChoice.optional()).output(zFixedAssetOpeningCheck.nullable()),
    create: oc.input(zFixedAssetCreate.extend({ idempotencyKey: zId })).output(z.object({ assetId: zId })),
    end: oc.input(zFixedAssetEnd.extend({ idempotencyKey: zId })).output(zFixedAssetEndResult),
    // Circular 45/2013/TT-BTC Capitalization Guard (#10815): read-only detector for direct-expensed >= 30M fixed
    // asset candidates and 10M-30M prepaid/CCDC candidates with optional metered PII-free Ly classification and
    // pre-built human-approved journal voucher reclassification drafts.
    capitalizationGuard: oc.input(zCapitalizationGuardInput.optional()).output(zCapitalizationGuardReport),
    // Monthly schedule advisor & pre-flight anomaly summary for fixed assets (214/1510) and prepaid costs (242/1300) (#13048).
    depreciationPreflight: oc.input(zDepreciationPreflightInput.optional()).output(zDepreciationPreflightReport),
  },
  // Fiscal year archive packages (#922), owners only: list them, and ask for one (R3: fresh MFA) for a year whose
  // months are all locked. The package is GET /api/finance-archive/<year>/manifest and /api/finance-archive/<year>/<sha256>
  // (a part), and GET /api/finance-archive/<year>/verify checks it (zYearArchiveVerification).
  yearArchive: {
    list: oc.output(zYearArchives),
    build: oc.input(z.object({ year: zArchiveYear, idempotencyKey: zId })).output(zYearArchive),
  },
  // Period SHA-256 WORM archive manifests (#8733, BRIEF-2), owners only: build (R2) and read the recorded
  // ludy-period-archive-v1 manifest for a locked month. Download and tamper verification live at
  // GET /api/finance-archive/period/:month/manifest and GET /api/finance-archive/period/:month/verify.
  periodArchive: {
    get: oc.input(z.object({ period: zMonth, legalEntityId: zId.optional() })).output(zPeriodArchive.nullable()),
    build: oc.input(z.object({ period: zMonth, legalEntityId: zId.optional(), idempotencyKey: zId })).output(zPeriodArchive),
  },
  // Bank statements (#326): owners, admins and members import a bank's export into an account's statement lines
  // (preview writes nothing; import stores the new and ambiguous lines); every member reads them, each with its state
  // (open, proposed as a voucher, settled by one). A retry with the same
  // idempotencyKey returns the first result.
  bank: {
    preview: oc.input(zBankStatementImport).output(zBankImportPreview),
    parsePdf: oc.input(zBankStatementParsePdfInput).output(zBankStatementParsePdfResult),
    import: oc.input(zBankStatementImport.extend({ idempotencyKey: zId })).output(zBankImportResult),
    // A statement read from a file sent by email or dropped in the Inbox (#2142) waits, staged, for a member: statementConfirm
    // (owners, admins, members; R1, audited) stores its lines once, on the account its account number is mapped to, and
    // statementReject skips it, storing nothing. STATEMENT_NOT_STAGED (409) when it was already decided or read again;
    // STATEMENT_MAPPING_CHANGED (409) when its account is no longer mapped to the same bank account.
    statementConfirm: oc.input(z.object({ fileId: zId, idempotencyKey: zId })).output(zBankImportResult),
    statementReject: oc.input(z.object({ fileId: zId, idempotencyKey: zId })).output(z.object({ fileId: zId })),
    // The staged statement's lines as they stand against the account now (#2191), conflicts first: each line with its
    // reference, and for a conflict the line the account already holds under that reference. Owners, admins, members;
    // STATEMENT_NOT_STAGED (409) once it was decided or read again.
    statementLines: oc.input(z.object({ fileId: zId })).output(zStatementLines),
    lines: oc.input(z.object({ bankAccount: zAccountCode, period: zLedgerPeriod, legalEntityId: zId.optional() })).output(zBankLines),
    // The statement lines of all of a legal entity's bank and card accounts in a range whose description holds one of `terms`
    // as whole words (marks and case set aside), newest first, at most BANK_PLATFORM_LINES_LIMIT (`truncated` says more
    // exist): what Ads shows beside a month's spend (slice D2). Read only; owners, admins, members and viewers, as `lines`.
    platformLines: oc
      .input(z.object({ from: zLocalDate, to: zLocalDate, terms: z.array(z.string().min(2).max(60)).min(1).max(8), legalEntityId: zId.optional() }))
      .output(zBankPlatformLines),
    // The báo Có or báo Nợ a line makes and the party it is probably about (#326, stage 2a), for the voucher form; the
    // voucher itself is asked for with inbox.request (finance.voucher.record, bankLineId set). Owners, admins and
    // members, who may ask for vouchers.
    lineVoucher: oc.input(z.object({ bankLineId: zId })).output(zBankLineVoucher),
    // The payroll payments a money-out line may be, by amount (#2532); owners and admins.
    payrollMatch: oc.input(z.object({ bankLineId: zId })).output(zBankPayrollMatch),
    // Batched lookup of payroll payments across up to 100 open money-out bank lines (#8170); owners and admins.
    payrollMatches: oc.input(zBankPayrollMatchesInput).output(zBankPayrollMatches),
    // The approved supplier payments a money-out line may be, by amount and the rules of the payment (#3700 S3c); owners and admins. The settlement is asked for with inbox.request.
    supplierMatch: oc.input(z.object({ bankLineId: zId })).output(zBankSupplierMatch),
    // Batched lookup of approved supplier payments across up to 100 open money-out bank lines (#8170); owners and admins.
    supplierMatches: oc.input(zBankSupplierMatchesInput).output(zBankSupplierMatches),
    // Multi-invoice reconciliation (#9176): one line over several open invoices of a party (1-N) or several lines over one (N-1).
    // Read only; owners, admins and members. Returns one voucher request per line, asked for with inbox.request
    // (finance.voucher.record); BANK_MULTI_MATCH_INVALID (422) for an allocation over a line or an invoice.
    multiMatchCandidates: oc.input(zBankMultiMatchInput).output(zBankMultiMatch),
    // Completed non-confidential eSign envelopes whose frozen deposit amount and CK-<CODE> memo match an open money-in bank line (#4723). Read-only prefill hint, zero auto-posting.
    signDepositMatch: oc.input(z.object({ bankLineId: zId })).output(zBankSignDepositMatch),
    // Batched lookup of post-sign VietQR deposit matches across up to 50 open money-in bank lines (#4837).
    signDepositMatches: oc.input(zBankSignDepositMatchesInput).output(zBankSignDepositMatches),
    // Batched lookup of internal bank-to-bank transfer pairs and cash deposit/withdrawal hints across up to 50 open bank lines (#6764).
    internalTransferMatches: oc.input(zBankInternalTransferMatchesInput).output(zBankInternalTransferMatches),
    // Compare each 112* bank account's ledger balance with its last statement running balance at month end (#6771). Read only, no posting.
    balanceCheck: oc.input(zBankBalanceCheckInput).output(zBankBalanceCheck),
    // The coworker's one line on why a line may be one of those payments (#2532): code decided, the model only words it; no text when AI is off, busy, over budget or refused.
    payrollExplain: oc.input(zBankPayrollExplainAsk).output(zBankPayrollExplanation),
    // The coworker's one sentence on why a money-in bank line matches a signed envelope deposit (#4723), from non-PII facts only.
    signDepositExplain: oc.input(zBankSignDepositExplainAsk).output(zBankSignDepositExplanation),
    // The coworker's one sentence on an open line the matcher could not settle: several candidates, or none stands out (#4219). Code listed the candidates, the model only words it; no text when AI is off, busy, over budget or refused.
    candidatesLine: oc.input(zBankCandidatesLineAsk).output(zBankCandidatesLine),
    accountSuggest: oc.input(zBankAccountSuggestionAsk).output(zBankAccountSuggestion),
    // The open lines of an account and period whose party is named by its tax code or an invoice of the amount, with
    // the voucher each makes (stage 2b); the SPA asks for them one by one with inbox.request. Owners, admins and members.
    suggestions: oc.input(z.object({ bankAccount: zAccountCode, period: zLedgerPeriod, legalEntityId: zId.optional() })).output(z.array(zBankLineVoucher)),
    // How well reconciliation works over the lines imported in the last 30, 60 or 90 days (#14426). Every member; the AI cost for owners and admins.
    reconciliationSummary: oc.input(zBankReconciliationSummaryInput).output(zBankReconciliationSummary),
    // The open lines of an account and period sorted into a clean group (one exact candidate, no warning: ask for and approve
    // together) and lines that need a look, each with why (#2385). Deterministic; the SPA asks for the clean lines' vouchers
    // with inbox.request and approves them with inbox.approveMany. Owners, admins and members.
    matchGroups: oc.input(z.object({ bankAccount: zAccountCode, period: zLedgerPeriod, legalEntityId: zId.optional() })).output(zBankMatchGroups),
    // The lines a voucher settles in a period (all accounts, or one), with the voucher, who approved it and how its party
    // was found (#2385). Every member.
    matched: oc.input(z.object({ bankAccount: zAccountCode.optional(), period: zLedgerPeriod, legalEntityId: zId.optional() })).output(zBankMatched),
    // The open lines per bank account, for the Inbox (stage 2b). Every member.
    openLines: oc.input(zLegalEntityChoice.optional()).output(zBankOpenLines),
    // Already-posted unlinked bank vouchers matching an open bank line (#8168). Owners, admins and members.
    linkableVouchers: oc.input(z.object({ bankLineId: zId })).output(zBankLinkableVouchers),
    // Link an open bank statement line to an already-posted bank voucher (#8168). R1; owners, admins and members.
    linkVoucher: oc.input(zBankLinkVoucherInput).output(zBankLinkVoucherResult),
    // Net-of-fee bank settlement (#10432, Wave 6B-1): deterministic candidate finder and R1 settlement proposal
    // command queuing a human-approved finance.voucher.record proposal (R3, four-eyes, fresh MFA on approval).
    feeSettlementCandidates: oc.input(zBankFeeSettlementCandidatesInput).output(zBankFeeSettlementCandidates),
    matchWithFee: oc.input(zBankMatchWithFeeInput.extend({ idempotencyKey: zId })).output(zBankMatchWithFeeResult),
    // Soft-unlink a bank statement line from its linked voucher (#8168). R1; owners, admins and members.
    unlinkVoucher: oc.input(zBankUnlinkVoucherInput).output(zBankUnlinkVoucherResult),
  },
  // Bank feeds (ADR-0039, #2044): a connection's accounts mapped to the org's bank accounts. Every member lists the
  // mappings of the entities they read; owners and admins connect, map and unmap. Read-only feeds: nothing here moves
  // money.
  bankFeeds: {
    accounts: oc.output(z.array(zBankFeedAccountView)),
    // The org's live bank feed connections with their status, mapped accounts or not, for the Settings card (#2099).
    // Owners and admins.
    connections: oc.output(z.array(zBankFeedConnectionView)),
    // The offline sandbox feed, when the deployment enables it (BANK_FEED_SANDBOX): a login of its own each time. The
    // worker lists the accounts it reaches (listed), to map.
    connectSandbox: oc.input(z.object({ displayName: z.string().trim().min(1).max(200) })).output(z.object({ connectionId: zId })),
    // A Tingee account, when the deployment enables it (BANK_FEED_TINGEE): the org's own Client ID and Secret Token, tested with one read call, then sealed. Owners and admins. The worker lists the
    // accounts it reaches (listed), to map. Read-only: Tingee's payment endpoints are never called.
    connectTingee: oc.input(zBankFeedConnectTingee).output(z.object({ connectionId: zId })),
    // Stateless pre-save probe for an unsaved Tingee draft (#8835): owner/admin only, fixed origin via guardedRequest, rate-limited, zero DB writes, never echoes secrets.
    testTingee: oc.input(zBankFeedTestTingee).output(zConnectorProbeResult),
    // A SePay account, when the deployment enables it (BANK_FEED_SEPAY): the API token the org made in its own SePay dashboard (and optionally its webhook's Secret Key), tested with one read call, then sealed. Owners and admins.
    // The worker lists the accounts it reaches (listed), to map. Read-only: only SePay's two read endpoints are ever called.
    connectSepay: oc.input(zBankFeedConnectSepay).output(z.object({ connectionId: zId })),
    // Stateless pre-save probe for an unsaved SePay draft (#8835): owner/admin only, fixed origin via guardedRequest, rate-limited, zero DB writes, never echoes secrets.
    testSepay: oc.input(zBankFeedTestSepay).output(zConnectorProbeResult),
    // Connects a Wise Business read-only API token (Wave 26-2, #12947).
    connectWise: oc.input(zBankFeedConnectWise).output(z.object({ connectionId: zId })),
    // Connects a Stripe restricted read-only key (rk_live_ or rk_test_; Wave 26-2, #12947).
    connectStripe: oc.input(zBankFeedConnectStripe).output(z.object({ connectionId: zId })),
    // Starts a read-only Plaid Link session with one-time CSRF state bound to org + user (Wave 26-2, #12947).
    plaidLinkStart: oc.input(zBankFeedPlaidLinkStart).output(zBankFeedPlaidLinkStartResult),
    // Completes a read-only Plaid Link session: consumes CSRF state, exchanges public_token, and seals access_token.
    plaidLinkComplete: oc.input(zBankFeedPlaidLinkComplete).output(z.object({ connectionId: zId })),
    // Lists UK/EU Open Banking institutions available through GoCardless Bank Account Data for a country.
    gocardlessInstitutions: oc.input(zBankFeedGocardlessInstitutions).output(z.array(zBankFeedGocardlessInstitution)),
    // Starts a read-only GoCardless Bank Account Data OAuth requisition bound to a one-time CSRF state nonce.
    gocardlessStart: oc.input(zBankFeedGocardlessStart).output(zBankFeedGocardlessStartResult),
    // Completes a GoCardless Bank Account Data OAuth callback: consumes CSRF state, verifies linked status, and seals requisition.
    gocardlessComplete: oc.input(zBankFeedGocardlessComplete).output(z.object({ connectionId: zId })),
    // The accounts a connection reaches, as the worker last listed them.
    listed: oc
      .input(z.object({ connectionId: zId }))
      .output(z.array(z.object({ externalAccountId: z.string(), displayName: z.string(), currency: zBankFeedCurrency.nullable().optional(), listedAt: z.string() }))),
    // The webhook hook key of a connection whose provider signs notices with the customer's own secret (Tingee, #4203): makes the hook or replaces its key, and answers the key once (only its SHA-256 is kept; the old address stops at
    // once). No idempotency key: a replay would hand the secret out again. Owners and admins.
    hookSet: oc.input(zBankFeedHookSet).output(zBankFeedHookCreated),
    // The hook's status (made, rotated, last notice, notices refused in the hour, stopped), never its key. Owners and admins.
    hook: oc.input(zBankFeedHookSet).output(zBankFeedHookStatus),
    map: oc.input(zBankFeedMap.extend({ idempotencyKey: zId })).output(z.object({ feedAccountId: zId })),
    unmap: oc.input(z.object({ feedAccountId: zId, idempotencyKey: zId })).output(z.object({ feedAccountId: zId })),
    // Disconnects a bank feed connection (owners and admins, #4382): revokes the connection, drops its sealed credential,
    // invalidates its webhook address, and prunes cached listed accounts while keeping mapped accounts and imported bank lines.
    disconnect: oc.input(zBankFeedDisconnect.extend({ idempotencyKey: zId })).output(z.object({ connectionId: zId, status: z.literal('revoked') })),
  },
  // The numbers of the org's bank accounts (#2183): owners and admins record the digits a bank statement names on a bank
  // account of an entity (set), list them and remove one (clear), so a statement that arrives by email or in the Inbox
  // finds its account without a bank feed. A number belongs to one bank account of an org: BANK_ACCOUNT_NUMBER_TAKEN
  // (409) when it is on another one, here or as a bank feed mapping, whether or not the caller may read that row.
  bankAccountNumbers: {
    list: oc.output(z.array(zBankAccountNumberView)),
    set: oc.input(zBankAccountNumberSet.extend({ idempotencyKey: zId })).output(z.object({ id: zId })),
    clear: oc.input(z.object({ id: zId, idempotencyKey: zId })).output(z.object({ id: zId })),
  },
  // Custom Excel export templates (Wave 66c, #7990; Wave 68b, #8066): built-in presets, org-scoped profiles, and AI-assisted draft suggest.
  exportTemplates: {
    list: oc.input(zExportTemplateListInput.optional()).output(zExportTemplateListResult),
    create: oc.input(zExportTemplateCreate).output(zExportTemplate),
    update: oc.input(zExportTemplateUpdate).output(zExportTemplate),
    delete: oc.input(zExportTemplateDelete).output(z.object({ removed: z.boolean() })),
    suggest: oc.input(zExportTemplateSuggestInput).output(zExportTemplateSuggestResult),
  },
  // MISA 5-catalog master sync (Wave 33-1, Refs #13538; backend #13401): lightweight summaries, bounded preview,
  // verified purpose='import' .xlsx upload -> ludy-extract sandbox -> Runtime.execute, and per-slot clear.
  financeMisaCatalog: {
    list: oc.input(zMisaCatalogListInput.optional()).output(z.array(zMisaCatalogSlotSummary)),
    get: oc.input(zMisaCatalogGetInput).output(zMisaCatalogSlotView.nullable()),
    uploadAndSync: oc.input(zMisaCatalogUploadAndSyncInput).output(zMisaCatalogUploadAndSyncResult),
    clear: oc.input(zMisaCatalogClearInput).output(zMisaCatalogClearResult),
  },
  // Stateless 1-click Test-Before-Save integration probes (Wave 66c, #7990): owners and admins test credentials in memory before saving.
  integrationProbes: {
    test: oc.input(zIntegrationProbeInput).output(zIntegrationProbeResult),
  },
  // Accounting Workbench live pending queue counts (Wave 69a, #8102): read-only, scoped by org and legal entity.
  financeWorkbench: {
    summary: oc.input(zFinanceWorkbenchSummaryInput.optional()).output(zFinanceWorkbenchSummary),
  },
  // MISA-style Risk Control hub summary (Wave 70a, #8125): read-only, scoped by org and legal entity.
  financeRiskControl: {
    summary: oc.input(zFinanceRiskControlSummaryInput).output(zFinanceRiskControlSummary),
  },
  // Reversed & Voided Voucher Recovery Hub (Wave 70c, #8127): read-only, scoped by org and legal entity.
  financeRecovery: {
    voidedList: oc.input(zFinanceRecoveryVoidedListInput.optional()).output(zFinanceRecoveryVoidedListResult),
  },
  // Standalone TK 141 Employee Advances (#10102, Wave 5C-B1; Refs #10099): zero ludy_hr dependency.
  // Approval runs through inbox.request (command finance.advance_request.approve) -> R3 ledger posting.
  advanceRequests: {
    create: oc.input(zAdvanceRequestCreateInput).output(zEmployeeAdvanceView),
    cancel: oc.input(zAdvanceRequestCancelInput).output(zEmployeeAdvanceView),
    list: oc.input(zAdvanceRequestListInput.optional()).output(zAdvanceRequestListResult),
    get: oc.input(zAdvanceRequestGetInput).output(zEmployeeAdvanceView.nullable()),
  },
  // Standalone Multi-line Expense Claims / Advance Settlements & Direct Reimbursements (#10102, Wave 5C-B1; Refs #10099).
  // Approval runs through inbox.request (command finance.expense_claim.approve) -> R3 ledger posting + 5M VND non-cash VAT gate.
  expenseClaims: {
    create: oc.input(zExpenseClaimCreateInput).output(zExpenseClaimDetailView),
    cancel: oc.input(zExpenseClaimCancelInput).output(zExpenseClaimDetailView),
    list: oc.input(zExpenseClaimListInput.optional()).output(zExpenseClaimListResult),
    get: oc.input(zExpenseClaimGetInput).output(zExpenseClaimDetailView.nullable()),
  },
  // Accounting Partner Connect Slice 3 (#11761, Refs #11267, ADR-0070): configurable partner directory,
  // tenant-scoped OAuth 2.1 partner grants, 1-click instant revoke, and immutable access audit log.
  financePartnerConnect: {
    partnerDirectory: oc.input(z.strictObject({}).optional()).output(zAccountingPartnerDirectory),
    partnerGrantList: oc.input(z.strictObject({}).optional()).output(z.array(zPartnerGrantListItem)),
    partnerGrantRevoke: oc.input(zPartnerGrantRevokeInput).output(zPartnerGrantRevokedOutput),
    partnerAuditList: oc.input(zPartnerAuditListInput.optional()).output(z.array(zPartnerAuditListItem)),
    partnerInbox: oc.input(zPartnerInboxInput.optional()).output(zPartnerInboxResponse),
    partnerDocumentRequestFulfill: oc.input(zPartnerDocumentRequestFulfillInput).output(zPartnerDocumentRequestFulfillResult),
  },
  // Wave 33-3 (Refs #13540): read-only VN e-invoice pull preview & export lifecycle guard check.
  financeEinvoicePull: {
    preview: oc.input(zEInvoicePullPreviewInput).output(zEInvoicePullPreviewResult),
  },
  financeEinvoiceLifecycle: {
    checkExport: oc.input(zEInvoiceLifecycleCheckExportInput).output(zEInvoiceLifecycleCheckExportResult),
  },
};
