// oRPC implementation of @ludy/kernel-contract. Handlers only call the runtime (execute/query).
import { type DocumentRequestMatchCandidatesResult, type FinanceBooksHealthResult, type MessengerMessageSendResult } from '@ludy/kernel-contract';
import { randomBytes, randomUUID } from 'node:crypto';
import { implement, ORPCError } from '@orpc/server';
import { RPCHandler } from '@orpc/server/fetch';
import { ResponseHeadersPlugin } from '@orpc/server/plugins';
import type { Db } from '@ludy/db';
import { EXTRACT_LIMITS, encodePdfTransformInput, type ExtractClient } from '@ludy/extract-contract';
import { CALENDAR_OAUTH_PROVIDERS, DEFAULT_TIME_ZONE, MARKETPLACE_PLATFORM_KEYS, MARKETPLACE_PUSH_ADAPTERS, PARTY_SEARCH_LIMIT, PROJECT_PORTAL_PAGE_PREFIX, addTodoLocalDays, lintEmailCampaignContent, marketplaceHookAddress, marketplaceHookBaseUsable, MEETING_PLATFORM_CONNECT_PROVIDERS, canReadEventsWith, meetingPlatformBinding, COWORKER_ROSTER as COWORKERS, OAUTH_MAX_ACCOUNTS_PER_GRANT, calendarBinding, contract, isAdProviderId, isAdWriteProviderId, isOAuthMultiAccountProvider, vietnamToday, zEmailSegmentFilter, zonedDate } from '@ludy/kernel-contract';
import { SepayError, TingeeError, sandboxBankFeed, type BankFeedProvider } from '@ludy/bank-feed';
import { sepayConnectionKey } from './bank-feed-sepay-key.ts';
import { GithubError, type BitbucketClient, type GithubClient, type GitlabClient } from '@ludy/github';
import { githubHookKeyHash, githubOAuthStateDigest } from './projects-github-webhook.ts';
import { listeningHookKeyHash } from './social-listening-webhook.ts';
import { runSocialListeningAiTriage } from './social-listening-ai.ts';
import { getRuntimeExtractClient, runHrIdOcrAutofill } from './hr-id-ocr.ts';
import { hrReceiptOcrAi, runHrReceiptOcrAutofill, runHrStaffExpenseOcrAutofill } from './hr-receipt-ocr.ts';
import { RateLimiter } from './rate-limit.ts';
import { fetchChannelAvatarDataUrl } from './channel-avatar-fetch.ts';
import { dispatchMessengerVyMention, type MessengerVyResponder } from './messenger-vy.ts';
import { sandboxAdPlatform, sandboxWriteLogin, type AdPlatform } from '@ludy/ad-platform';
import { EInvoiceProviderError, SANDBOX_EINVOICE_SECRET, type ConnectionState, type EInvoiceProvider } from '@ludy/einvoice';
import { EMAIL_DKIM_PROVIDER, MAX_SENDER_DOMAINS_PER_ORG, newDomainMaterial, normalizeCampaignSubject, normalizeDomain } from '@ludy/mod-email';
import {
  executeBigQueryLiveQuery,
  unconfiguredBigQueryClient,
  type BigQueryClientPort,
} from '@ludy/mod-analytics';
import {
  STARTER_CONTRACT_TEMPLATES,
  STARTER_TEMPLATE_CATALOG,
  assertSignCaProviderAllowed,
  buildDeterministicStarterVariables,
  neutralizeContractInputText,
  renderStarterContractPdf,
  validateSignaturePngBase64,
} from '@ludy/mod-sign';
import { SANDBOX_CA_SECRET, createSandboxCaAdapter } from '@ludy/sign';
import type { EmailApiPlaygroundPreviewResult, EmailApiPlaygroundTestSendResult, EmailBlock, EmailCampaignDetail, EmailCampaignSendTimeSuggestion, EmailLintResult, EmailSequenceFunnel, EmailTemplateLocale, EmailTopicList, EmailWebhookDeleteResult, EmailWebhookDeliveriesResult, EmailWebhookListResult, EmailWebhookPingResult, EmailWebhookRecord, EmailWebhookReplayResult, MyWork, OrgApiKeyListResult, OrgApiKeyRecord, PartyChoice, ProjectAutomationProposalView, ProjectCreateFromCrmQuoteResult, ProjectCreateFromTemplateResult, ProjectPortalLinkMutateResult, SignApiKeyListResult, SignApiKeyRecord, SignCaConnectionRecord, SignCaSettingsResult, SignDepositProfileContract, SignWebhookDeleteResult, SignWebhookDeliveriesResult, SignWebhookListResult, SignWebhookPingResult, SignWebhookRecord, TodayItem } from '@ludy/kernel-contract';
import type {
  ContactProfileExtractSourceOutput,
  CrmEnrichmentApplyOutput,
  CrmEnrichmentConnectorListOutput,
  CrmEnrichmentConnectorRemoveOutput,
  CrmEnrichmentCoverageOutput,
  CrmEnrichmentExternalProposalDecideOutput,
  CrmEnrichmentExternalProposalListOutput,
  EnrichmentConnectorSummary,
  EnrichmentBatchRunGetOutput,
  EnrichmentBatchRunSummary,
  EnrichmentBatchRunsListOutput,
  EnrichmentBatchScheduleOutput,
  McpWakeView,
  MeetingHookView,
  MeetingResearchSourceOutput,
} from '@ludy/kernel-contract';
import { noCredentialBroker } from './credentials.ts';
import { makePairingCode } from './mcp-endpoint.ts';
import { assertWakeHostPublic, makeWakeSecret, type WakeResolve } from './mcp-wake-setup.ts';
import { adLaunchCapable } from './ads-launch-capable.ts';
import { markableDetail, markableListed } from './conversation-sender-mark.ts';
import { makeHookSecret } from './meeting-hook-setup.ts';
import { makeSignWebhookSecret } from './sign-hook.ts';
import { makeEmailWebhookSecret } from './email-hook.ts';
import { sealSignSmsWebhookSecret } from './sign-messaging.ts';
import { handleSignDriveImportStart, handleSignDriveImportStatus } from './sign-drive-rpc.ts';
import { signDealBookingToken, type DealBookingKeyBroker } from './deal-booking-token.ts';
import {
  parseGitItemUrl,
  type GithubBindingGetResult,
  type GithubBindingSaveResult,
  type GithubHookSetResult,
  type GithubLinkPrepareResult,
  type GithubTaskLinkView,
} from '@ludy/kernel-contract';
import type { BankAccountSuggestRead, BankLineVoucher, MarketplaceColumnsStatus, AdAccountView, AdsChange, AdsChangeRequest, ConversationDetail, ConversationListed, BankPayrollMatch, BankSignDepositMatch, ConversationEvent, EInvoiceConnection, EInvoiceCorrectionRate, MisaAmisConnection, EInvoiceReasonSource, StockSurplusSource, StockCostingView, StockTransferSuggestSource, StockLotExpiringResult, EInvoiceSeriesTemplate, ChatPreview, CashForecast, FinanceExpenseVariance, FinanceExpenseBudgets, FinanceExpenseBudgetSaved, FinanceExpenseBudgetResetDefaultsResult, FinanceRecurringExpenseTemplatesList, FinanceRecurringExpenseTemplateSaved, FinanceRecurringExpenseTemplateRemoved, FinanceRecurringExpenseGenerateDraftsResult, FinanceUnusualEntries, FinanceHomeMoney, FinanceOverview, FinancePeriodicChecklist, FinanceRecoveryVoidedListResult, FinanceRiskControlSummary, CostingProfitabilityReportOut, FinanceWorkbenchSummary, HouseholdQtt, MonthClose, YearEnd, FxRevaluation, HrPayslip, HrRunSheet, HrRunSummary, MarketplaceBalance, MarketplaceConnection, MarketplaceStockListing, MarketplaceStockListingSaveResult, MarketplaceStockPreview, MarketplaceStockPushBatchDetailResult, MarketplaceStockPushBatchSummaryResult, MarketplaceStockPushQueuedResult, MarketplaceStockWritebackSetResult, MarketplaceFacts, SupplierPayableList, PaymentReminderDraft, PaymentReminderSent, TodayList, VatLateSource, VatWorkingSource, WeeklyFigures } from '@ludy/kernel-contract';
import { briefAnswer } from './today-brief.ts';
import { weeklyAnswer } from './today-weekly.ts';
import { CalDavAdapter, calDavSecretOf, type CalendarAdapter, type ConnectedAccount, type ConnectorProviderId, type MeetingPlatformAdapter, BlueskyError, ConnectorError, MeetingPlatformConsentError, MeetingPlatformError, hasOAuth, blueskyLogin, connectBluesky, connectDiscord, connectMastodon, connectTelegram, connectWhatsApp, connectWordPress, discordLogin, mastodonLogin, telegramLogin, whatsappLogin, wordpressLogin, newOAuthAttempt, oauthStateComments, oauthStateHash, parseOAuthHubRef, sandbox, sandboxNoticeBody, type OAuthConnector, type OAuthHubClient } from '@ludy/channel';
import {
  ALT_TEXT_IMAGE_MAX_BYTES,
  ALT_TEXT_IMAGE_TYPES,
  ProofreadChangedError,
  SummaryFigureError,
  type DraftRequest,
  type DraftResult,
  type EmailWriter,
  type EmailWriterBlock,
  type ScheduleReading,
  type ScheduleWindow,
  type SchedulingReader,
  type SocialListeningAiTriageCheckResult,
  type SocialListeningAiTriageInput,
  type SocialWriter,
  type WriterChannel,
} from '@ludy/agent';
import { CAPABILITIES, isProvider as isSocialProvider, strictestAltTextLimit } from '@ludy/mod-social/contract';
import {
  SOCIAL_LISTENING_BINDING_PROVIDER,
  type SocialListeningSource,
} from '@ludy/kernel-contract';
import { channelNotAllowed, maskSecretHint, periodSummaryInput, voiceNotes, type BrandVoice, type LabelSuggestContext, type PeriodSummaryData } from '@ludy/mod-social';
import {
  TAX_LOOKUP_QUOTA_WARN_PERCENT,
  TAX_LOOKUP_TIMEOUT_MS,
  TODAY_WEEKLY_READ,
  TaxLookupUpstreamError,
  caldavUrlHashes,
  clientOverviews,
  createOrg,
  isHouseholdTaxLookupResult,
  safeIsWelcomeMailPending,
  listUserExternalOrgs,
  myOrgs,
  offTaxLookupProvider,
  previewInvite,
  revokeOwnSessionsWithoutOrg,
  sessionOrgs,
  syncUserExternalOrgs,
  upstreamAuth,
  type AcceptedInvite,
  type BulkApproveResult,
  type ChannelConnectInput,
  type ChannelConnectionView,
  type PartyTaxLookupPrepareResult,
  type TaxLookupResult,
  type ContactCandidates,
  type DirectMail,
  type IntentSource,
  type OrgSummary,
} from '@ludy/kernel';
import type {
  HrContractConversionHubResult,
  HrOffboardingSettlementHubResult,
  HrPayrollBhxhReconcileResult,
  HrPayrollCloseHubAiStatusResult,
  HrPayrollCloseHubResult,
  HrPayrollGlReconcileResult,
  HrSelfHubAiStatusResult,
  HrSelfHubReadResult,
  HrTeamManagerConsoleAiStatusResult,
  HrTeamManagerConsoleResult,
  HrPayrollPitAnnualReconcileResult,
  HrPayrollVarianceAiSource,
  OriginalRemedy,
  PartyTaxLookupResult,
} from '@ludy/kernel-contract';
import { getPartyTaxLookupAdapter } from './tax-lookup-casso.ts';
import { runContactImportTaxLookup } from './tax-lookup-import.ts';
import {
  analyzeCompanyDossierFromBase64,
  getSharedTaxLookupLimiter,
  getSharedWebsiteProbe,
  registerRuntimeCompanyDossierAi,
  type CompanyDossierAi,
} from './crm-company-dossier.ts';
import type { z } from 'zod';
import type { CompanyCandidates, ConversationAutoDraft, ConversationTaskTitleSourceOutput, QuoteDecided, zAgentBudget, zAgentTemplate, zAiMeter, zAiUsageReport, zSignEnvelopeDetail, zSignTemplateDetail, zTask } from '@ludy/kernel-contract';
import { attestSentQuoteLogoPdf, readLogoImage, renderQuotePdf, type DealInsightsSourceOutput, type EnrichmentAiSourceOutput, type FollowupSource, type MeetingBriefSource, type QuoteDocumentData, type SuggestedSlots } from '@ludy/mod-crm';
import type { MeetingResults, MeetingPortalUpdateSource, Notes, Transcript } from '@ludy/kernel-contract';
import type { ProjectAutomationDraftSource, ProjectAutomationVySuggestSource, ProjectBudgetHealthInputsSource, ProjectCommsAiDigestSource, ProjectCommsCheckinBlockerSummarySource, ProjectCustomFieldAiFillSource, ProjectCustomFieldAiSchemaSource, ProjectCycleSummarySource, ProjectDeliveryInsightsSource, ProjectGithubIssueMatchSource, ProjectGithubPrSummarySource, ProjectGoalAiCheckinSource, ProjectIssueTriageSuggestSource, ProjectMetaFieldsAiSchemaSource, ProjectOkrRiskBriefInputs, ProjectCashGapBriefInputs, ProjectExpenseCostAuditSource, ProjectTimeBillingAuditSource, ProjectChangeOrderDraftSource, ProjectMessengerThreadActionsSource, ProjectRetainerAdvisorInputs, ProjectPortfolioMarginAuditInputs, ProjectsMobileDailyBriefStatus, ProjectHandoverVyClientSummarySource, ProjectHandoverVyRetrospectiveSource, ProjectTaskBulkTriageSource, SopPlaybookAdvisorInputs, ProjectCrmKickoffPlanSource, ProjectPortalFeedbackDigestSource, ProjectPortalReplyDraftSource, ProjectPortalDocReminderSource, ProjectEsignHandoffVyDraftSource, ProjectClientDeliveryBriefSource, ProjectPortalStatusDraftSource, ProjectPortfolioExecutiveBriefInputs, ProjectTriageAssistSource, ProjectTriageVyInputsSource, ProjectWeeklyStatusSource, ProjectWorkloadRebalanceAssistSource, RoadmapAiChangelogSource, RoadmapAiDedupeSource, RoadmapAiSignalMatchSource, ProjectPortalCashCsatVySource } from '@ludy/mod-projects';
import { enrichMeetingSignalMatchSource, starterPlaybookSopNotes } from '@ludy/mod-projects';
import { sql } from 'kysely';
import { AiBudgetExhaustedError, GITHUB_ISSUE_MATCH_CANDIDATES_MAX, withAiScope, type AiMeter, type BriefFacts, type BriefResult, type ProjectGithubIssueMatchCandidateInput, type WeeklyFacts, type WeeklyResult } from '@ludy/agent';
import { IntentCache, matchContacts, suggestIntents, type ConversationAi, type ConversationReader } from './conversations-ai.ts';
import { conversationTaskTitleAi, suggestConversationTaskTitleWithDy } from './conversation-task-ai.ts';
import { suggestCompanies, type CompanyAi } from './contact-company-ai.ts';
import { wordReminder, type ReminderAi } from './payment-reminder-ai.ts';
import { deliverZaloPaymentReminder, formatZaloReminderText } from './payment-reminder-zalo.ts';
import { followupWordingOf, type FollowupAi } from './followup-ai.ts';
import { meetingReminderWordsOf, type MeetingReminderAi } from './meeting-reminder-ai.ts';
import {
  draftMeetingPortalUpdateWithVy,
  enrichMeetingPortalUpdateSource,
  meetingPortalUpdateAi,
} from './meeting-portal-update-ai.ts';
import { minutesLink, postMinutesFromClick, saveMinutesChannel, type MinutesChatDeps } from './meeting-chat.ts';
import { HrChatSaveBudget, HrChatTestBudget, saveHrChatChannel, testHrChatChannel, type HrChatDeps } from './hr-chat-save.ts';
import { refreshMeetingSummaryNote, saveMeetingSummaryAsNote } from './notes-meeting-summary.ts';
import { saveMeetingActionItemsAsTodos } from './notes-meeting-todos.ts';
import { explainPayrollDiff, explainPayslip, explainSelfPayslip, flagMonth, prepareMonth, type PayrollAi, type PayrollExplainAi, type PayrollReads, type SelfPayrollExplainReads } from './payroll-coworker-ai.ts';
import { checkLaborReadiness, type LaborCheckAi, type LaborCheckPorts } from './labor-coworker-ai.ts';
import { generateRecruitingBrief, type RecruitingBriefAi, type RecruitingBriefPorts } from './recruiting-coworker-ai.ts';
import {
  generateAttendanceAnomaliesBrief,
  generateAttendanceImportAnomaliesBrief,
  type AttendanceAnomaliesAi,
  type AttendanceAnomaliesPorts,
} from './attendance-coworker-ai.ts';
import { draftProbationSummary, hrProbationAi, type HrProbationPorts } from './hr-probation-ai.ts';
import {
  generateHrStaffExpenseBrief,
  hrStaffExpenseAi,
  type HrStaffExpenseBriefPorts,
} from './hr-staff-expense-ai.ts';
import { askSelfHrPolicy, draftSelfHrRequest, hrSelfAi, type HrSelfAiPorts } from './hr-self-ai.ts';
import { hrSalaryAdvanceAi, summarizeSelfSalaryAdvance, type HrSalaryAdvancePorts } from './hr-salary-advance-ai.ts';
import { checkAddendumDraft, checkContractRenewalDraft, hrAddendumAi, type HrAddendumPorts, type HrContractRenewalPorts } from './hr-addendum-ai.ts';
import { draftOkrCheckinSummary, hrOkrAi, type HrOkrPorts } from './hr-okr-ai.ts';
import {
  draftOneOnOneSummary,
  hrStage8dAi,
  summarizePulseSurveyThemes,
  type HrStage8dPorts,
} from './hr-stage8d-ai.ts';
import {
  hrPayslipDeliveryAi,
  summarizePayslipDelivery,
  type HrPayslipDeliveryPorts,
} from './hr-payslip-delivery-ai.ts';
import {
  hrC12Ai,
  summarizeBhxhC12Reconciliation,
  type HrC12Ports,
} from './hr-c12-ai.ts';
import {
  generateCandidateEmailDraft,
  hrCandidateEmailAi,
  type HrCandidateEmailDraftPorts,
} from './hr-candidate-email-ai.ts';
import {
  hrAssetClearanceAi,
  summarizeEmployeeAssetClearance,
  type HrAssetClearancePorts,
} from './hr-asset-clearance-ai.ts';
import {
  hrCertificatesAi,
  summarizeEmployeeCertificates,
  type HrCertificatesPorts,
} from './hr-certificates-ai.ts';
import {
  hrEmployeeDocumentsAi,
  summarizeEmployeeDocumentsChecklist,
  type HrEmployeeDocumentsPorts,
} from './hr-employee-documents-ai.ts';
import {
  hrRecognitionDisciplineAi,
  summarizeEmployeeRecognitionDiscipline,
  type HrRecognitionDisciplinePorts,
} from './hr-recognition-discipline-ai.ts';
import {
  hrApprovalTriageAi,
  triageHrApprovalsWithLy,
  type HrApprovalTriagePorts,
} from './hr-approval-triage-ai.ts';
import {
  hrCandidateScreenAi,
  screenCandidateDraftWithLy,
  type HrCandidateScreenPorts,
} from './hr-candidate-screen-ai.ts';
import {
  draftHrReviewWithLy,
  hrReviewDraftAi,
  type HrReviewDraftPorts,
} from './hr-review-draft-ai.ts';
import {
  hrPitFinalizationAi,
  summarizeHrPitFinalizationWithLy,
  type HrPitFinalizationPorts,
} from './hr-pit-finalization-ai.ts';
import {
  checkHrContractorsWithLy,
  hrContractorAi,
  type HrContractorAiPorts,
} from './hr-contractor-ai.ts';
import {
  checkHrPreboardingWithLy,
  hrPreboardingAi,
  type HrPreboardingAiPorts,
} from './hr-preboarding-ai.ts';
import {
  checkHrShiftScheduleWithLy,
  hrShiftScheduleAi,
  type HrShiftScheduleAiPorts,
} from './hr-shift-schedule-ai.ts';
import {
  checkHrTimesheetFreezeWithLy,
  hrTimesheetFreezeAi,
  type HrTimesheetFreezeAiPorts,
} from './hr-timesheet-freeze-ai.ts';
import {
  hrPayrollVarianceAi,
  summarizeHrPayrollVarianceWithLy,
  type HrPayrollVarianceAiPorts,
} from './hr-payroll-variance-ai.ts';
import {
  explainHrPayrollGlReconcileWithLy,
  hrPayrollGlReconcileAi,
  type HrPayrollGlReconcileAiPorts,
} from './hr-payroll-gl-reconcile-ai.ts';
import {
  explainHrPayrollPitAnnualWithLy,
  hrPayrollPitAnnualAi,
  type HrPayrollPitAnnualAiPorts,
} from './hr-pit-annual-ai.ts';
import {
  explainHrPayrollBhxhReconcileWithLy,
  hrPayrollBhxhReconcileAi,
  type HrPayrollBhxhReconcileAiPorts,
} from './hr-bhxh-reconcile-ai.ts';
import {
  explainHrOffboardingBlockersWithLy,
  hrOffboardingBlockerAi,
  type HrOffboardingBlockerAiPorts,
} from './hr-offboarding-blocker-ai.ts';
import {
  hrContractConversionAi,
  runHrContractConversionAuditWithLy,
  type HrContractConversionAiPorts,
} from './hr-contract-conversion-ai.ts';
import {
  hrSelfHubAi,
  runHrSelfPayslipVarianceExplainWithLy,
  type HrSelfHubAiPorts,
} from './hr-self-hub-ai.ts';
import {
  hrPayrollCloseHubAi,
  runHrPayrollCloseAuditWithLy,
  type HrPayrollCloseHubAiPorts,
} from './hr-payroll-close-hub-ai.ts';
import {
  hrTeamManagerConsoleAi,
  runHrTeamManagerCoverageAdviseWithLy,
  type HrTeamManagerConsoleAiPorts,
} from './hr-team-manager-console-ai.ts';
import {
  generateShiftCoverageBrief,
  type ShiftCoverageAi,
  type ShiftCoveragePorts,
} from './hr-shifts-ai.ts';
import {
  generateHrExecutiveDigest,
  type ExecutiveDigestAi,
  type ExecutiveDigestPorts,
} from './hr-executive-ai.ts';
import {
  generateHrRaiseImpactSummary,
  type RaiseImpactAi,
  type RaiseImpactPorts,
} from './hr-raise-ai.ts';
import {
  generateAbsenceCoverageBrief,
  type AbsenceCoverageAi,
  type AbsenceCoveragePorts,
} from './hr-absence-ai.ts';
import {
  generateHrJdDraft,
  generateHrScorecardSummary,
  type HrJdDraftPorts,
  type HrScorecardSummaryPorts,
  type HrStage7fAi,
} from './hr-stage7f-ai.ts';
import type {
  HrAbsenceCoverageSnapshot,
  HrAttendanceAnomaliesSnapshot,
  HrCandidateCvResult,
  HrCandidateEraseResult,
  HrShiftCoverageSnapshot,
} from '@ludy/kernel-contract';
import type {
  HrAddendumCheckSource,
  HrAssetClearanceAiSource,
  HrCandidateCvMeta,
  HrCandidateEmailDraftSource,
  HrCertificateComplianceSource,
  HrContractRenewalCheckSource,
  HrEmployeeDocumentChecklistAiSource,
  HrExecutiveDigestSource,
  HrInviteDraftContext,
  HrLaborCheckSnapshot,
  HrOkrDraftSource,
  HrOneOnOneAiSource,
  HrPayslipDeliveryAiSource,
  HrProbationBriefSource,
  HrPulseThemeAiSource,
  HrRaiseImpactSource,
  HrRecognitionDisciplineAiSource,
  HrApprovalTriageAiSource,
  HrAppraisalReviewDraftSource,
  HrC12AiSource,
  HrContractorAiSource,
  HrPitFinalizationAiSource,
  HrPreboardingAiSource,
  HrShiftScheduleAiSource,
  HrTimesheetFreezeAiSource,
  HrRecruitingBriefSnapshot,
  HrRecruitingScreenSnapshot,
  HrSalaryAdvanceAiSource,
  HrScorecardSummarySnapshot,
  HrSelfAiStatusContext,
  HrSelfPolicySearchContext,
  HrStaffExpenseBriefSourceData,
} from '@ludy/mod-hr';
import { buildEngageInviteDraftResult } from '@ludy/mod-hr';
import { einvoiceAi, suggestEInvoiceDraft } from './einvoice-ai.ts';
import { einvoiceRateAi, explainCorrectionRate } from './einvoice-rate-ai.ts';
import { explainSurplus, stockSurplusAi } from './stock-surplus-ai.ts';
import { explainStockCosting, stockCostingAi } from './stock-costing-ai.ts';
import { stockTransferAi, suggestStockTransferWithLy } from './stock-transfer-ai.ts';
import { stockExpiryAi, summarizeStockExpiryWithLy } from './stock-expiry-ai.ts';
import {
  marketplaceStockAnomalyAi,
  summarizeMarketplaceStockAnomalyWithLy,
} from './marketplace-stock-anomaly-ai.ts';
import { einvoiceReasonAi, suggestCorrectionReason } from './einvoice-reason-ai.ts';
import { crmFollowupAi, draftCrmFollowup } from './crm-followup-ai.ts';
import { meetingBriefAi, prepareMeetingBrief } from './crm-meeting-brief-ai.ts';
import { meetingResearchAi, prepareMeetingResearch } from './crm-meeting-research-ai.ts';
import { contactProfileExtractAi, extractContactProfileWithDy } from './contact-profile-ai.ts';
import { crmEnrichmentAi, prioritizeCrmEnrichmentWithDy } from './crm-enrichment-ai.ts';
import {
  crmEnrichmentSignatureAi,
  runCrmEnrichmentSignatureRefinement,
} from './crm-enrichment-signature.ts';
import { pipelineInsightsAi, summarizePipelineInsightsWithDy } from './crm-pipeline-insights-ai.ts';
import { runContactHygiene, runCrmEnrichmentPreview, runCrmHygieneSummary } from './crm-enrichment-preview.ts';
import { createMxHealthChecker } from './crm-enrichment-mx.ts';
import { createEnrichmentConnectorService } from './crm-enrichment-connector.ts';
import { prepareProjectWeeklyStatus, projectWeeklyStatusAi } from './project-weekly-status-ai.ts';
import { prepareProjectBudgetHealthBrief, projectBudgetHealthAi } from './project-budget-health-ai.ts';
import { prepareProjectPortfolioExecutiveBrief, projectPortfolioBriefAi } from './project-portfolio-brief-ai.ts';
import { prepareProjectOkrRiskBrief, projectOkrRiskBriefAi } from './project-okr-risk-brief-ai.ts';
import { prepareProjectCashGapBrief, projectCashGapBriefAi } from './project-cash-gap-brief-ai.ts';
import { prepareProjectRetainerAdvisor, projectRetainerAdvisorAi } from './project-retainer-advisor-ai.ts';
import { prepareProjectMarginAudit, projectMarginAuditAi } from './project-margin-audit-ai.ts';
import type { NotesWikiSopAuditInputs } from '@ludy/mod-notes';
import { notesWikiSopAuditAi, prepareNotesWikiSopAudit } from './notes-wiki-sop-audit-ai.ts';
import { prepareProjectSopAdvisor, projectSopAdvisorAi } from './project-sop-advisor-ai.ts';
import { prepareProjectExpenseCostAudit, projectExpenseCostAuditAi } from './project-expense-cost-audit-ai.ts';
import { prepareProjectTimeBillingAudit, projectTimeBillingAuditAi } from './project-time-billing-audit-ai.ts';
import {
  prepareProjectChangeOrderDraft,
  projectChangeOrderDraftAi,
} from './project-change-order-draft-ai.ts';
import { prepareProjectCrmKickoffPlan, projectCrmKickoffAi } from './project-crm-kickoff-ai.ts';
import {
  prepareProjectMessengerThreadActions,
  projectMessengerThreadActionsAi,
} from './project-messenger-thread-actions-ai.ts';
import {
  buildTeamworkMobileDailyBriefSource,
  prepareTeamworkMobileDailyBrief,
  teamworkMobileDailyBriefAi,
} from './teamwork-mobile-brief-ai.ts';
import {
  prepareHandoverClientSummaryDraft,
  prepareHandoverRetrospectiveDraft,
  projectHandoverAi,
} from './project-handover-ai.ts';
import {
  prepareBulkTriageSuggest,
  projectBulkTriageAi,
} from './project-bulk-triage-ai.ts';
import { prepareProjectGoalCheckinDraft, projectGoalCheckinAi } from './project-goal-checkin-ai.ts';
import {
  prepareProjectCustomFieldFillSuggestions,
  prepareProjectCustomFieldSchemaSuggestions,
  projectCustomFieldsAi,
} from './project-custom-fields-ai.ts';
import {
  prepareProjectMetaFieldSchemaSuggestions,
  projectMetaFieldsAi,
} from './project-meta-fields-ai.ts';
import {
  prepareProjectCommsBlockerSummary,
  prepareProjectCommsDecisionNoteDraft,
  prepareProjectCommsThreadDigest,
  projectCommsAi,
} from './project-comms-ai.ts';
import { prepareProjectCycleSummary, projectCycleSummaryAi } from './project-cycle-summary-ai.ts';
import { preparePortalFeedbackDigest, preparePortalReplyDraft, preparePortalStatusDraft, projectPortalAi } from './project-portal-ai.ts';
import {
  preparePortalDocReminderDraft,
  projectPortalDocReminderAi,
} from './project-portal-doc-reminder-ai.ts';
import {
  prepareProjectEsignHandoffDraft,
  projectEsignHandoffAi,
} from './project-esign-handoff-ai.ts';
import {
  prepareProjectPortalCashCsatDraft,
  projectPortalCashCsatAi,
} from './project-portal-cash-csat-ai.ts';
import {
  prepareProjectClientDeliveryBrief,
  projectClientDeliveryBriefAi,
} from './project-client-delivery-brief-ai.ts';
import { projectScheduleAi, runProjectScheduleAssist } from './project-schedule-ai.ts';
import { prepareRoadmapChangelogDraft, prepareRoadmapDedupe, prepareRoadmapSignalMatch, projectRoadmapAi } from './project-roadmap-ai.ts';
import { prepareProjectTriageAssist, projectTriageAi } from './project-triage-ai.ts';
import {
  prepareProjectIntakeReplyDraft,
  prepareProjectTriageIntakeAssist,
  projectTriageIntakeAi,
} from './project-triage-intake-ai.ts';
import { prepareProjectIssueTriageSuggest, projectIssueTriageAi } from './project-issue-triage-ai.ts';
import {
  hydrateProjectAutomationProposalWithVy,
  prepareProjectAutomationRuleDraft,
  prepareProjectAutomationVySuggest,
  projectAutomationAi,
} from './project-automation-ai.ts';
import { prepareProjectGithubIssueMatch, prepareProjectGithubPrSummary, projectGithubAi } from './project-github-ai.ts';
import { prepareProjectWorkloadRebalanceAssist, projectWorkloadAi } from './project-workload-ai.ts';
import { prepareProjectDeliveryInsights, projectDeliveryInsightsAi } from './project-delivery-insights-ai.ts';
import { quoteAi, suggestQuoteForDeal } from './quote-ai.ts';
import {
  analyzeSignAuditReadiness,
  analyzeSignPacketConsistency,
  askSignVault,
  checkSignBulkList,
  compareSignPdfVersions,
  draftSignCommentReply,
  draftEnvelopePostSealSummary,
  checkSignIntake,
  suggestSignEnvelopeFolder,
  checkSignAttachmentChecklist,
  getSignPipelinePulseBrief,
  extractSignInstallments,
  draftSignInstallmentReminder,
  getSignRenewalBrief,
  suggestSignTemplateFields,
  checkSignSignatureKit,
  draftSignInviteMessage,
  evaluateEnvelopePlaybook,
  generateSignApprovalBrief,
  prefillSignStarterFromBrief,
  prefillSignTemplateVariables,
  proposeEnvelopeAnalysis,
  proposeEnvelopeKycCheck,
  proposeEnvelopeObligations,
  proposeSignContractDraftClauses,
  proposeSignFollowupDraft,
  signAi,
  suggestEnvelopeFieldLogic,
  type SignAi,
} from './sign-ai.ts';
import { draftProjectAcceptanceSummary, signAcceptanceAi } from './sign-acceptance-ai.ts';
import { dealUpdateStatusOf, runMeetingDealUpdate, adherenceStatusOf, runMeetingAdherence, assigneeStatusOf, runMeetingAssignee, briefStatusOf, digestStatusOf, followupNoteStatusOf, followupReplyStatusOf, labelSuggestStatusOf, meetingVyStatusOf, procedureStatusOf, runMeetingBrief, runMeetingFollowupNote, runMeetingFollowupReply, runMeetingTitle, runMeetingDigest, askStatusOf, plainAskLines, notesVyStatusOf, readNotesVyResults, runLiveNotes, runMeetingAsk, runMeetingDecisionsAsk, runMeetingChapters, runMeetingSummary, runMeetingTranslation, runNotesEnhance, runNotesKnowledgeQa, runNotesOrganize, runNotesProposeFromTranscript, runNotesStandardizeSop, runNotesAuditWiki, runNotesSuggestTodos, runNotesSummarize, runNotesTodoPlan, runNotesWeeklyFocusPlan, runNotesDailyReview, runNotesTransformSelection, runProjectsTasksFromNote, runProjectsTasksFromSource, runTranscriptTranslation, tasksFromNoteStatusOf, tasksFromSourceStatusOf, kickoffFromNoteStatusOf, runProjectsKickoffFromNote, titleStatusOf, transcriptTranslationStatusOf, translationStatusOf, type ModelPort, runMeetingCommitments, runMeetingLabelSuggest, wordLookalikesStatusOf, runMeetingWordLookalikes, speakerGuessStatusOf, runMeetingSpeakerGuess, runMeetingOpenPoints, runMeetingDecisionConflict, runMeetingPayPromise, runMeetingProcedure, catchUpStatusOf, runMeetingCatchUp, chatRecapStatusOf, runMeetingChatRecap, shareCheckStatusOf, runMeetingShareCheck, notesMinutesStatusOf, runMeetingNotesMinutes, runMeetingSalesInsight, salesInsightStatusOf, runMeetingTemplateSuggest, quoteCheckStatusOf, runMeetingQuoteCheck, runMeetingOpenFocus, runMeetingCustomerVoice, customerVoiceStatusOf, runMeetingProjectStatus, projectStatusStatusOf } from './member-vy-ports.ts';
import { draftReorder, stockAi, suggestItems, suggestMarketplaceItems } from './stock-ai.ts';
import { authorizeReturnText } from './marketplace-authorize-return.ts';
import { partnerConnectSecret } from './marketplace-partner-app.ts';
import { MARKETPLACE_AUTHORIZED_ADAPTERS, MARKETPLACE_FEE_CYCLE_DAYS, applyRiskBlockersToHub, buildStatementsHtkkXml, isAllowedReceiptFileSource, misaChannelProvider, MarketplaceProviderError, SANDBOX_MARKETPLACE_SECRET, parseLyActionDraftDeterministic, parseUploadedTaxFilingReceipt, readVerifiedTaxFilingReceipt, withIntakeAiApplyAuth, type EInvoiceSuggestSource, type LyActionDraft, type ManagerialPnlReport, type MarketplaceProvider, type MarketplaceTestResult, type MarketplaceSuggestSource, type MarketplaceProposalFacts, type OriginalsFacts, type ReorderSource, type StatementsFiling, type SuggestSource, type TaxCalendarRiskPeriodCounts, type TaxFilingReceiptListResult, type TaxFilingReceiptMeta, type TaxFilingReceiptParseTarget, type TaxFilingReceiptRecordResult, type TaxRiskAuditReport, type SupplierRiskScanResult, type TaxRiskExplanationHistoryResult, type TaxRiskExplanationRecordResult, type OwnerTaxBriefPeriodResult, type OwnerTaxBriefConfirmResult, type CarryForwardListResult, type CarryForwardResolveResult } from '@ludy/mod-finance';
import { lookupFxRates } from './fx-rate-hub.ts';
import { cashForecastAi, explainCashForecast } from './finance-cash-forecast-ai.ts';
import { budgetAlertAi, explainBudgetAlert } from './finance-budget-alert-ai.ts';
import { explainRecurringSalesBrief, recurringSalesBriefAi } from './finance-recurring-sales-ai.ts';
import { documentRequestAssistAi, explainDocumentRequestAssist } from './finance-document-request-ai.ts';
import { askBooks, askBooksAi, askBooksFiscalYearEndMonth, type AskBooksQuery } from './finance-ask-books.ts';
import { explainOrOff, withKillSwitchOff } from './finance-explain-guard.ts';
import { MonthEndReportCache } from './finance-month-end-cache.ts';
import { explainOverview, overviewAi } from './finance-overview-ai.ts';
import { explainMonthClose, monthCloseAi } from './finance-month-close-ai.ts';
import { explainMonthEndSummary, monthEndSummaryAi } from './finance-month-end-summary-ai.ts';
import { explainTaxCalendarBrief, taxCalendarBriefAi } from './finance-tax-calendar-ai.ts';
import { draftTaxRiskExplanation, taxRiskExplanationDraftAi } from './finance-tax-risk-explanation-draft-ai.ts';
import { draftOwnerTaxBriefNote, ownerTaxBriefAi } from './finance-owner-tax-brief-ai.ts';
import { explainSupplierRiskSummary, supplierRiskSummaryAi } from './finance-supplier-risk-ai.ts';
import { explainYearEnd, yearEndAi } from './finance-year-end-ai.ts';
import { explainHouseholdQtt, householdQttAi } from './finance-household-qtt-ai.ts';
import { explainExpenseVariance, expenseVarianceAi } from './finance-expense-variance-ai.ts';
import { explainUnusualEntries, unusualEntriesAi } from './finance-unusual-entries-ai.ts';
import { explainQuarterSummary, quarterSummaryAi } from './finance-quarter-summary-ai.ts';
import { citEstimateAi, explainCitEstimate } from './finance-cit-estimate-ai.ts';
import { fctClassifyAi, suggestFctClassifications } from './finance-fct-classify-ai.ts';
import { capitalizationGuardAi, enrichCapitalizationGuardWithLy } from './finance-capitalization-guard-ai.ts';
import { draftOpeningInvoices, openingInvoiceDraftAi } from './finance-opening-invoice-draft-ai.ts';
import { advanceSettleAi, proposeAdvanceSettle } from './finance-advance-settle-ai.ts';
import { intakeClassifyAi, runIntakeTier2Ai } from './finance-intake-ai.ts';
import { exportTemplateSuggestAi, suggestExportTemplateDraft } from './finance-export-template-suggest-ai.ts';
import { lyActionDraftAi, runLyActionDraftTier2Ai } from './finance-ly-draft-ai.ts';
import type { AdvanceSettleCandidates, CapitalizationGuardReport, FctAssessmentViewContract, FctPeriodReportContract, FctVoidResultContract, FinanceCitEstimate, FinanceQuarterSummary, Form01TndnContractReport, IntakeItemContract, OpeningInvoiceDraftSource, SignInPersonStatusOutput, TaxCalendarHubInput, TaxCalendarHubOut, TaxProfile, RecurringSalesInvoiceSummary } from '@ludy/kernel-contract';
import { explainVatLate, vatLateAi } from './finance-vat-ai.ts';
import { explainVatWorking, vatWorkingAi } from './finance-vat-working-ai.ts';
import { marketplaceColumnsAi, proposeMarketplaceColumns } from './finance-marketplace-columns-ai.ts';
import { explainMarketplaceFees, marketplaceFeeNoteAi } from './finance-marketplace-fee-note-ai.ts';
import { explainMarketplaceProposal, marketplaceProposalNoteAi } from './finance-marketplace-proposal-note-ai.ts';
import { explainOriginals, originalDifferenceAi } from './finance-original-difference-ai.ts';
import { explainMarketplaceLine, marketplaceLineAi } from './finance-marketplace-line-ai.ts';
import { explainSupplierPayableLine, supplierPayableLineAi } from './finance-supplier-payable-line-ai.ts';
import { misaCheck } from './misa-check.ts';
import { explainMisaAmisBlockers, misaAmisBlockerNotesAi } from './finance-misa-amis-blocker-notes-ai.ts';
import { runIntegrationProbe } from './integration-probe.ts';
import {
  ConnectorProbeRateLimiter,
  probeEInvoiceDraft,
  probeMarketplaceDraft,
  probeMisaDraft,
  probeSepayDraft,
  probeTingeeDraft,
  resolveSepayProbeHost,
  resolveTingeeProbeHost,
} from './connector-probe.ts';
import type { AmisClient } from '@ludy/misa-amis';
import { explainMisaCheckLine, misaCheckLineAi } from './finance-misa-check-line-ai.ts';
import { misaAmisPreview } from './misa-amis-preview.ts';
import { bankCandidatesLineAi, explainBankCandidatesLine } from './finance-bank-candidates-line-ai.ts';
import { bankLineAccountAi, suggestBankLineAccount } from './finance-bank-line-account-ai.ts';
import { explainPayrollMatch, payrollMatchAi } from './finance-payroll-match-ai.ts';
import { explainSignDepositMatch, signDepositMatchAi } from './finance-sign-deposit-match-ai.ts';
import { BlobIntegrityError, BlobNotFoundError, DomainError, egressFetch, fileKey, hasFreshMfa, moduleOffOf, putFile, readVerified, sha256Hex, type BlobStore, type CredentialBroker, type guardedRequest, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from './ai-draft-limit.ts';
import { BlueskyLoginBudget } from './bluesky-login-limit.ts';
import { ChatAlertSaveBudget, ChatAlertTestBudget, requestChatAlertTest, saveChatAlert } from './chat-alert-save.ts';
import { OAuthPendingSelectionStore, type SealedPendingAccount } from './oauth-pending-selection.ts';
import { actorOf, type AuthUser } from './auth.ts';
import { ConcurrencyLimiter } from './concurrency.ts';
import { setLogContext } from './log.ts';
import { opsAlert } from './ops-alert.ts';
import { readLogoFile } from './quote-link.ts';
import type { StockPhotos } from './stock-photos.ts';
import type { MediaUrls } from './media-urls.ts';
import type { InviteRole, SendInviteMail } from './invite-mail.ts';
import type { Delivery, DeliveryResult } from './mail.ts';
import type { TaxCodeLookup } from './tax-lookup.ts';
import type { PortalSync } from './portal-sync.ts';
import { buildPeriodArchive } from './period-archive.ts';

// What a refused Tingee test call says to the owner (#2045): a fixed sentence per kind, never Tingee's own text, the Client ID or the Secret Token.
function tingeeConnectError(error: unknown): DomainError {
  if (!(error instanceof TingeeError)) return new DomainError('BANK_FEED_UPSTREAM', 503, 'Không gọi được Tingee lúc này; hãy thử lại sau');
  switch (error.kind) {
    case 'credentials':
      return new DomainError('BANK_FEED_CREDENTIALS', 422, 'Tingee không chấp nhận Client ID hoặc Secret Token này; hãy kiểm tra lại trong cổng Tingee');
    case 'clock':
      return new DomainError('BANK_FEED_CLOCK', 422, 'Giờ của máy chủ lệch quá xa so với Tingee; hãy chỉnh lại giờ máy chủ rồi thử lại');
    case 'rate_limited':
      return new DomainError('BANK_FEED_RATE_LIMITED', 429, 'Tingee báo gọi quá nhanh; hãy thử lại sau ít phút');
    default:
      return new DomainError('BANK_FEED_UPSTREAM', 503, 'Không gọi được Tingee lúc này; hãy thử lại sau');
  }
}

// What a refused SePay test call says to the owner (S2 of #5492): a fixed sentence per kind, never SePay's own text or the API token.
function sepayConnectError(error: unknown): DomainError {
  if (!(error instanceof SepayError)) return new DomainError('BANK_FEED_SEPAY_UPSTREAM', 503, 'Không gọi được SePay lúc này; hãy thử lại sau');
  switch (error.kind) {
    case 'credentials':
      return new DomainError('BANK_FEED_SEPAY_CREDENTIALS', 422, 'SePay không chấp nhận mã API này; hãy kiểm tra lại trong trang quản trị SePay');
    case 'rate_limited':
      return new DomainError('BANK_FEED_SEPAY_RATE_LIMITED', 429, 'SePay báo gọi quá nhanh; hãy thử lại sau ít phút');
    default:
      return new DomainError('BANK_FEED_SEPAY_UPSTREAM', 503, 'Không gọi được SePay lúc này; hãy thử lại sau');
  }
}

export interface RpcContext {
  user: AuthUser;
  orgSlug: string | null;
  acceptLanguage?: string | null;
  resHeaders?: Headers;
}

function preferredWelcomeLanguage(acceptLanguage?: string | null): 'vi' | 'en' {
  if (!acceptLanguage) return 'vi';
  for (const part of acceptLanguage.split(',')) {
    const tag = part.split(';')[0]?.trim().toLowerCase();
    if (!tag) continue;
    if (tag === 'vi' || tag.startsWith('vi-')) return 'vi';
    if (tag === 'en' || tag.startsWith('en-')) return 'en';
  }
  return 'vi';
}

async function maybeEnqueueWelcomeMail(
  runtime: Runtime,
  actor: UserActor,
  orgId: string,
  orgKind: 'solo' | 'team' | 'firm' | null,
  acceptLanguage?: string | null,
): Promise<void> {
  try {
    await runtime.execute(
      'kernel.onboarding.welcome.enqueue',
      { orgKind, language: preferredWelcomeLanguage(acceptLanguage) },
      { actor, orgId },
    );
  } catch (error) {
    console.warn(
      `[onboarding-welcome-mail] org ${orgId.slice(0, 8)}: enqueue skipped`,
      error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
    );
  }
}

export function toORPCError(error: unknown): ORPCError<string, unknown> {
  if (error instanceof ORPCError) return error;
  if (!(error instanceof DomainError) || error.status >= 500) console.error('[rpc]', error);
  const domain = error instanceof DomainError ? error : new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
  return new ORPCError(domain.code, { status: domain.status, message: domain.message, data: domain.details });
}

export async function resolveMembership(runtime: Runtime, user: AuthUser, slug: string | null): Promise<OrgSummary> {
  // An extension token has one org and no org list to look it up in: the routes it reaches use resolveOrg (below).
  if (user.extension) throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  if (!slug) throw new DomainError('ORG_REQUIRED', 400, 'Thiếu tổ chức (header x-ludy-org)');
  const orgs = await runtime.forUser(actorOf(user), (db) => myOrgs(db, user.userId));
  const org = orgs.find((o) => o.slug === slug);
  if (!org) throw new DomainError('NOT_A_MEMBER', 403, 'Bạn không thuộc tổ chức này');
  // From here on the request's log lines name the org (#2175).
  setLogContext({ orgId: org.orgId });
  return org;
}

export async function resolveOrg(runtime: Runtime, user: AuthUser, slug: string | null): Promise<string> {
  // An extension token names its one org (issue #2582). It is not a claim to trust: the runtime re-checks, in the
  // transaction of every command and query, that this token belongs to this member and this org.
  if (user.extension) {
    setLogContext({ orgId: user.extension.orgId });
    return user.extension.orgId;
  }
  return (await resolveMembership(runtime, user, slug)).orgId;
}

// The error code a mail_message row gets when the invite mail did not go out: no mail server configured, the server
// refused it or the deadline passed, or the template threw.
const DELIVERY_ERROR: Record<Exclude<Delivery, 'sent'> | 'error', string> = { off: 'MAIL_OFF', failed: 'SEND_FAILED', error: 'SEND_ERROR' };

interface CreatedInvite {
  inviteId: string;
  email: string;
  role: InviteRole;
  expiresAt: string;
  acceptPath: string;
}

// Reads the days and times a client's message asks for (SchedulingReader in @ludy/agent, #1440).
export type BookingReader = Pick<SchedulingReader, 'read'>;

// Drafts Social posts with the deployment's model (SocialWriter in @ludy/agent); unset: AI drafting is off.
export type SocialDrafter = Pick<SocialWriter, 'draft' | 'rewrite'> &
  Partial<Pick<SocialWriter, 'hashtags' | 'ideas' | 'summary' | 'suggestLabels'>> & {
    // An image's alt text from its stored bytes (#817), when the deployment's model takes images (AI_VISION), within
    // maxChars when the chosen channels take less than the writer's own limit (#1121). The read stops at the size the
    // file row records (#1126).
    describeStored?: (file: StoredImage, mime: string, language: 'vi' | 'en', maxChars?: number | null) => Promise<string | null>;
    // A draft written from photos of the library (#1191) too, read from their stored bytes like alt text, when the model
    // takes images; each read stops at the size its file row records.
    draftStored?: (request: Omit<DraftRequest, 'images'>, images: readonly { file: StoredImage; mime: string }[]) => Promise<DraftResult | null>;
    // Vy's daily brief on Home (#2383), through the same endpoint and the same budget meter.
    brief?: (facts: BriefFacts) => Promise<BriefResult>;
    // Vy's "Tuần này" on Home (#3257), through the same endpoint and the same budget meter.
    weekly?: (facts: WeeklyFacts) => Promise<WeeklyResult>;
    // Uy's structured triage for BYO social listening items (#9894), through the same endpoint and budget meter.
    triageListening?: (input: SocialListeningAiTriageInput) => Promise<SocialListeningAiTriageCheckResult>;
  };

// A stored file as the vision reads take it: the row's reference, hash and recorded size.
export interface StoredImage {
  key: string;
  generation: string | null;
  sha256: string;
  sizeBytes: number;
}

// Deletes the member's cached meetings of a calendar connection (B1, #3165), as the member: row security lets them delete their own rows only. Best effort by design: a deployment without
// the meetings module has no such command, and a failure leaves rows the list already hides (the connection is not active, or its switch is off) and a disconnect's cascade removes.
async function clearAgenda(runtime: Runtime, as: { actor: UserActor; orgId: string }, connectionId: string): Promise<void> {
  try {
    await runtime.execute('meetings.agenda.clear', { connectionId }, as);
  } catch (error: unknown) {
    console.error(`[calendar] cached meetings of connection ${connectionId.slice(0, 8)} not cleared: ${error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error'}`);
  }
}

// Clears the last-listed bank accounts of a bank feed connection right after channels.disconnect (#2086). Queries first so
// non-bank disconnects emit no finance audit row, and swallows module-off or best-effort errors so disconnect never fails.
async function pruneBankFeedListedBestEffort(runtime: Runtime, as: { actor: UserActor; orgId: string }, connectionId: string): Promise<void> {
  if (!runtime.installed('finance')) return;
  try {
    const listed = await runtime.query<unknown[]>('finance.bank_feed.listed', { connectionId }, as);
    if (listed.length === 0) return;
    await runtime.execute('finance.bank_feed.prune_listed', { connectionId }, as);
  } catch (error: unknown) {
    if (moduleOffOf(error) !== null) return;
    if (error instanceof DomainError && (error.code === 'COMMAND_NOT_FOUND' || error.code === 'QUERY_NOT_FOUND')) return;
    console.error(`[bank-feed] listed accounts of connection ${connectionId.slice(0, 8)} not pruned: ${error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error'}`);
  }
}

// A member limited to some channels (#1081) may not have AI write for another one (#1099): refused before the paid model
// call and before that channel's brand voice is read, as social.post.create would refuse the channel afterwards.
async function refuseChannelsOutside(runtime: Runtime, actor: UserActor, orgId: string, connectionIds: readonly string[]): Promise<void> {
  if (connectionIds.length === 0) return;
  const mine = await runtime.query<{ limited: boolean; connectionIds: string[] }>('social.channel_access.mine', {}, { actor, orgId });
  if (!mine.limited) return;
  const allowed = new Set(mine.connectionIds);
  const outside = [...new Set(connectionIds)].filter((id) => !allowed.has(id)).sort();
  if (outside.length > 0) throw channelNotAllowed(outside);
}

// The org's saved brand voices (#741) as notes for the writer: the org's, and each channel's by connection.
async function savedVoices(runtime: Runtime, actor: UserActor, orgId: string): Promise<{ org: string | null; byChannel: Map<string, string> }> {
  const rows = await runtime.query<BrandVoice[]>('social.brand_voice.list', {}, { actor, orgId });
  const org = rows.find((v) => v.connectionId === null);
  return { org: org ? voiceNotes(org) : null, byChannel: new Map(rows.filter((v) => v.connectionId !== null).map((v) => [v.connectionId as string, voiceNotes(v)])) };
}

// What the writer is told about a channel: the limits the channel rules check afterwards.
function writerChannel(c: { id: string; provider: string; displayName: string }): WriterChannel {
  const caps = isSocialProvider(c.provider) ? CAPABILITIES[c.provider] : null;
  return {
    key: c.id,
    provider: c.provider,
    label: `${PROVIDER_LABELS[c.provider] ?? c.provider} (${c.displayName})`,
    maxChars: caps?.body.max ?? null,
    unit: caps?.body.count === 'bytes' ? 'bytes' : 'characters',
    title: caps?.title ? { required: caps.title.required, max: caps.title.max } : null,
  };
}

// Why a Mastodon account did not connect, in words for the connect form; any other failure (the instance did not
// answer, or the egress guard refused its address) is an instance Ludy cannot reach.
function mastodonFailure(code: string | undefined): DomainError {
  if (code === 'MASTODON_INSTANCE_INVALID') return new DomainError('MASTODON_INSTANCE_INVALID', 422, 'Hãy nhập địa chỉ máy chủ Mastodon, ví dụ mastodon.social');
  if (code === 'MASTODON_TOKEN_INVALID') return new DomainError('MASTODON_TOKEN_INVALID', 422, 'Đây không phải mã truy cập Mastodon; hãy chép mã trong Cài đặt > Phát triển của máy chủ');
  if (code === 'MASTODON_TOKEN_REFUSED') return new DomainError('MASTODON_TOKEN_REFUSED', 422, 'Máy chủ Mastodon không chấp nhận mã truy cập này');
  if (code === 'MASTODON_NOT_AN_INSTANCE') return new DomainError('MASTODON_NOT_AN_INSTANCE', 422, 'Địa chỉ này không phải một máy chủ Mastodon');
  return new DomainError('MASTODON_INSTANCE_UNREACHABLE', 422, 'Không kết nối được tới máy chủ Mastodon này; hãy kiểm tra địa chỉ rồi thử lại');
}

// Why a WordPress site did not connect, in words for the connect form; any other failure (the site did not answer, or
// the egress guard refused its address) is a site Ludy cannot reach.
function wordpressFailure(code: string | undefined): DomainError {
  if (code === 'WORDPRESS_SITE_INVALID') return new DomainError('WORDPRESS_SITE_INVALID', 422, 'Hãy nhập địa chỉ trang WordPress qua https, ví dụ https://tiemcuaban.vn');
  if (code === 'WORDPRESS_LOGIN_INVALID') return new DomainError('WORDPRESS_LOGIN_INVALID', 422, 'Hãy nhập tên người dùng và mật khẩu ứng dụng (24 chữ cái và chữ số) mà WordPress tạo cho bạn');
  if (code === 'WORDPRESS_LOGIN_REFUSED') return new DomainError('WORDPRESS_LOGIN_REFUSED', 422, 'WordPress không chấp nhận tên người dùng hoặc mật khẩu ứng dụng này');
  if (code === 'WORDPRESS_CANNOT_PUBLISH') return new DomainError('WORDPRESS_CANNOT_PUBLISH', 422, 'Tài khoản này chưa có quyền đăng bài; hãy dùng tài khoản Tác giả, Biên tập viên hoặc Quản trị viên');
  if (code === 'WORDPRESS_NO_REST_API') return new DomainError('WORDPRESS_NO_REST_API', 422, 'Trang này chưa bật REST API của WordPress, hoặc đường dẫn tĩnh đang tắt');
  if (code === 'WORDPRESS_SITE_REDIRECTS') return new DomainError('WORDPRESS_SITE_REDIRECTS', 422, 'Địa chỉ này chuyển sang một địa chỉ khác; hãy nhập địa chỉ cuối cùng của trang, bắt đầu bằng https');
  return new DomainError('WORDPRESS_SITE_UNREACHABLE', 422, 'Không kết nối được tới trang WordPress này; hãy kiểm tra địa chỉ rồi thử lại');
}

type LinkPreviewView = { status: 'pending' | 'ready' | 'failed'; title: string | null; description: string | null; siteName: string | null; text: string | null } | null;
const SOURCE_WAIT_MS = 10_000;
// The link preview of a page an AI draft is written from (#769): requested when there is none, then waited for. A page
// that cannot be read, or one still pending, is said in words; nothing is drafted from it.
async function sourcePage(runtime: Runtime, actor: UserActor, orgId: string, url: string) {
  const options = { actor, orgId };
  const read = () => runtime.query<LinkPreviewView>('social.link_preview.get', { url }, options);
  let view = await read();
  if (!view || view.status !== 'ready') {
    if (!view || view.status === 'failed') await runtime.execute('social.link_preview.request', { url }, options);
    const until = Date.now() + SOURCE_WAIT_MS;
    while (Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      view = await read();
      if (view && view.status !== 'pending') break;
    }
  }
  if (!view || view.status === 'pending') throw new DomainError('SOURCE_NOT_READY', 409, 'Đang đọc trang này, hãy thử lại sau vài giây');
  if (view.status === 'failed' || (!view.title && !view.description && !view.text)) throw new DomainError('SOURCE_UNREADABLE', 422, 'Không đọc được nội dung trang này; hãy mô tả bài bằng lời');
  return { url, title: view.title, description: view.description, siteName: view.siteName, text: view.text };
}

// Why a Telegram channel did not connect, in words for the connect form.
function telegramFailure(code: string | undefined): DomainError | null {
  if (code === 'TELEGRAM_TOKEN_INVALID') return new DomainError('TELEGRAM_TOKEN_INVALID', 422, 'Đây không phải mã bot Telegram; hãy chép mã @BotFather gửi khi tạo bot');
  if (code === 'TELEGRAM_CHANNEL_INVALID') return new DomainError('TELEGRAM_CHANNEL_INVALID', 422, 'Hãy nhập tên kênh dạng @tenkenh, đường dẫn t.me hoặc mã số của kênh');
  if (code === 'TELEGRAM_TOKEN_REFUSED') return new DomainError('TELEGRAM_TOKEN_REFUSED', 422, 'Telegram không chấp nhận mã bot này; có thể mã đã bị đổi trong @BotFather');
  if (code === 'TELEGRAM_CHANNEL_NOT_FOUND') return new DomainError('TELEGRAM_CHANNEL_NOT_FOUND', 422, 'Bot không thấy kênh này; hãy kiểm tra tên kênh và thêm bot vào kênh');
  if (code === 'TELEGRAM_NOT_A_CHANNEL') return new DomainError('TELEGRAM_NOT_A_CHANNEL', 422, 'Đây không phải một kênh Telegram; chỉ đăng được lên kênh, không đăng vào nhóm');
  if (code === 'TELEGRAM_BOT_CANNOT_POST') return new DomainError('TELEGRAM_BOT_CANNOT_POST', 422, 'Bot chưa được đăng bài trong kênh; hãy đặt bot làm quản trị viên có quyền đăng bài');
  return null;
}
// Why a WhatsApp number did not connect, in words for the connect form.
function whatsappFailure(code: string | undefined): DomainError | null {
  if (code === 'WHATSAPP_TOKEN_INVALID') return new DomainError('WHATSAPP_TOKEN_INVALID', 422, 'Đây không phải mã truy cập WhatsApp; hãy chép mã của người dùng hệ thống (system user) trong Meta Business');
  if (code === 'WHATSAPP_PHONE_ID_INVALID') return new DomainError('WHATSAPP_PHONE_ID_INVALID', 422, 'Mã số điện thoại (Phone number ID) chỉ gồm chữ số, lấy ở WhatsApp > API Setup trong ứng dụng Meta');
  if (code === 'WHATSAPP_WABA_ID_INVALID') return new DomainError('WHATSAPP_WABA_ID_INVALID', 422, 'Mã tài khoản WhatsApp Business (WABA ID) chỉ gồm chữ số, lấy ở WhatsApp > API Setup trong ứng dụng Meta');
  if (code === 'WHATSAPP_TOKEN_REFUSED') return new DomainError('WHATSAPP_TOKEN_REFUSED', 422, 'WhatsApp không chấp nhận mã truy cập này; có thể mã đã bị thu hồi hoặc hết hạn');
  if (code === 'WHATSAPP_PERMISSION') return new DomainError('WHATSAPP_PERMISSION', 422, 'Mã truy cập này chưa có quyền với số điện thoại; hãy cấp quyền whatsapp_business_messaging cho người dùng hệ thống');
  if (code === 'WHATSAPP_PHONE_NOT_FOUND') return new DomainError('WHATSAPP_PHONE_NOT_FOUND', 422, 'WhatsApp không thấy mã số điện thoại này với mã truy cập đã nhập; hãy kiểm tra lại cả hai');
  return null;
}
// Why a Discord channel did not connect, in words for the connect form.
function discordFailure(code: string | undefined): DomainError | null {
  if (code === 'DISCORD_WEBHOOK_INVALID') return new DomainError('DISCORD_WEBHOOK_INVALID', 422, 'Hãy dán địa chỉ webhook của kênh Discord, dạng https://discord.com/api/webhooks/...');
  if (code === 'DISCORD_WEBHOOK_REFUSED') return new DomainError('DISCORD_WEBHOOK_REFUSED', 422, 'Discord không nhận webhook này, có thể nó đã bị xóa; hãy tạo webhook mới');
  return null;
}
const PROVIDER_LABELS: Record<string, string> = { sandbox: 'test channel', facebook_page: 'Facebook Page', instagram: 'Instagram', zalo_oa: 'Zalo Official Account (article)', tiktok: 'TikTok', tiktok_shop: 'TikTok Shop', youtube: 'YouTube', threads: 'Threads', linkedin: 'LinkedIn', x: 'X', bluesky: 'Bluesky', google_business: 'Google Business Profile', telegram: 'Telegram', mastodon: 'Mastodon', pinterest: 'Pinterest', discord: 'Discord', wordpress: 'WordPress (blog post)', linkedin_page: 'LinkedIn Page', whatsapp: 'WhatsApp' };

export interface RpcChannels {
  // Seals tokens before kernel.channel.connect stores them; never opens one in the API (a minutes channel's address included, B4: its worker job opens it).
  broker: CredentialBroker;
  // Tests only: the save budget of the minutes channels' addresses.
  minutes?: Pick<MinutesChatDeps, 'saves'>;
  // The offline sandbox channel is enabled (CHANNEL_SANDBOX).
  sandbox: boolean;
  // Tests only: how the wake-up receiver's name is looked up before it is accepted (the system resolver by default; the egress guard checks every send again).
  wakeResolve?: WakeResolve;
  // Tests only: the clock of the bank feed connect limits (Tingee, SePay), so a test that spends the whole budget does not depend on how fast the machine is. Left out: the real clock.
  connectClock?: () => number;
  // The offline sandbox bank feed is enabled (BANK_FEED_SANDBOX, ADR-0039).
  bankFeedSandbox?: boolean;
  // The real bank feed adapters this deployment offers, by provider id (BANK_FEED_TINGEE, #2045): the connect call tests a credential once through the adapter, then seals it; the worker alone opens it.
  bankFeedHosted?: Readonly<Record<string, BankFeedProvider>>;
  // The e-invoice providers this deployment offers, by adapter id (ADR-0044): the offline sandbox when EINVOICE_SANDBOX is on, a real adapter when its own switch is.
  einvoiceProviders?: Readonly<Record<string, EInvoiceProvider>>;
  // The marketplace providers this deployment offers, by adapter id (ADR-0045 point 7, #2519): the offline sandbox when MARKETPLACE_PROVIDERS names it.
  marketplaceProviders?: Readonly<Record<string, MarketplaceProvider>>;
  // The adapter ids enabled for outbound marketplace stock write-back (#7360, MARKETPLACE_STOCK_WRITEBACK_PROVIDERS).
  marketplaceStockWritebackProviders?: readonly string[];
  // The adapters whose app-level push is on (#5491, MARKETPLACE_APP_PUSH): listed there AND on a complete partner app. A partner connection of any other adapter is read every 15 minutes (no push card).
  marketplaceAppPush?: readonly string[];
  // Whether this deployment holds the integrator's ClientID for MISA AMIS (#3854): only that, never the value.
  misaAmis?: boolean;
  // Whether it holds the ClientID for MISA ASP too (#4111, S2 of #4103): each product is on only with its own.
  misaAsp?: boolean;
  // Stateless 8-second probe clients for Test-Before-Save (Wave 66c, #7990).
  misaAmisProbeClient?: AmisClient | undefined;
  misaAspProbeClient?: AmisClient | undefined;
  // Tests only: override avatar download/SSRF fetcher during OAuth finish.
  fetchChannelAvatar?: ((url: string) => Promise<string | null>) | undefined;
  // Optional overrides for SSRF-safe pre-save connector probes (#8835, tests).
  connectorProbeRequest?: typeof guardedRequest | undefined;
  connectorProbeLimiter?: ConnectorProbeRateLimiter | undefined;
  // Ephemeral server-side holding for multi-account OAuth grants awaiting user Page/account selection (#9012, tests).
  oauthPendingSelections?: OAuthPendingSelectionStore | undefined;
  // The push of vouchers to MISA AMIS is switched on too (MISA_AMIS_PUSH=on, after the sandbox check, #3902). Off: the confirm route answers 404 and the screen draws no button.
  misaAmisPush?: boolean;
  // The push to MISA ASP is switched on too (MISA_ASP_PUSH=on, #4113): its own switch, so AMIS's push and ASP's are on or off apart.
  misaAspPush?: boolean;
  // The ad platforms this deployment offers, by provider id (ADR-0040, #2217): the offline sandbox when ADS_SANDBOX is on.
  adsPlatforms?: Readonly<Record<string, AdPlatform>>;
  // The deployment can confirm who sent an email (INBOUND_AUTHSERV_ID, #3636): only then do conversations carry the "sender not confirmed" mark. Left out: it cannot.
  emailSenderCheck?: boolean;
  // The provider ids of the write connections this deployment has a launch writer for (adWritersOf: the sandbox's with ADS_SANDBOX, Meta's only with ADS_LIVE_LAUNCH,
  // #3675): ids only. The approval card says when a plan cannot launch here. Left out, none.
  adsLaunchProviders?: readonly string[];
  // Per-provider map (or legacy boolean for Meta) of write providers whose OAuth app is shared with a read/Pages app
  // (adsWriteAppsShared of the config): switching running ads off then closes clean reading connections only for those providers
  // (ADR-0043 point 4). Left out, Meta is taken as shared, the safe side.
  adsWriteAppShared?: boolean | Readonly<Record<string, boolean>>;
  // Bluesky accounts may connect with an app password (CHANNEL_BLUESKY).
  bluesky?: boolean;
  // Telegram channels may connect with a bot token (CHANNEL_TELEGRAM).
  telegram?: boolean;
  // Mastodon accounts may connect with an access token (CHANNEL_MASTODON).
  mastodon?: boolean;
  // Discord channels may connect with a webhook URL (CHANNEL_DISCORD).
  discord?: boolean;
  // WordPress sites may connect with an application password (CHANNEL_WORDPRESS).
  wordpress?: boolean;
  // WhatsApp numbers may connect by hand with a system user token (CHANNEL_WHATSAPP_APP_SECRET, #3131): the Meta app's secret, which proves the one call that checks the token.
  whatsapp?: { appSecret: string; graphVersion?: string | undefined } | null;
  // Providers connected through an OAuth dialog that this deployment configured (Social plan S6), by provider id.
  connectors?: Readonly<Partial<Record<string, OAuthConnector>>>;
  // External OAuth hub HTTP client for disconnect revocation of hub-backed non-Ads channels (#9255) and Zalo payment reminders.
  oauthHub?: OAuthHubClient | undefined;
  // Outside calendars members connect (#2123) through an OAuth dialog this deployment configured, by OAuth provider id.
  calendars?: Readonly<Partial<Record<string, CalendarAdapter>>>;
  // The meeting platforms this deployment has an adapter for (Zoom: C3, only with its own OAuth app), by provider; one with a connect dialog is offered to members.
  meetingPlatforms?: Readonly<Partial<Record<string, MeetingPlatformAdapter>>>;
  // Where the API answers (kernel.ts hands over PUBLIC_URL): a marketplace's push address is built from it (#4348, S3b of #4315), the same string the push route signs for Shopee. Unset, or not an https URL a platform can
  // reach (the localhost default, a loopback address, one with a query or fragment): no push address is made and the card is not offered.
  apiUrl?: string;
  // The web app's address (kernel.ts hands over APP_URL, else PUBLIC_URL, #2261): the provider sends the browser back to
  // <it>/channels/oauth/:provider/callback, a page of the app that posts the code to the API. Named publicUrl for history.
  publicUrl?: string;
  // Stock photos from Pexels for the media library (#1106, MEDIA_PEXELS_API_KEY); unset: off, and no Pexels call is
  // made. Not a channel: it rides on this object because the HTTP edge hands it to the RPC handler unchanged, so the
  // feature needs no change to http.ts.
  stockPhotos?: StockPhotos;
  // The CSV import's image URLs (#1258), fetched into the library through the egress guard; unset: refused. Rides here
  // for the same reason as stockPhotos.
  mediaUrls?: MediaUrls;
  // Injectable BigQuery live-query push-down port for Analytics V1 Layer 2 (#9128, docs/plan/analytics-v1.md D-2 & D-3).
  // Unset fails closed with BIGQUERY_NOT_CONFIGURED (503). Rides on RpcChannels so http.ts needs no changes.
  analyticsBigQueryClient?: BigQueryClientPort | undefined;
  // Metered @Vy reply responder for Ludy Messenger Phase 2A (#9580, Refs #9274). Unset degrades cleanly to disabled.
  messengerVyResponder?: MessengerVyResponder | undefined;
  // Browser push for Social notifications (#1238, VAPID_*): the public key browsers subscribe with; unset: no push is
  // offered. Rides here for the same reason.
  push?: { publicKey: string };
  // Mobile native push (#4883): true when the deployment configures a NativePushSender adapter; unset keeps native push disabled.
  nativePush?: boolean;
  // Projects Git Integration clients (#5158, #7031, ADR-0060): fixed hosts through guardedRequest.
  github?: GithubClient;
  gitlab?: GitlabClient;
  bitbucket?: BitbucketClient;
  // Email E9 (#546) campaign AI writer; rides on channels so http.ts stays unchanged.
  emailWriter?: Pick<EmailWriter, 'draft' | 'rewrite'> &
    Partial<Pick<EmailWriter, 'draftSequence' | 'suggestSignupFormCopy' | 'draftSegmentFilter' | 'summarizeCampaign' | 'rephraseSendTimeExplanation' | 'summarizeSequenceFunnel'>>;
}

function githubFailure(error: unknown): DomainError {
  if (!(error instanceof GithubError)) {
    return new DomainError('GITHUB_UPSTREAM_FAILED', 503, 'Không thể kết nối tới GitHub lúc này; hãy thử lại sau');
  }
  switch (error.kind) {
    case 'credentials':
      return new DomainError('GITHUB_CREDENTIALS_INVALID', 422, 'Thông tin xác thực GitHub không hợp lệ hoặc đã hết hạn');
    case 'forbidden':
      return new DomainError('GITHUB_FORBIDDEN', 403, 'Token hoặc GitHub App chưa được cấp đủ quyền cho kho mã nguồn này');
    case 'not_found':
      return new DomainError('GITHUB_NOT_FOUND', 404, 'Không tìm thấy đối tượng tương ứng trên GitHub');
    case 'rate_limited':
      return new DomainError('GITHUB_RATE_LIMITED', 429, 'GitHub đang giới hạn tần suất gọi API; hãy thử lại sau ít phút');
    case 'bad_request':
      return new DomainError('GITHUB_BAD_REQUEST', 400, 'Yêu cầu gửi tới GitHub không hợp lệ');
    default:
      return new DomainError('GITHUB_UPSTREAM_FAILED', 503, 'Không thể kết nối tới GitHub lúc này; hãy thử lại sau');
  }
}

// A meeting platform's refusal or failure during the connect step, as the answer the user sees: a fixed text, never the platform's words (the adapter's error carries only a short code).
function meetingPlatformConnectFailure(error: unknown): DomainError {
  // A Microsoft tenant whose administrator must allow the app first (Teams, C4): said plainly, and the code is used up, so nothing is retried.
  if (error instanceof MeetingPlatformConsentError) {
    return new DomainError('OAUTH_MEETINGS_ADMIN_CONSENT_REQUIRED', 422, 'Tổ chức Microsoft của bạn yêu cầu quản trị viên cho phép ứng dụng này trước. Hãy nhờ quản trị viên Microsoft 365 cho phép Ludy, rồi kết nối lại.');
  }
  if (error instanceof MeetingPlatformError && error.code === 'platform_refused') {
    console.warn(`[meeting-platform] connect refused: ${error.message}`);
    return new DomainError('OAUTH_CODE_REJECTED', 400, 'Nền tảng từ chối mã cấp quyền (đã dùng hoặc hết hạn) hoặc không cho đọc địa chỉ tài khoản, hãy kết nối lại và chấp nhận mọi quyền');
  }
  console.error('[meeting-platform] connect failed', error instanceof MeetingPlatformError ? error.code : error instanceof Error ? error.name : typeof error);
  return new DomainError('OAUTH_PROVIDER_FAILED', 503, 'Nền tảng không phản hồi đúng, hãy thử lại sau');
}

// A provider's refusal or failure during the code exchange, as the answer the user sees. Never the provider's own
// message: it is logged, and the user gets a fixed text.
function connectorFailure(error: unknown): DomainError {
  if (error instanceof ConnectorError) {
    console.warn(`[channels] OAuth exchange failed: ${error.kind}${error.code ? ` (${error.code})` : ''}: ${error.message}`);
    if (error.kind === 'invalid_grant') return new DomainError('OAUTH_CODE_REJECTED', 400, 'Nền tảng từ chối mã cấp quyền (đã dùng hoặc hết hạn), hãy kết nối lại');
    // A token that can change campaigns or the business (ads_management, business_management): the person granted more than
    // reading reports to this app before. Said as it is, since accepting more permissions cannot help.
    if (error.kind === 'denied' && error.code === 'WRITE_PERMISSION_GRANTED') {
      return new DomainError('OAUTH_WRITE_PERMISSION', 422, 'Ứng dụng Meta này đang giữ quyền sửa quảng cáo (ads_management hoặc business_management) do bạn từng cấp. Hãy gỡ ứng dụng Meta này trong Cài đặt Facebook (Tích hợp doanh nghiệp) rồi kết nối lại, hoặc dùng một ứng dụng Meta riêng chỉ có quyền ads_read');
    }
    // A Microsoft tenant whose administrator must allow the app first (B3): said plainly, never retried.
    if (error.kind === 'denied' && error.code === 'ADMIN_CONSENT_REQUIRED') {
      return new DomainError('OAUTH_ADMIN_CONSENT_REQUIRED', 422, 'Tổ chức Microsoft của bạn yêu cầu quản trị viên cho phép ứng dụng này trước. Hãy nhờ quản trị viên Microsoft 365 cho phép Ludy đọc lịch, rồi kết nối lại.');
    }
    if (error.kind === 'denied' && error.code === 'MANAGER_ACCOUNT_UNSUPPORTED') {
      return new DomainError('OAUTH_GOOGLE_MANAGER_ONLY', 422, 'Tài khoản Google này chỉ truy cập được tài khoản quản lý (MCC), không có tài khoản quảng cáo trực tiếp; hãy đăng nhập bằng tài khoản Google truy cập trực tiếp tài khoản quảng cáo');
    }
    if (error.kind === 'denied' && error.code === 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION') {
      return new DomainError('OAUTH_GOOGLE_PROJECT_TEST_ONLY', 422, 'Dự án Google Cloud này đang ở mức Test nên chỉ đọc được tài khoản thử nghiệm; hãy xin cấp mức Explorer trong Google Cloud Console cho tài khoản thực');
    }
    if (error.kind === 'denied') return new DomainError('OAUTH_PERMISSION_MISSING', 422, 'Bạn chưa cấp đủ quyền cần thiết trong hộp thoại của nền tảng, hãy kết nối lại và chấp nhận mọi quyền');
    return new DomainError('OAUTH_PROVIDER_FAILED', 503, 'Nền tảng không phản hồi đúng, hãy thử lại sau');
  }
  console.error('[channels] OAuth exchange failed', error instanceof Error ? error.name : typeof error);
  return new DomainError('OAUTH_PROVIDER_FAILED', 503, 'Nền tảng không phản hồi đúng, hãy thử lại sau');
}

function sealPendingAccount(broker: CredentialBroker, orgId: string, account: ConnectedAccount): SealedPendingAccount {
  const sealed = broker.seal(account.secret, { orgId, provider: account.provider, externalAccountId: account.externalAccountId });
  let hubRef: ReturnType<typeof parseOAuthHubRef> = null;
  try {
    hubRef = !isAdProviderId(account.provider) ? parseOAuthHubRef(account.secret) : null;
  } catch {
    hubRef = null;
  }
  const oauthHub = hubRef ? { slug: hubRef.hubSlug, connectionId: hubRef.hubConnectionId } : undefined;
  return {
    provider: account.provider,
    externalAccountId: account.externalAccountId,
    displayName: account.displayName,
    scopes: [...account.scopes],
    expiresAt: account.expiresAt?.toISOString() ?? null,
    credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    ...(account.grantedByHash ? { grantedByHash: account.grantedByHash } : {}),
    ...(account.placeId ? { placeId: account.placeId } : {}),
    ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
    ...(account.hasPaymentMethod !== undefined ? { hasPaymentMethod: account.hasPaymentMethod } : {}),
    ...(account.billingWarning ? { billingWarning: account.billingWarning } : {}),
    ...(oauthHub ? { oauthHub } : {}),
  };
}

function pendingChannelConnectInput(pending: SealedPendingAccount): ChannelConnectInput {
  return {
    provider: pending.provider,
    externalAccountId: pending.externalAccountId,
    displayName: pending.displayName,
    scopes: pending.scopes,
    expiresAt: pending.expiresAt,
    credential: pending.credential,
    ...(pending.grantedByHash ? { grantedByHash: pending.grantedByHash } : {}),
    ...(pending.placeId ? { placeId: pending.placeId } : {}),
    ...(pending.oauthHub ? { oauthHub: pending.oauthHub } : {}),
  };
}

async function connectAdEntries(
  runtime: Runtime,
  provider: string,
  orgId: string,
  actor: UserActor,
  entries: readonly SealedPendingAccount[],
  linkScopeKey: string,
): Promise<{ connections: { connectionId: string; displayName: string; reconnected: boolean }[]; failed: { displayName: string; code: string }[] }> {
  const connections: { connectionId: string; displayName: string; reconnected: boolean }[] = [];
  const failed: { displayName: string; code: string }[] = [];
  let firstError: DomainError | null = null;
  // A write connection is made only for an account linked for reading with a read connection that is not closed:
  // re-verify here so a read disconnect between oauthFinish and oauthSelect cannot slip through.
  let writeReady: Set<string> | null = null;
  if (isAdWriteProviderId(provider)) {
    const ready = await runtime.query<string[]>(
      'ads.account.write_ready',
      { provider, externalAccountIds: entries.map((a) => a.externalAccountId) },
      { actor, orgId },
    );
    writeReady = new Set(ready);
    if (writeReady.size === 0) {
      throw new DomainError('ADS_WRITE_NEEDS_READ', 409, 'Hãy kết nối tài khoản quảng cáo này để đọc số liệu trước, rồi mới kết nối để chạy quảng cáo');
    }
  }
  for (const pending of entries) {
    if (writeReady && !writeReady.has(pending.externalAccountId)) {
      failed.push({ displayName: pending.displayName, code: 'ADS_WRITE_NEEDS_READ' });
      continue;
    }
    if (isAdWriteProviderId(pending.provider) && pending.hasPaymentMethod === false) {
      const billingError = new DomainError(
        'ADS_MISSING_PAYMENT_METHOD',
        422,
        'Chưa có phương thức thanh toán cho tài khoản quảng cáo này. Hãy thêm phương thức thanh toán trong Meta Billing rồi kết nối lại để chạy quảng cáo',
      );
      firstError ??= billingError;
      failed.push({ displayName: pending.displayName, code: billingError.code });
      continue;
    }
    const command = pendingChannelConnectInput(pending);
    try {
      const done = await runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, { actor, orgId });
      // An ad account is also linked to the org's books as it connects (the entity the member reads by default), so
      // its first sync starts at once; a link that is refused closes the connection it just made, which no screen would
      // list, and the account is reported as failed. An account connected again keeps its row, history and settings.
      if (isAdWriteProviderId(pending.provider)) {
        // A write connection hangs off the account the read connection linked, never an account of its own; one with no read
        // link, or while the switch is off, is refused and the connection it just made is closed.
        try {
          await runtime.execute(
            'ads.account.link_write',
            { connectionId: done.connectionId, grantedByHash: pending.grantedByHash ?? null },
            { actor, orgId, idempotencyKey: `oauth-ads-link-write:${linkScopeKey}:${done.connectionId}` },
          );
        } catch (linkError) {
          await runtime.execute('kernel.channel.disconnect', { connectionId: done.connectionId }, { actor, orgId }).catch((closeError: unknown) => {
            console.warn(`[ads] a write connection whose link was refused could not be closed: ${closeError instanceof DomainError ? closeError.code : 'unknown'}`);
          });
          throw linkError;
        }
      } else if (isAdProviderId(pending.provider)) {
        try {
          const linked = await runtime.execute<{ refused?: 'spend_scopes' }>(
            'ads.account.link',
            { connectionId: done.connectionId, grantedByHash: pending.grantedByHash ?? null },
            { actor, orgId, idempotencyKey: `oauth-ads-link:${linkScopeKey}:${done.connectionId}` },
          );
          // The link closed the connection (running ads was switched off while the person was signing in, and the token can
          // change campaigns); the closing is committed, so the person is told here.
          if (linked.refused === 'spend_scopes') {
            throw new DomainError('OAUTH_WRITE_PERMISSION', 422, 'Mã truy cập này còn quyền sửa quảng cáo mà việc chạy quảng cáo đã tắt nên chưa dùng để đọc báo cáo được. Hãy gỡ ứng dụng Meta trong Cài đặt Facebook (Tích hợp doanh nghiệp) rồi kết nối lại');
          }
        } catch (linkError) {
          if (!done.reconnected) {
            // A connection that stays with no ad account is listed nowhere: say so in the log, by code only.
            await runtime.execute('kernel.channel.disconnect', { connectionId: done.connectionId }, { actor, orgId }).catch((closeError: unknown) => {
              console.warn(`[ads] a connection whose link was refused could not be closed: ${closeError instanceof DomainError ? closeError.code : 'unknown'}`);
            });
          }
          throw linkError;
        }
      }
      connections.push({ connectionId: done.connectionId, displayName: pending.displayName, reconnected: done.reconnected });
    } catch (error) {
      // Only a refusal of this one account lets the others go on; a failure of the server (an outage, a bug)
      // ends the request at once, so it is logged and no more transactions pile onto a failing database.
      if (!(error instanceof DomainError) || error.status >= 500) throw error;
      firstError ??= error;
      failed.push({ displayName: pending.displayName, code: error.code });
    }
  }
  if (connections.length === 0 && firstError) throw firstError;
  return { connections, failed };
}

async function connectSocialEntries(
  runtime: Runtime,
  connector: OAuthConnector,
  orgId: string,
  actor: UserActor,
  entries: readonly { command: ChannelConnectInput; accountForSubscribe: () => ConnectedAccount; avatarUrl?: string }[],
  avatarSync?: { enabled: boolean; fetch: (url: string) => Promise<string | null> },
): Promise<{ connections: { connectionId: string; displayName: string; reconnected: boolean }[]; failed: { displayName: string; code: string }[] }> {
  const connections: { connectionId: string; displayName: string; reconnected: boolean }[] = [];
  const failed: { displayName: string; code: string }[] = [];
  const subscribe = connector.subscribeSession?.() ?? (connector.subscribe ? (account: ConnectedAccount) => connector.subscribe!(account) : null);
  let firstError: DomainError | null = null;
  for (const entry of entries) {
    try {
      const done = await runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', entry.command, { actor, orgId });
      if (subscribe) {
        try {
          await subscribe(entry.accountForSubscribe());
        } catch (err) {
          console.warn('[channels] OAuth webhook subscribe failed', err instanceof Error ? err.name : typeof err);
        }
      }
      if (avatarSync?.enabled && entry.avatarUrl && connections.length < 10) {
        try {
          const avatarDataUrl = await avatarSync.fetch(entry.avatarUrl);
          if (avatarDataUrl) {
            await runtime.execute(
              'social.channel.set_avatar',
              { connectionId: done.connectionId, avatarDataUrl },
              { actor, orgId },
            );
          }
        } catch (avatarError) {
          if (!(avatarError instanceof DomainError && avatarError.code === 'MODULE_OFF')) {
            console.warn(`[channels] connect avatar sync failed: ${avatarError instanceof DomainError ? avatarError.code : 'unknown'}`);
          }
        }
      }
      connections.push({ connectionId: done.connectionId, displayName: entry.command.displayName, reconnected: done.reconnected });
    } catch (error) {
      if (!(error instanceof DomainError) || error.status >= 500) throw error;
      firstError ??= error;
      failed.push({ displayName: entry.command.displayName, code: error.code });
    }
  }
  if (connections.length === 0 && firstError) throw firstError;
  return { connections, failed };
}

// A CalDAV connect that did not work, as the answer the member sees (C6d, #2126). A fixed text for each reason the member can act on; never the server's own words, which can hold the account's
// address, and never the password.
function caldavFailure(error: unknown): DomainError {
  const code = error instanceof ConnectorError ? error.code : undefined;
  console.warn(`[calendar] CalDAV connect refused: ${error instanceof ConnectorError ? `${error.kind}${code ? ` (${code})` : ''}` : error instanceof Error ? error.name : typeof error}`);
  if (code === 'UNAUTHORIZED') return new DomainError('CALDAV_UNAUTHORIZED', 422, 'Máy chủ lịch từ chối tên đăng nhập hoặc mật khẩu ứng dụng này, hãy kiểm tra và thử lại');
  if (code === 'NO_CALENDAR') return new DomainError('CALDAV_NO_CALENDAR', 422, 'Không tìm thấy lịch nào ở địa chỉ này, hãy dán đúng địa chỉ CalDAV của một lịch');
  if (code === 'NO_FREEBUSY') return new DomainError('CALDAV_NO_FREEBUSY', 422, 'Địa chỉ này chưa phải là một lịch cho xem giờ bận, hãy dán địa chỉ CalDAV của một lịch (không phải trang chủ của dịch vụ)');
  if (code === 'NOT_HTTPS' || code === 'BAD_URL') return new DomainError('CALDAV_BAD_URL', 422, 'Địa chỉ máy chủ phải bắt đầu bằng https://, dùng cổng mặc định và không kèm tên đăng nhập');
  if (code === 'REDIRECT' || code === 'OFF_ORIGIN') return new DomainError('CALDAV_REDIRECT', 422, 'Máy chủ chuyển sang một địa chỉ khác; Ludy không đi theo, hãy dán địa chỉ cuối cùng của lịch');
  if (code === 'blocked' || code === 'invalid_url' || code === 'dns') return new DomainError('CALDAV_UNREACHABLE', 422, 'Không kết nối được tới địa chỉ này (chỉ nhận máy chủ công khai trên internet)');
  if (code === 'NO_CREDENTIAL') return new DomainError('CALDAV_NO_CREDENTIAL', 422, 'Cần nhập tên đăng nhập và mật khẩu ứng dụng');
  return new DomainError('CALDAV_PROVIDER_FAILED', 503, 'Máy chủ lịch không phản hồi đúng, hãy thử lại sau');
}

const SANDBOX_COMMENT_WINDOW_MS = 60_000;
const SANDBOX_COMMENT_PER_MINUTE = 30;
const SANDBOX_COMMENT_MAX_ORGS = 10_000;

// Sliding 60-second per-org rate limit for offline sandbox comments, pruning expired org buckets on the oldest-first Map (#2331 item 3).
export function takeSandboxStamp(stamps: Map<string, number[]>, orgId: string, now: number, maxOrgs: number = SANDBOX_COMMENT_MAX_ORGS): boolean {
  for (const [key, list] of stamps) {
    const newest = list[list.length - 1];
    if (newest !== undefined && now - newest < SANDBOX_COMMENT_WINDOW_MS) break;
    stamps.delete(key);
  }
  const existing = stamps.get(orgId);
  const recent = existing ? existing.filter((t) => now - t < SANDBOX_COMMENT_WINDOW_MS) : [];
  if (!existing && stamps.size >= maxOrgs) return false;
  if (recent.length >= SANDBOX_COMMENT_PER_MINUTE) {
    if (recent.length === 0) stamps.delete(orgId);
    else stamps.set(orgId, recent);
    return false;
  }
  stamps.delete(orgId);
  stamps.set(orgId, [...recent, now]);
  return true;
}

function fitCampaignSubject(raw: string, qcLabelEnabled: boolean, maxLen = 240): string {
  const normalized = normalizeCampaignSubject(raw, qcLabelEnabled);
  if (normalized.length <= maxLen) return normalized;
  const prefix = qcLabelEnabled ? '[QC] ' : '';
  const body = qcLabelEnabled ? normalized.slice(prefix.length) : normalized;
  const budget = Math.max(0, maxLen - prefix.length);
  let cut = body.slice(0, budget);
  // Avoid cutting inside an unclosed {{merge_field}} token.
  const lastOpen = cut.lastIndexOf('{{');
  const lastClose = cut.lastIndexOf('}}');
  if (lastOpen > lastClose) {
    cut = cut.slice(0, lastOpen);
  }
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > Math.floor(budget * 0.6)) {
    cut = cut.slice(0, lastSpace);
  }
  return normalizeCampaignSubject(cut.trim(), qcLabelEnabled).slice(0, maxLen);
}

// sendInviteMail unset: invite mail is off (tests, or an embedder without mail). channels unset: no channel can be
// connected through the API (the list and disconnect still work).
// taxLookup unset: the public tax registry lookup is off (issue #324, TAX_CODE_LOOKUP_URL).
// portalSync unset: the assisted sync from the tax portal is off (issue #325, TAX_PORTAL_SYNC).
// bookingReader unset: booking suggestions do not read the client's message (issue #1440, AI_BASE_URL and AI_MODEL).
export function createRpcHandler(
  runtime: Runtime,
  sendInviteMail?: SendInviteMail,
  channels?: RpcChannels,
  socialWriter?: SocialDrafter,
  taxLookup?: TaxCodeLookup,
  drafts: DraftBudget = new DraftBudget(),
  blueskyLogins: BlueskyLoginBudget = new BlueskyLoginBudget(),
  portalSync?: PortalSync,
  bookingReader?: BookingReader,
  // The AI budget meter of this request's model calls (#2382) as the member who made it; aiEnabled: the deployment has a model.
  aiMeter?: (actor: UserActor) => AiMeter,
  aiEnabled = false,
  // The Inbox's AI coworker (CV3, #2306): the suggested intent and the likely contacts. Unset: no suggestion, with the inbox as it is.
  conversationReader?: ConversationReader,
  // The recorder's Vy summarizing a meeting (#2580, M6 part B2): the deployment's model behind the member-Vy model port, or unset.
  summaryModel: ModelPort | null = null,
  // The deployment's AI prices (AI_PRICE_*), for the cost a translation shows before the click.
  aiPrice?: { inputPerMTok: string; outputPerMTok: string },
  // Vy's eSign field placement and risky clause review (#3351): unset runs manual signing with AI off.
  signAiReader: SignAi['reader'] = null,
  // Optional BlobStore for inline base64 image ingest (e.g., eSign VietQR deposit profile PNG #4723).
  store?: BlobStore,
  // Optional offline ludy-extract client (used for PDPL-safe memory-only CCCD/BHXH OCR autofill).
  extract?: ExtractClient,
  // API replica count (LUDY_API_REPLICAS, #6044) used to scale in-process DraftBudget per-minute caps.
  apiReplicas: number = drafts.replicas,
  // Optional external OIDC/JWT organization JIT sync on me.get (ADR-0068 Step 2, #8037). Unset or mode 'off': zero extra queries.
  externalOrgSync?: { mode: 'off' | 'jwt'; db: Db },
  // Optional credential broker for HMAC-signed deal booking links (#8250). Falls back to channels.broker when omitted.
  dealBookingBroker?: DealBookingKeyBroker,
) {
  const os = implement(contract).$context<RpcContext>();
  const draftBucket = (perUserPerMinute = 6, perOrgPerMinute = 30) =>
    new DraftBudget({ perUserPerMinute, perOrgPerMinute, replicas: apiReplicas });
  // Connecting a Tingee account makes one signed read call from this server's address, and Tingee allows 20 calls in 10 seconds per address (#2045): an org may try a few times a minute, and the whole
  // deployment a few more, so a loop of made-up credentials cannot use up the budget the workers' syncs share.
  const connectClock = channels?.connectClock ? { now: channels.connectClock } : {};
  const tingeeConnectsPerOrg = new RateLimiter({ perMinute: 5, ...connectClock });
  const tingeeConnectsAll = new RateLimiter({ perMinute: 30, maxKeys: 1, ...connectClock });
  // Connecting a CalDAV calendar makes calls from this server's address to a server the member names (C6d, #2126, #5521):
  // a few tries a minute per member and a deployment-wide cap (like Tingee/SePay), so connecting cannot exhaust outbound capacity or knock on hosts.
  const caldavConnectsPerMember = new RateLimiter({ perMinute: 5, ...connectClock });
  const caldavConnectsAll = new RateLimiter({ perMinute: 30, maxKeys: 1, ...connectClock });
  // The same for SePay, which allows 3 calls a second per address: connecting makes one read call, so an org may try a few times a minute and the whole deployment a few more.
  const sepayConnectsPerOrg = new RateLimiter({ perMinute: 5, ...connectClock });
  const sepayConnectsAll = new RateLimiter({ perMinute: 30, maxKeys: 1, ...connectClock });
  // Per-org cap on manual channel avatar backfill requests (#9013).
  const avatarSyncsPerOrg = new RateLimiter({ perMinute: 6, ...connectClock });
  // Per-org cap on deterministic GNT XML/PDF tax receipt parse requests (#10904).
  const receiptParsesPerOrg = new RateLimiter({ perMinute: 20, ...connectClock });
  // Shared per-user + per-org + per-process rate limiter for pre-save connector probes (#8835).
  const connectorProbeLimiter = channels?.connectorProbeLimiter ?? new ConnectorProbeRateLimiter(connectClock);
  const oauthPendingSelections = channels?.oauthPendingSelections ?? new OAuthPendingSelectionStore(connectClock);
  const defaultTaxLookupLimiter = getSharedTaxLookupLimiter(runtime);
  // Vy's brief on Home has its own rate limit and one-at-a-time lock, so opening Home never makes a reply or post draft wait.
  const briefs = draftBucket();
  // "Tuần này" has a rate limit of its own, apart from the brief's, so the two cards of Home never make each other wait.
  const weeklies = draftBucket();
  // Its model calls have a budget of their own (a few a minute for each member and for the org, one at a time for a member), apart from the reply drafts'.
  // A summary is a long call a member waits for: one at a time for a member, a few a minute.
  const summaries = draftBucket(4, 20);
  // A translation is a shorter call than a summary and any reader may ask: its own budget, apart from the summaries'.
  const translations = draftBucket(6, 30);
  // The transcript is translated a chunk a request, the page asking again while it is open: its own, higher rate, so a one-hour transcript is not stopped by the summary's.
  const transcriptTranslations = draftBucket(20, 60);
  // A question across meetings (A3, #3161) is one model call over at most 40 lines and any member may ask: its own budget, apart from the summaries' and the translations'.
  const asks = draftBucket(6, 30);
  const meetingBriefs = draftBucket(6, 30);
  // The weekly digest (#3949) is one call per click: its own budget, so it never makes a brief or a question wait.
  const meetingDigests = draftBucket(6, 30);
  // Picking what to do first on the Open actions tab (#8899) is one short call per click: its own budget, so it never makes a digest, a brief or a question wait.
  const meetingOpenFocus = draftBucket(6, 30);
  // Rolling up what customers keep raising (#9050) is one call per click over at most 60 short facts: its own budget, so it never makes a digest, a brief, a question or an open focus wait.
  const meetingCustomerVoice = draftBucket(6, 30);
  // Writing the status of a project from its meetings (#9051) is one call per click over at most 60 short facts: its own budget, so it never makes a digest, a brief, a question or an open focus wait.
  const meetingProjectStatus = draftBucket(6, 30);
  // Naming who an action item belongs to (#3921) is one short call per click: its own budget, so it never makes a brief or a question wait.
  const meetingAssignees = draftBucket(12, 60);
  // Checking a meeting's agenda against its transcript (#3959) reads a whole transcript: its own budget, a few a minute, so it never makes a summary or a question wait.
  const meetingAdherence = draftBucket(6, 30);
  // Drafting minutes from typed notes for an unrecorded meeting (#5129): one call per click, own budget so it does not contend with other Vy calls.
  const meetingNotesMinutes = draftBucket(6, 30);
  // Proposing project tasks from a note (#2598): one call per click, own budget so it does not contend with meetings.
  const noteTaskProposals = draftBucket(6, 30);
  // Notes N8 (#1677): independent budgets for summarizing notes and suggesting personal to-dos.
  const noteSummaryBudget = draftBucket(6, 30);
  const noteSuggestBudget = draftBucket(6, 30);
  // Notes v2 (#3563): independent budgets for Vy daily planner and unfiled inbox organizer.
  const noteTodoPlanBudget = draftBucket(6, 30);
  const noteOrganizeBudget = draftBucket(6, 30);
  const noteKnowledgeQaBudget = draftBucket(10, 40);
  const noteTranscriptBudget = draftBucket(6, 30);
  const emailDrafts = draftBucket();
  const suggestionBudget = () => draftBucket(12, 60);
  const conversationAi: ConversationAi = { reader: conversationReader ?? null, intentBudget: suggestionBudget(), contactBudget: suggestionBudget(), cache: new IntentCache() };
  // The sales coworker's guess at the company a person works at (#2438) has a budget of its own, and the same reader and model.
  const companyAi: CompanyAi = { reader: conversationReader ?? null, budget: suggestionBudget() };
  // The finance coworker's sentence on the Kế toán overview (#2631): the same reader and model, a budget of its own, and it is told only aggregated figures.
  const financeOverviewAi = overviewAi(conversationReader?.overviewSentence ? { overviewSentence: conversationReader.overviewSentence.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's note on the month-close checklist: the same reader and model, a budget of its own; told which items are open and no count or date.
  const financeMonthCloseAi = monthCloseAi(conversationReader?.monthCloseNote ? { monthCloseNote: conversationReader.monthCloseNote.bind(conversationReader) } : null, suggestionBudget());
  const financeMonthEndSummaryAi = monthEndSummaryAi(conversationReader?.monthEndSummary ? { monthEndSummary: conversationReader.monthEndSummary.bind(conversationReader) } : null, suggestionBudget());
  const financeTaxCalendarBriefAi = taxCalendarBriefAi(
    conversationReader?.taxCalendarBrief ? { taxCalendarBrief: conversationReader.taxCalendarBrief.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const financeRecurringSalesBriefAi = recurringSalesBriefAi(
    conversationReader?.recurringSalesBrief ? { recurringSalesBrief: conversationReader.recurringSalesBrief.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const financeDocumentRequestAssistAi = documentRequestAssistAi(
    conversationReader?.documentRequestAssist
      ? { documentRequestAssist: conversationReader.documentRequestAssist.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const financeTaxRiskExplanationDraftAi = taxRiskExplanationDraftAi(
    conversationReader?.draftTaxRiskExplanation
      ? { draftTaxRiskExplanation: conversationReader.draftTaxRiskExplanation.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const financeOwnerTaxBriefAi = ownerTaxBriefAi(
    conversationReader?.ownerTaxBriefNote
      ? { ownerTaxBriefNote: conversationReader.ownerTaxBriefNote.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const financeSupplierRiskSummaryAi = supplierRiskSummaryAi(
    conversationReader?.supplierRiskSummary
      ? { supplierRiskSummary: conversationReader.supplierRiskSummary.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const monthEndReportCache = new MonthEndReportCache();
  const loadEnrichedTaxCalendarHub = (
    orgId: string,
    actor: UserActor,
    input: TaxCalendarHubInput,
  ): Promise<TaxCalendarHubOut> => {
    const horizon = input.horizon ?? '90d';
    const fctCadence = input.fctCadence ?? 'per_occurrence';
    const scopeKey = `${horizon}:${input.year ?? ''}:${fctCadence}`;
    return monthEndReportCache.getOrCompute(
      {
        kind: 'tax_calendar_hub',
        orgId,
        userId: actor.userId,
        legalEntityId: input.legalEntityId,
        month: scopeKey,
      },
      async () => {
        const hub = await runtime.query<TaxCalendarHubOut>('finance.tax_calendar.hub', input, { actor, orgId });
        if (hub.entityKind === 'household') return hub;
        const openMonths = [
          ...new Set(
            hub.items
              .filter((item) => item.filingStatus === 'not_filed' && item.daysLeft <= 90 && /^\d{4}-\d{2}$/.test(item.period))
              .map((item) => item.period),
          ),
        ].slice(0, 2);
        if (openMonths.length === 0) return hub;
        await runtime.query('finance.explain.access', { legalEntityId: hub.legalEntityId }, { actor, orgId });
        const riskByPeriod = new Map<string, TaxCalendarRiskPeriodCounts>();
        const audits = await Promise.all(
          openMonths.map(async (month) => {
            try {
              const audit = await monthEndReportCache.getOrCompute(
                { kind: 'tax_risk_audit', orgId, userId: actor.userId, legalEntityId: hub.legalEntityId, month },
                () => runtime.query<TaxRiskAuditReport>('finance.tax_risk_audit.period', { month, legalEntityId: hub.legalEntityId }, { actor, orgId }),
              );
              return { month, audit };
            } catch {
              return null;
            }
          }),
        );
        for (const entry of audits) {
          if (!entry) continue;
          const totalFindings = entry.audit.counts.high + entry.audit.counts.medium + entry.audit.counts.low;
          riskByPeriod.set(entry.month, {
            hardBlockers: entry.audit.counts.hardBlockers,
            nonHardFindings: Math.max(0, totalFindings - entry.audit.counts.hardBlockers),
          });
        }
        return applyRiskBlockersToHub(hub, riskByPeriod);
      },
      () =>
        runtime.query(
          'finance.explain.access',
          input.legalEntityId === undefined ? {} : { legalEntityId: input.legalEntityId },
          { actor, orgId },
        ),
    );
  };
  // The finance coworker's note on the year-end checklist (#5283): the same reader and model, a budget of its own; told which items are open and can be done now, and no count or date.
  const financeYearEndAi = yearEndAi(conversationReader?.yearEndNote ? { yearEndNote: conversationReader.yearEndNote.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's plain-words explanation of the 02/CNKD-TNCN-QTT worksheet (#5293): the same reader and model, a budget of its own; told strictly non-PII worksheet facts.
  const financeHouseholdQttAi = householdQttAi(conversationReader?.householdQttNote ? { householdQttNote: conversationReader.householdQttNote.bind(conversationReader) } : null, suggestionBudget());
  // The accounting coworker's note on the 30/60/90-day cash forecast (#4391): the same reader and model, a budget of its own; told the computed figures and dates only.
  const financeCashForecastAi = cashForecastAi(conversationReader?.cashForecastSentence ? { cashForecastSentence: conversationReader.cashForecastSentence.bind(conversationReader) } : null, suggestionBudget());
  const financeBudgetAlertAi = budgetAlertAi(conversationReader?.budgetAlertSentence ? { budgetAlertSentence: conversationReader.budgetAlertSentence.bind(conversationReader) } : null, suggestionBudget());
  // The accounting coworker that reads a question about the books (#5181): the same reader and model, a budget of its own; told only the owner's question with its dates and numbers blanked out, and it chooses an entry of a closed catalogue.
  const financeAskBooksAi = askBooksAi(conversationReader?.askBooksPick ? { askBooksPick: conversationReader.askBooksPick.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's plain-words note beside the VAT worksheet (#5422): the same reader and model, a budget of its own; told closed facts only (no amount, count, date or name).
  const financeVatWorkingAi = vatWorkingAi(conversationReader?.vatWorkingNote ? { vatWorkingNote: conversationReader.vatWorkingNote.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's sentence naming the late sales invoices of a VAT working (#3540): the same reader and model, a budget of its own; told invoice numbers and periods only.
  const financeVatLateAi = vatLateAi(conversationReader?.vatLateSentence ? { vatLateSentence: conversationReader.vatLateSentence.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's possible reason per flagged expense line (#4392): the same reader and model, a budget of its own; told no figure at all.
  const financeExpenseVarianceAi = expenseVarianceAi(conversationReader?.expenseVarianceNotes ? { expenseVarianceNotes: conversationReader.expenseVarianceNotes.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's possible thing to look at per hit of the monthly review of unusual entries (#5182): the same reader and model, a budget of its own; told fixed labels only, no figure, date, code or name.
  const financeUnusualEntriesAi = unusualEntriesAi(conversationReader?.unusualEntriesNotes ? { unusualEntriesNotes: conversationReader.unusualEntriesNotes.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's sentences on the quarter card (#5183): the same reader and model, a budget of its own; told fixed row names and movement labels, never a figure, a date, a code or a name.
  const financeQuarterSummaryAi = quarterSummaryAi(conversationReader?.quarterSummaryNotes ? { quarterSummaryNotes: conversationReader.quarterSummaryNotes.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's explanation of the quarterly CIT estimate worksheet (#6710): the same reader and model, a budget of its own; told the worksheet's figures, its one rate and its two dates only.
  const financeCitEstimateAi = citEstimateAi(conversationReader?.citEstimateNote ? { citEstimateNote: conversationReader.citEstimateNote.bind(conversationReader) } : null, suggestionBudget());
  const financeFctClassifyAi = fctClassifyAi(
    conversationReader?.classifyFct ? { classifyFct: conversationReader.classifyFct.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const financeCapitalizationGuardAi = capitalizationGuardAi(
    conversationReader?.classifyCapitalizationGuard
      ? { classifyCapitalizationGuard: conversationReader.classifyCapitalizationGuard.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const financeOpeningInvoiceDraftAi = openingInvoiceDraftAi(
    conversationReader?.openingInvoiceDraft ? { openingInvoiceDraft: conversationReader.openingInvoiceDraft.bind(conversationReader) } : null,
    draftBucket(6, 30),
  );
  const financeAdvanceSettleAi = advanceSettleAi(
    conversationReader?.advanceSettleProposal ? { advanceSettleProposal: conversationReader.advanceSettleProposal.bind(conversationReader) } : null,
    draftBucket(6, 30),
  );
  const financeIntakeAi = intakeClassifyAi(
    conversationReader?.classifyIntakeDocument ? { classifyIntakeDocument: conversationReader.classifyIntakeDocument.bind(conversationReader) } : null,
    draftBucket(20, 60),
  );
  const financeExportTemplateSuggestAi = exportTemplateSuggestAi(
    conversationReader?.suggestExportTemplate ? { suggestExportTemplate: conversationReader.suggestExportTemplate.bind(conversationReader) } : null,
    draftBucket(10, 40),
  );
  const financeLyDraftAi = lyActionDraftAi(
    conversationReader?.draftLyAction ? { draftLyAction: conversationReader.draftLyAction.bind(conversationReader) } : null,
    draftBucket(20, 60),
  );
  // The finance coworker's one line on why a bank line may be a payroll payment (#2532): the same reader and model, a budget of its own; told the kind, month, amount and date only.
  const financePayrollMatchAi = payrollMatchAi(conversationReader?.payrollMatchSentence ? { payrollMatchSentence: conversationReader.payrollMatchSentence.bind(conversationReader) } : null, suggestionBudget());
  // The accounting coworker's one sentence on why a money-in bank line may match a completed eSign deposit request (#4723): non-PII facts only.
  const financeSignDepositMatchAi = signDepositMatchAi(conversationReader?.signDepositMatchSentence ? { signDepositMatchSentence: conversationReader.signDepositMatchSentence.bind(conversationReader) } : null, suggestionBudget());
  const financeMarketplaceLineAi = marketplaceLineAi(conversationReader?.marketplaceLineSentence ? { marketplaceLineSentence: conversationReader.marketplaceLineSentence.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's notes under the Sàn table (#3711 slice 7): the same reader and model, a budget of its own; told the fees, their age and whether it is past the cycle, per numbered row, and no platform name.
  const financeMarketplaceFeeNoteAi = marketplaceFeeNoteAi(conversationReader?.marketplaceFeeNotes ? { marketplaceFeeNotes: conversationReader.marketplaceFeeNotes.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's note on a pending marketplace settlement or payout proposal (#4389): the same reader and model, a budget of its own; told whole-dong figures, the kinds of classified lines and the entry's account codes, and no platform name.
  const financeMarketplaceProposalNoteAi = marketplaceProposalNoteAi(conversationReader?.marketplaceProposalNote ? { marketplaceProposalNote: conversationReader.marketplaceProposalNote.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's words on the originals (XML) that arrived after an invoice was posted (#2376): the same reader and model, a budget of its own; told closed codes only (which totals differ and which way, whether the lines line up, the signature state), never an amount or a word of the original.
  const financeOriginalDifferenceAi = originalDifferenceAi(conversationReader?.originalDifferenceNote ? { originalDifferenceNote: conversationReader.originalDifferenceNote.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's first mapping for the columns of an unrecognised order report (#4036): told the masked sheet the worker recorded (header texts and the shapes of a few values) and nothing else; a budget of its own.
  const financeMarketplaceColumnsAi = marketplaceColumnsAi(conversationReader?.marketplaceColumns ? { marketplaceColumns: conversationReader.marketplaceColumns.bind(conversationReader) } : null, suggestionBudget());
  const financeBankCandidatesLineAi = bankCandidatesLineAi(conversationReader?.bankCandidatesLineSentence ? { bankCandidatesLineSentence: conversationReader.bankCandidatesLineSentence.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker's pick of the account for an open bank line that names no party (#5421): the same reader and model, a budget of its own; told the direction, the statement's text with its numbers masked and the options code decided, and answering one key or none.
  const financeBankLineAccountAi = bankLineAccountAi(conversationReader?.bankLineAccount ? { bankLineAccount: conversationReader.bankLineAccount.bind(conversationReader) } : null, suggestionBudget());
  const financeSupplierPayableLineAi = supplierPayableLineAi(conversationReader?.supplierPayableLineSentence ? { supplierPayableLineSentence: conversationReader.supplierPayableLineSentence.bind(conversationReader) } : null, suggestionBudget());
  const financeMisaCheckLineAi = misaCheckLineAi(conversationReader?.misaCheckLineSentence ? { misaCheckLineSentence: conversationReader.misaCheckLineSentence.bind(conversationReader) } : null, suggestionBudget());
  // The accounting coworker's notes on the kinds of blocker on the AMIS preview (#3904): the same reader and model, a budget of its own; told the kinds on the list and nothing else.
  const financeMisaAmisBlockerNotesAi = misaAmisBlockerNotesAi(conversationReader?.misaAmisBlockerNotes ? { misaAmisBlockerNotes: conversationReader.misaAmisBlockerNotes.bind(conversationReader) } : null, suggestionBudget());
  // The finance coworker on payroll (#2534, #2815): the same reader and model, independent budgets per action so `Promise.all([prepare, flag])` in the UI does not self-contend on `running`.
  const payrollPrepareBudget = suggestionBudget();
  const payrollAi: PayrollAi = {
    reader: conversationReader?.payrollPrepare && conversationReader.payrollFlag && conversationReader.payrollExplain
      ? {
          payrollPrepare: conversationReader.payrollPrepare.bind(conversationReader),
          payrollFlag: conversationReader.payrollFlag.bind(conversationReader),
          payrollExplain: conversationReader.payrollExplain.bind(conversationReader),
          ...(conversationReader.payrollDiffExplain ? { payrollDiffExplain: conversationReader.payrollDiffExplain.bind(conversationReader) } : {}),
        }
      : null,
    budget: payrollPrepareBudget,
    prepareBudget: payrollPrepareBudget,
    flagBudget: suggestionBudget(),
    explainBudget: suggestionBudget(),
    diffBudget: suggestionBudget(),
  };
  const selfPayrollExplainAi: PayrollExplainAi = {
    reader: conversationReader?.payrollExplain ? { payrollExplain: conversationReader.payrollExplain.bind(conversationReader) } : null,
    budget: suggestionBudget(),
  };
  const laborCheckAi: LaborCheckAi = {
    reader: conversationReader?.laborCheck ? { laborCheck: conversationReader.laborCheck.bind(conversationReader) } : null,
    budget: suggestionBudget(),
  };
  const recruitingBriefAi: RecruitingBriefAi = {
    reader: conversationReader?.recruitingBrief ? { recruitingBrief: conversationReader.recruitingBrief.bind(conversationReader) } : null,
    budget: suggestionBudget(),
  };
  const attendanceAnomaliesAi: AttendanceAnomaliesAi = {
    reader: conversationReader?.attendanceAnomalies ? { attendanceAnomalies: conversationReader.attendanceAnomalies.bind(conversationReader) } : null,
    budget: suggestionBudget(),
  };
  const shiftCoverageAi: ShiftCoverageAi = {
    reader: conversationReader?.shiftCoverageSuggest ? { shiftCoverageSuggest: conversationReader.shiftCoverageSuggest.bind(conversationReader) } : null,
    budget: suggestionBudget(),
  };
  const hrExecutiveAi: ExecutiveDigestAi = {
    reader: conversationReader?.hrExecutiveDigest ? { hrExecutiveDigest: conversationReader.hrExecutiveDigest.bind(conversationReader) } : null,
    budget: suggestionBudget(),
  };
  const hrRaiseImpactAi: RaiseImpactAi = {
    reader: conversationReader?.hrRaiseImpactSummary ? { hrRaiseImpactSummary: conversationReader.hrRaiseImpactSummary.bind(conversationReader) } : null,
    budget: suggestionBudget(),
  };
  const absenceCoverageAi: AbsenceCoverageAi = {
    reader: conversationReader?.absenceCoverageSummary ? { absenceCoverageSummary: conversationReader.absenceCoverageSummary.bind(conversationReader) } : null,
    budget: suggestionBudget(),
  };
  const probationAi = hrProbationAi(
    conversationReader?.hrProbationSummary
      ? { hrProbationSummary: conversationReader.hrProbationSummary.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const staffExpenseAi = hrStaffExpenseAi(
    conversationReader?.hrStaffExpenseBrief
      ? { hrStaffExpenseBrief: conversationReader.hrStaffExpenseBrief.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const selfHrAi = hrSelfAi(
    conversationReader && (conversationReader.hrRequestDraft || conversationReader.hrPolicyQa)
      ? {
          ...(conversationReader.hrRequestDraft ? { hrRequestDraft: conversationReader.hrRequestDraft.bind(conversationReader) } : {}),
          ...(conversationReader.hrPolicyQa ? { hrPolicyQa: conversationReader.hrPolicyQa.bind(conversationReader) } : {}),
        }
      : null,
    suggestionBudget(),
    suggestionBudget(),
  );
  const addendumAi = hrAddendumAi(
    conversationReader && (conversationReader.hrAddendumCheck || conversationReader.hrContractRenewalCheck)
      ? {
          ...(conversationReader.hrAddendumCheck
            ? { hrAddendumCheck: conversationReader.hrAddendumCheck.bind(conversationReader) }
            : {}),
          ...(conversationReader.hrContractRenewalCheck
            ? { hrContractRenewalCheck: conversationReader.hrContractRenewalCheck.bind(conversationReader) }
            : {}),
        }
      : null,
    suggestionBudget(),
  );
  const okrAi = hrOkrAi(
    conversationReader?.hrOkrCheckinDraft
      ? { hrOkrCheckinDraft: conversationReader.hrOkrCheckinDraft.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const hrStage7fAi: HrStage7fAi = {
    reader:
      conversationReader && (conversationReader.hrJdDraft || conversationReader.hrScorecardSummary)
        ? {
            ...(conversationReader.hrJdDraft ? { hrJdDraft: conversationReader.hrJdDraft.bind(conversationReader) } : {}),
            ...(conversationReader.hrScorecardSummary
              ? { hrScorecardSummary: conversationReader.hrScorecardSummary.bind(conversationReader) }
              : {}),
          }
        : null,
    jdBudget: suggestionBudget(),
    scorecardBudget: suggestionBudget(),
  };
  const receiptOcrCoworker = hrReceiptOcrAi(
    conversationReader?.receiptOcr
      ? { receiptOcr: conversationReader.receiptOcr.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const stage8dAi = hrStage8dAi(
    conversationReader && (conversationReader.hrOneOnOneSummary || conversationReader.hrPulseSummary)
      ? {
          ...(conversationReader.hrOneOnOneSummary
            ? { hrOneOnOneSummary: conversationReader.hrOneOnOneSummary.bind(conversationReader) }
            : {}),
          ...(conversationReader.hrPulseSummary
            ? { hrPulseSummary: conversationReader.hrPulseSummary.bind(conversationReader) }
            : {}),
        }
      : null,
    suggestionBudget(),
    suggestionBudget(),
  );
  const payslipDeliveryAi = hrPayslipDeliveryAi(
    conversationReader?.hrPayslipDeliverySummary
      ? { hrPayslipDeliverySummary: conversationReader.hrPayslipDeliverySummary.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const c12Ai = hrC12Ai(
    conversationReader?.hrC12ReconcileSummary
      ? { hrC12ReconcileSummary: conversationReader.hrC12ReconcileSummary.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const salaryAdvanceAi = hrSalaryAdvanceAi(
    conversationReader?.hrSalaryAdvanceSummary
      ? { hrSalaryAdvanceSummary: conversationReader.hrSalaryAdvanceSummary.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const assetClearanceAi = hrAssetClearanceAi(
    conversationReader?.hrAssetClearanceSummary
      ? { hrAssetClearanceSummary: conversationReader.hrAssetClearanceSummary.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const certificatesAi = hrCertificatesAi(
    conversationReader?.hrCertificateComplianceSummary
      ? {
          hrCertificateComplianceSummary: conversationReader.hrCertificateComplianceSummary.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const employeeDocumentsAi = hrEmployeeDocumentsAi(
    conversationReader?.hrEmployeeDocumentChecklistSummary
      ? {
          hrEmployeeDocumentChecklistSummary:
            conversationReader.hrEmployeeDocumentChecklistSummary.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const recognitionDisciplineAi = hrRecognitionDisciplineAi(
    conversationReader?.hrRecognitionDisciplineSummary
      ? {
          hrRecognitionDisciplineSummary: conversationReader.hrRecognitionDisciplineSummary.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const approvalTriageAi = hrApprovalTriageAi(
    conversationReader?.hrApprovalTriage
      ? {
          hrApprovalTriage: conversationReader.hrApprovalTriage.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const candidateEmailAi = hrCandidateEmailAi(
    conversationReader?.hrCandidateEmailDraft
      ? {
          hrCandidateEmailDraft: conversationReader.hrCandidateEmailDraft.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const candidateScreenAi = hrCandidateScreenAi(
    conversationReader?.hrCandidateScreenDraft
      ? {
          hrCandidateScreenDraft: conversationReader.hrCandidateScreenDraft.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const reviewDraftAi = hrReviewDraftAi(
    conversationReader?.hrReviewDraft
      ? {
          hrReviewDraft: conversationReader.hrReviewDraft.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const pitFinalizationAi = hrPitFinalizationAi(
    conversationReader?.hrPitFinalizationSummary
      ? {
          hrPitFinalizationSummary: conversationReader.hrPitFinalizationSummary.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const contractorAi = hrContractorAi(
    conversationReader?.hrContractorPayoutCheck
      ? {
          hrContractorPayoutCheck: conversationReader.hrContractorPayoutCheck.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const preboardingAi = hrPreboardingAi(
    conversationReader?.hrPreboardingReadiness
      ? {
          hrPreboardingReadiness: conversationReader.hrPreboardingReadiness.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const shiftScheduleAi = hrShiftScheduleAi(
    conversationReader?.hrShiftScheduleCheck
      ? {
          hrShiftScheduleCheck: conversationReader.hrShiftScheduleCheck.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const timesheetFreezeAi = hrTimesheetFreezeAi(
    conversationReader?.hrTimesheetFreezeCheck
      ? {
          hrTimesheetFreezeCheck: conversationReader.hrTimesheetFreezeCheck.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const payrollVarianceAi = hrPayrollVarianceAi(
    conversationReader?.hrPayrollVarianceDigest
      ? {
          hrPayrollVarianceDigest: conversationReader.hrPayrollVarianceDigest.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const payrollGlReconcileAi = hrPayrollGlReconcileAi(
    conversationReader?.hrPayrollGlReconcileExplain
      ? {
          hrPayrollGlReconcileExplain:
            conversationReader.hrPayrollGlReconcileExplain.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const payrollPitAnnualAi = hrPayrollPitAnnualAi(
    conversationReader?.hrPayrollPitAnnualExplain
      ? {
          hrPayrollPitAnnualExplain:
            conversationReader.hrPayrollPitAnnualExplain.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const payrollBhxhReconcileAi = hrPayrollBhxhReconcileAi(
    conversationReader?.hrPayrollBhxhReconcileExplain
      ? {
          hrPayrollBhxhReconcileExplain:
            conversationReader.hrPayrollBhxhReconcileExplain.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const offboardingBlockerAi = hrOffboardingBlockerAi(
    conversationReader?.hrOffboardingExplain
      ? {
          hrOffboardingExplain:
            conversationReader.hrOffboardingExplain.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const contractConversionAi = hrContractConversionAi(
    conversationReader?.hrContractConversionAudit
      ? {
          hrContractConversionAudit:
            conversationReader.hrContractConversionAudit.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const selfHubAi = hrSelfHubAi(
    conversationReader?.hrSelfPayslipVarianceExplain
      ? {
          hrSelfPayslipVarianceExplain:
            conversationReader.hrSelfPayslipVarianceExplain.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const payrollCloseHubAi = hrPayrollCloseHubAi(
    conversationReader?.hrPayrollCloseAudit
      ? {
          hrPayrollCloseAudit: conversationReader.hrPayrollCloseAudit.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const teamManagerConsoleAi = hrTeamManagerConsoleAi(
    conversationReader?.hrTeamManagerCoverageAdvise
      ? {
          hrTeamManagerCoverageAdvise:
            conversationReader.hrTeamManagerCoverageAdvise.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  // The finance coworker's wording of a payment reminder (#2488): the same reader and model, a budget of its own. It reads no customer text (the model is told the
  // notice level, the language and the sender's name), so the org's switch for AI on its customers' messages does not apply.
  const reminderAi: ReminderAi = { reader: conversationReader?.reminderWords ? { reminderWords: conversationReader.reminderWords.bind(conversationReader) } : null, budget: suggestionBudget() };
  // The meetings coworker's wording of a follow-up email (L3, #2590): the same reader and model, a budget of its own. The model is told the language and the sender's name only.
  const followupAi: FollowupAi = { reader: conversationReader?.followupWords ? { followupWords: conversationReader.followupWords.bind(conversationReader) } : null, budget: suggestionBudget() };
  // The meetings coworker's wording of the reminder for an overdue action item (#6055 step 2): the same reader and model, a budget of its own. The model is told the language and a coarse bucket of lateness only.
  const meetingReminderAi: MeetingReminderAi = { reader: conversationReader?.meetingReminderWords ? { meetingReminderWords: conversationReader.meetingReminderWords.bind(conversationReader) } : null, budget: suggestionBudget() };
  // The finance coworker on stock (#2514): which item a goods line is about and the wording of a reorder message. The same reader and model, a budget of its own. It reads a line's
  // description and unit and the item names (no amount, party or document number), and what it answers is a suggestion a person confirms or a draft they edit.
  const stockCoworker = stockAi(
    conversationReader && (conversationReader.stockMatch || conversationReader.reorderText)
      ? {
          ...(conversationReader.stockMatch ? { stockMatch: conversationReader.stockMatch.bind(conversationReader) } : {}),
          ...(conversationReader.reorderText ? { reorderText: conversationReader.reorderText.bind(conversationReader) } : {}),
        }
      : null,
    suggestionBudget(),
  );
  // The finance coworker on a sales e-invoice draft (#2505): lines, the VAT rate the text states and the buyer, from a text a person typed. The same reader and model, a budget of its own. It is
  // told the text and the names of the customers that fit it, never an address, tax code, credential or provider data, and what it answers only fills the form as proposals.
  const einvoiceCoworker = einvoiceAi(conversationReader?.einvoiceDraft ? { einvoiceDraft: conversationReader.einvoiceDraft.bind(conversationReader) } : null, suggestionBudget());

  // The accounting coworker's explanation of the VAT rate a correcting e-invoice proposes (#3709): the same reader and model, a budget of its own. Code decides the rate and the basis (the finance
  // query); the model is told the nature, two dates and the rates only, and what it writes only explains. With AI off the screen shows the code's own reason.
  const einvoiceRateCoworker = einvoiceRateAi(conversationReader?.einvoiceRateExplanation ? { einvoiceRateExplanation: conversationReader.einvoiceRateExplanation.bind(conversationReader) } : null, suggestionBudget());
  // The accounting coworker's proposal of the reason code of an adjusting or replacing e-invoice (#3690): the same reader and model, a budget of its own. It is told the list of codes, the buyer's kind, the
  // original's lines without a price and the person's note (never stored or logged); the code it answers is picked from the list by number and checked in code, and a person confirms it.
  const einvoiceReasonCoworker = einvoiceReasonAi(conversationReader?.einvoiceReasonSuggestion ? { einvoiceReasonSuggestion: conversationReader.einvoiceReasonSuggestion.bind(conversationReader) } : null, suggestionBudget());

  // The accounting coworker's explanation of the surplus of a confirmed count of stock (#3712 slice 2b): the same reader and model, a budget of its own. Code reads the items, the total, the supplier hint and
  // the manual-entry flag (the finance query); the model is told the date, the items, the total and a supplier's name only, and what it writes only explains. A person chooses the account. With AI off the
  // screen shows its own template.
  const stockSurplusCoworker = stockSurplusAi(conversationReader?.stockSurplusNote ? { stockSurplusNote: conversationReader.stockSurplusNote.bind(conversationReader) } : null, suggestionBudget());
  const stockCostingCoworker = stockCostingAi(
    conversationReader?.stockCostingExplain ? { stockCostingExplain: conversationReader.stockCostingExplain.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const stockTransferCoworker = stockTransferAi(
    conversationReader?.stockTransferSuggest ? { stockTransferSuggest: conversationReader.stockTransferSuggest.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const stockExpiryCoworker = stockExpiryAi(
    conversationReader?.stockExpiryAlert ? { stockExpiryAlert: conversationReader.stockExpiryAlert.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const marketplaceStockAnomalyCoworker = marketplaceStockAnomalyAi(
    conversationReader?.marketplaceStockAnomaly
      ? { marketplaceStockAnomaly: conversationReader.marketplaceStockAnomaly.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );

  // The sales coworker on the lines of a quote (#2698): the same reader and model, a budget of its own. It is told the deal, the customer's latest words (only while the org's switch for AI on customers'
  // words is on) and the earlier quotes to them, and what it answers only fills the editor as proposals that a person applies or drops.
  const quoteCoworker = quoteAi(conversationReader?.quoteLines ? { quoteLines: conversationReader.quoteLines.bind(conversationReader) } : null, suggestionBudget());

  // The sales coworker's draft of the follow-up message for a "Cần theo dõi" step (#3101): the same reader and model, a budget of its own. It is told only the reason of the step and a hint, never a fact
  // of the deal; the facts and the link are composed by code, and what it answers is a text for the person to read, edit and send. Nothing is stored or sent.
  const followupCoworker = crmFollowupAi(conversationReader?.crmFollowupWords ? { crmFollowupWords: conversationReader.crmFollowupWords.bind(conversationReader) } : null, suggestionBudget());

  // Dy's brief before a booking linked to a deal (#3115): the same reader and model, a budget of its own. It is told the deal's facts and, while the org allows AI on customers' words, the latest messages the
  // member may read; what it answers is a summary and 2 to 3 points that are refused when they hold a figure, a link or a name the facts do not hold. Computed when read; nothing is stored or sent.
  const meetingBriefCoworker = meetingBriefAi(conversationReader?.meetingBrief ? { meetingBrief: conversationReader.meetingBrief.bind(conversationReader) } : null, suggestionBudget());
  // Dy's pre-meeting research brief (#4992, PM2): PM1 facts plus optional confirmed company homepage fetch, sharing the drafts' rate budget.
  const meetingResearchCoworker = meetingResearchAi(conversationReader?.meetingResearch ? { meetingResearch: conversationReader.meetingResearch.bind(conversationReader) } : null, drafts);
  // Dy's opt-in contact signature extraction (#6496, Phase 1c of #6362): on-demand signature extraction, sharing the drafts' rate budget.
  const contactProfileCoworker = contactProfileExtractAi(
    conversationReader?.extractContactProfile ? { extractContactProfile: conversationReader.extractContactProfile.bind(conversationReader) } : null,
    drafts,
  );
  // Dy's optional CRM enrichment prioritization draft (#8943): non-PII aggregate stats only, sharing the drafts' rate budget.
  const crmEnrichmentCoworker = crmEnrichmentAi(
    conversationReader?.prioritizeEnrichment ? { prioritizeEnrichment: conversationReader.prioritizeEnrichment.bind(conversationReader) } : null,
    drafts,
  );
  // Dy's opt-in bounded email-signature, quote, and booking enrichment extractor (#9547): shares drafts' rate budget.
  const crmEnrichmentSignatureCoworker = crmEnrichmentSignatureAi(
    conversationReader?.extractEnrichmentSignature
      ? { extractEnrichmentSignature: conversationReader.extractEnrichmentSignature.bind(conversationReader) }
      : null,
    drafts,
  );
  // Dy's partner pitch deck & company profile dossier draft (#9552 Slice 2c): shares drafts' rate budget and registers per-Runtime so both RPC and multipart HTTP upload invoke it under withAiScope + 'crm.company_dossier' meter.
  const companyDossierAi: CompanyDossierAi = {
    reader: conversationReader?.draftCompanyDossier
      ? { draftCompanyDossier: conversationReader.draftCompanyDossier.bind(conversationReader) }
      : null,
    meter: aiMeter,
    budget: drafts,
  };
  registerRuntimeCompanyDossierAi(runtime, companyDossierAi);
  // Dy's optional pipeline conversion funnel & lost-reason insights (#9084): strictly zero-PII aggregates, sharing drafts' rate budget.
  const pipelineInsightsCoworker = pipelineInsightsAi(
    conversationReader?.summarizePipelineInsights ? { summarizePipelineInsights: conversationReader.summarizePipelineInsights.bind(conversationReader) } : null,
    drafts,
  );
  const companyWebsiteProbe = getSharedWebsiteProbe(runtime);
  const enrichmentConnectors = createEnrichmentConnectorService();
  const contactMxChecker = createMxHealthChecker();
  // Dy's task title suggestion in "Tạo việc" from a conversation (#6577): reads caller-scoped thread facts under RLS.
  const conversationTaskTitleCoworker = conversationTaskTitleAi(
    conversationReader?.suggestTaskTitle ? { suggestTaskTitle: conversationReader.suggestTaskTitle.bind(conversationReader) } : null,
    suggestionBudget(),
  );

  // Vy's weekly status of one project (#2597): deterministic counts and task titles/comments in the member's own transaction
  // (never reading notes), then one metered model call outside it; refused when any number outside input appears.
  const projectWeeklyStatusCoworker = projectWeeklyStatusAi(
    conversationReader?.projectWeeklyStatus ? { projectWeeklyStatus: conversationReader.projectWeeklyStatus.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const projectBudgetHealthCoworker = projectBudgetHealthAi(
    conversationReader?.projectBudgetHealthBrief
      ? { projectBudgetHealthBrief: conversationReader.projectBudgetHealthBrief.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const projectTriageIntakeCoworker = projectTriageIntakeAi(
    conversationReader
      ? {
          ...(conversationReader.projectTriageIntakeAssist
            ? { projectTriageIntakeAssist: conversationReader.projectTriageIntakeAssist.bind(conversationReader) }
            : {}),
          ...(conversationReader.projectIntakeReplyDraft
            ? { projectIntakeReplyDraft: conversationReader.projectIntakeReplyDraft.bind(conversationReader) }
            : {}),
        }
      : null,
    suggestionBudget(),
  );
  const projectGoalCheckinCoworker = projectGoalCheckinAi(
    conversationReader?.projectGoalCheckinDraft ? { projectGoalCheckinDraft: conversationReader.projectGoalCheckinDraft.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const projectCustomFieldsCoworker = projectCustomFieldsAi(
    conversationReader
      ? {
          ...(conversationReader.projectCustomFieldSchemaSuggest
            ? { projectCustomFieldSchemaSuggest: conversationReader.projectCustomFieldSchemaSuggest.bind(conversationReader) }
            : {}),
          ...(conversationReader.projectCustomFieldFillSuggest
            ? { projectCustomFieldFillSuggest: conversationReader.projectCustomFieldFillSuggest.bind(conversationReader) }
            : {}),
        }
      : null,
    suggestionBudget(),
  );
  const projectMetaFieldsCoworker = projectMetaFieldsAi(
    conversationReader?.projectMetaFieldSchemaSuggest
      ? { projectMetaFieldSchemaSuggest: conversationReader.projectMetaFieldSchemaSuggest.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const projectCommsCoworker = projectCommsAi(
    conversationReader
      ? {
          ...(conversationReader.projectCommsThreadDigest
            ? { projectCommsThreadDigest: conversationReader.projectCommsThreadDigest.bind(conversationReader) }
            : {}),
          ...(conversationReader.projectCommsDecisionNoteDraft
            ? {
                projectCommsDecisionNoteDraft:
                  conversationReader.projectCommsDecisionNoteDraft.bind(conversationReader),
              }
            : {}),
          ...(conversationReader.projectCommsBlockerSummary
            ? {
                projectCommsBlockerSummary:
                  conversationReader.projectCommsBlockerSummary.bind(conversationReader),
              }
            : {}),
        }
      : null,
    suggestionBudget(),
  );
  const projectPortfolioBriefCoworker = projectPortfolioBriefAi(
    conversationReader?.projectPortfolioExecutiveBrief
      ? {
          projectPortfolioExecutiveBrief:
            conversationReader.projectPortfolioExecutiveBrief.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectOkrRiskBriefCoworker = projectOkrRiskBriefAi(
    conversationReader?.projectOkrRiskBrief
      ? {
          projectOkrRiskBrief:
            conversationReader.projectOkrRiskBrief.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectCashGapBriefCoworker = projectCashGapBriefAi(
    conversationReader?.projectCashGapBrief
      ? {
          projectCashGapBrief:
            conversationReader.projectCashGapBrief.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectRetainerAdvisorCoworker = projectRetainerAdvisorAi(
    conversationReader?.projectRetainerAdvisor
      ? {
          projectRetainerAdvisor:
            conversationReader.projectRetainerAdvisor.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectMarginAuditCoworker = projectMarginAuditAi(
    conversationReader?.projectMarginAudit
      ? {
          projectMarginAudit:
            conversationReader.projectMarginAudit.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const notesWikiSopAuditCoworker = notesWikiSopAuditAi(
    conversationReader?.notesWikiSopAudit
      ? {
          notesWikiSopAudit:
            conversationReader.notesWikiSopAudit.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectSopAdvisorCoworker = projectSopAdvisorAi(
    conversationReader?.projectSopAdvisor
      ? {
          projectSopAdvisor:
            conversationReader.projectSopAdvisor.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectExpenseCostAuditCoworker = projectExpenseCostAuditAi(
    conversationReader?.projectExpenseCostAudit
      ? {
          projectExpenseCostAudit:
            conversationReader.projectExpenseCostAudit.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectTimeBillingAuditCoworker = projectTimeBillingAuditAi(
    conversationReader?.projectTimeBillingAudit
      ? {
          projectTimeBillingAudit:
            conversationReader.projectTimeBillingAudit.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectChangeOrderDraftCoworker = projectChangeOrderDraftAi(
    conversationReader?.projectChangeOrderDraft
      ? {
          projectChangeOrderDraft:
            conversationReader.projectChangeOrderDraft.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectCrmKickoffCoworker = projectCrmKickoffAi(
    conversationReader?.projectCrmKickoffPlan
      ? {
          projectCrmKickoffPlan:
            conversationReader.projectCrmKickoffPlan.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectMessengerThreadActionsCoworker = projectMessengerThreadActionsAi(
    conversationReader?.projectMessengerThreadActions
      ? {
          projectMessengerThreadActions:
            conversationReader.projectMessengerThreadActions.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const teamworkMobileDailyBriefCoworker = teamworkMobileDailyBriefAi(
    conversationReader?.teamworkMobileDailyBrief
      ? {
          teamworkMobileDailyBrief:
            conversationReader.teamworkMobileDailyBrief.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectHandoverCoworker = projectHandoverAi(
    conversationReader
      ? {
          ...(conversationReader.projectHandoverClientSummary
            ? {
                projectHandoverClientSummary:
                  conversationReader.projectHandoverClientSummary.bind(conversationReader),
              }
            : {}),
          ...(conversationReader.projectHandoverRetroDraft
            ? {
                projectHandoverRetroDraft:
                  conversationReader.projectHandoverRetroDraft.bind(conversationReader),
              }
            : {}),
        }
      : null,
    suggestionBudget(),
  );
  const projectBulkTriageCoworker = projectBulkTriageAi(
    conversationReader?.projectBulkTriageSuggest
      ? {
          projectBulkTriageSuggest:
            conversationReader.projectBulkTriageSuggest.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectCycleSummaryCoworker = projectCycleSummaryAi(
    conversationReader?.projectCycleSummary ? { projectCycleSummary: conversationReader.projectCycleSummary.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const projectPortalCoworker = projectPortalAi(
    conversationReader
      ? {
          ...(conversationReader.portalStatusDraft
            ? { portalStatusDraft: conversationReader.portalStatusDraft.bind(conversationReader) }
            : {}),
          ...(conversationReader.projectPortalFeedbackDigest
            ? {
                projectPortalFeedbackDigest:
                  conversationReader.projectPortalFeedbackDigest.bind(conversationReader),
              }
            : {}),
          ...(conversationReader.projectPortalReplyDraft
            ? {
                projectPortalReplyDraft:
                  conversationReader.projectPortalReplyDraft.bind(conversationReader),
              }
            : {}),
        }
      : null,
    suggestionBudget(),
  );
  const projectPortalDocReminderCoworker = projectPortalDocReminderAi(
    conversationReader?.projectPortalDocReminderDraft
      ? {
          projectPortalDocReminderDraft:
            conversationReader.projectPortalDocReminderDraft.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectEsignHandoffCoworker = projectEsignHandoffAi(
    conversationReader?.projectEsignHandoffDraft
      ? {
          projectEsignHandoffDraft:
            conversationReader.projectEsignHandoffDraft.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectPortalCashCsatCoworker = projectPortalCashCsatAi(
    conversationReader?.projectPortalCashCsatDraft
      ? {
          projectPortalCashCsatDraft:
            conversationReader.projectPortalCashCsatDraft.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectClientDeliveryBriefCoworker = projectClientDeliveryBriefAi(
    conversationReader?.projectClientDeliveryBrief
      ? {
          projectClientDeliveryBrief:
            conversationReader.projectClientDeliveryBrief.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const projectScheduleCoworker = projectScheduleAi(
    conversationReader?.projectScheduleRiskAssist
      ? {
          projectScheduleRiskAssist:
            conversationReader.projectScheduleRiskAssist.bind(conversationReader),
        }
      : null,
    suggestionBudget(),
  );
  const meetingPortalUpdateCoworker = meetingPortalUpdateAi(
    conversationReader?.meetingPortalUpdateDraft
      ? { meetingPortalUpdateDraft: conversationReader.meetingPortalUpdateDraft.bind(conversationReader) }
      : null,
    draftBucket(6, 30),
    aiPrice,
  );
  const projectRoadmapCoworker = projectRoadmapAi(
    conversationReader
      ? {
          ...(conversationReader.roadmapDedupe ? { roadmapDedupe: conversationReader.roadmapDedupe.bind(conversationReader) } : {}),
          ...(conversationReader.roadmapChangelogDraft ? { roadmapChangelogDraft: conversationReader.roadmapChangelogDraft.bind(conversationReader) } : {}),
          ...(conversationReader.roadmapSignalMatch ? { roadmapSignalMatch: conversationReader.roadmapSignalMatch.bind(conversationReader) } : {}),
        }
      : null,
    suggestionBudget(),
  );
  const projectTriageCoworker = projectTriageAi(
    conversationReader?.projectTriageAssist ? { projectTriageAssist: conversationReader.projectTriageAssist.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const projectIssueTriageCoworker = projectIssueTriageAi(
    conversationReader?.projectIssueTriageSuggest
      ? { projectIssueTriageSuggest: conversationReader.projectIssueTriageSuggest.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const projectAutomationCoworker = projectAutomationAi(
    conversationReader
      ? {
          ...(conversationReader.projectAutomationRuleDraft
            ? { projectAutomationRuleDraft: conversationReader.projectAutomationRuleDraft.bind(conversationReader) }
            : {}),
          ...(conversationReader.projectAutomationVySuggest
            ? { projectAutomationVySuggest: conversationReader.projectAutomationVySuggest.bind(conversationReader) }
            : {}),
        }
      : null,
    suggestionBudget(),
  );
  const projectGithubCoworker = projectGithubAi(
    conversationReader
      ? {
          ...(conversationReader.projectGithubPrSummary
            ? { projectGithubPrSummary: conversationReader.projectGithubPrSummary.bind(conversationReader) }
            : {}),
          ...(conversationReader.projectGithubIssueMatch
            ? { projectGithubIssueMatch: conversationReader.projectGithubIssueMatch.bind(conversationReader) }
            : {}),
        }
      : null,
    suggestionBudget(),
  );
  const projectWorkloadCoworker = projectWorkloadAi(
    conversationReader?.projectWorkloadRebalanceAssist
      ? { projectWorkloadRebalanceAssist: conversationReader.projectWorkloadRebalanceAssist.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const projectDeliveryInsightsCoworker = projectDeliveryInsightsAi(
    conversationReader?.projectDeliveryInsights
      ? { projectDeliveryInsights: conversationReader.projectDeliveryInsights.bind(conversationReader) }
      : null,
    suggestionBudget(),
  );
  const signCoworker = signAi(
    signAiReader ?? null,
    draftBucket(4, 20),
    draftBucket(4, 20),
    draftBucket(6, 30),
  );
  const signAcceptanceCoworker = signAcceptanceAi(
    conversationReader?.signAcceptanceDraft ? { signAcceptanceDraft: conversationReader.signAcceptanceDraft.bind(conversationReader) } : null,
    suggestionBudget(),
  );
  const signDiffCoworker = signAi(signAiReader ?? null, draftBucket(6, 30));
  const signDrafterCoworker = signAi(signAiReader ?? null, draftBucket(6, 30));
  const signVaultCoworker = signAi(signAiReader ?? null, draftBucket(10, 40));
  const signPlaybookCoworker = signAi(signAiReader ?? null, draftBucket(6, 30));

  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throw toORPCError(error);
    }
  };
  // Demo comments of the offline sandbox, by org, for the per-org cap on the intake they share.
  const sandboxStamps = new Map<string, number[]>();
  // Every model call a handler makes counts against the org's AI budget (@ludy/agent's metered(), #2382): the scope names
  // the org and the meter that asks in this member's own authority.
  const inOrg = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) =>
    guard(async () => {
      const orgId = await resolveOrg(runtime, context.user, context.orgSlug);
      const actor = actorOf(context.user);
      return aiMeter ? withAiScope({ orgId, meter: aiMeter(actor) }, () => fn(orgId, actor)) : fn(orgId, actor);
    });
  // A model call refused because the org's AI budget of the month is spent: said as it is, so the Inbox and the panels
  // show "Vy đã hết ngân sách tháng này" and the owner knows what to do. Posting, reading and exports are unaffected.
  const refuseBudget = (error: unknown): void => {
    if (error instanceof AiBudgetExhaustedError) {
      throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đã hết ngân sách tháng này; chủ tổ chức có thể nâng ngân sách hoặc đợi sang tháng mới. Sổ sách và mọi việc không cần AI vẫn chạy bình thường', {
        scope: error.scope,
        ...(error.retryAt ? { retryAt: error.retryAt } : {}),
      });
    }
  };
  // A procedure of a module this deployment leaves out (LUDY_MODULES, plan Decision 12) answers like a route that
  // does not exist, before any database work. The contract is shared, so the procedure stays in the router.
  const finance = runtime.installed('finance');
  // A command that takes an idempotency key: the key travels in the options, never in the command's input.
  const keyed = <O, I extends { idempotencyKey: string } = { idempotencyKey: string }>(context: RpcContext, name: string, input: I): Promise<O> =>
    inOrg(context, (orgId, actor) => {
      const { idempotencyKey, ...rest } = input;
      return runtime.execute<O>(name, rest, { actor, orgId, idempotencyKey });
    });
  const inFinance = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!finance) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun tài chính chưa được bật' });
    return inOrg(context, fn);
  };
  // The catalogue check and the name proposals it makes belong to a MISA connection of one product (#4152, #4124): the connector of THAT product must be on in this deployment, or the answer is the same 404 as for a
  // deployment without the connector. The connection is looked up here for its product; an id the org does not hold needs either product on, and the command then answers its own not found. Ids are compared without case.
  const requireMisaConnectorOf = async (actor: UserActor, orgId: string, connectionId: string) => {
    const rows = await runtime.query<MisaAmisConnection[]>('finance.misa_amis_connection.list', {}, { actor, orgId });
    const wanted = connectionId.toLowerCase();
    const product = rows.find((r) => r.id.toLowerCase() === wanted)?.product;
    if (!channels || !(product === 'asp' ? channels.misaAsp : product === 'amis' ? channels.misaAmis : channels.misaAmis || channels.misaAsp)) {
      throw new DomainError('MISA_AMIS_DISABLED', 404, product === 'asp' ? 'Bộ kết nối MISA ASP chưa được bật trên hệ thống này' : 'Bộ kết nối MISA AMIS chưa được bật trên hệ thống này');
    }
  };
  // Whether the seller authorizes this marketplace adapter on the platform's page (it then has an App Key beside its sealed secret).
  const isMarketplaceAuthorized = (id: string): boolean => (MARKETPLACE_AUTHORIZED_ADAPTERS as readonly string[]).includes(id);
  // The e-invoice provider this deployment offers under an adapter id (EINVOICE_SANDBOX and, later, one switch per real adapter), or nothing.
  // Whether this deployment can give a seller a push address for an adapter (#4348): the adapter takes pushes (its id is on the contract's list), the API's public URL is an https URL a platform can reach and a credential
  // broker runs, which the push route needs too. The providers list tells the card with it, so the card is not drawn where the command would refuse.
  // On an adapter that runs on Ludy's own partner app (#5491) this is true too: a PARTNER connection gets pushes at the app's one callback address (no address to paste), an own-app connection its own key address.
  const pushOffered = (adapter: string): boolean =>
    (MARKETPLACE_PUSH_ADAPTERS as readonly string[]).includes(adapter) &&
    (marketplaceProviderOf(adapter)?.partnerApp === undefined || (channels?.marketplaceAppPush ?? []).includes(adapter)) &&
    marketplaceHookBaseUsable(channels?.apiUrl) &&
    channels?.broker !== undefined &&
    channels.broker.id !== 'none';
  // Whether a connection runs on Ludy's own partner app (#5491): the deployment runs the adapter on one AND the connection holds the app's public id (kept beside the sealed secret; the secret is never opened here).
  const isPartnerConnection = (row: { appKey?: string | null | undefined }, provider: MarketplaceProvider | undefined): boolean => provider?.partnerApp !== undefined && row.appKey === provider.partnerApp.publicId;
  const marketplaceProviderOf = (id: string): MarketplaceProvider | undefined => (Object.hasOwn(channels?.marketplaceProviders ?? {}, id) ? channels?.marketplaceProviders?.[id] : undefined);
  // The two answers about a connection and Ludy's own partner app (#5491, #5500, #5565), from ONE comparison, used by the list and by Authorize so they never disagree. `row.partnerApp` here is the raw marker the
  // connect command wrote (the `partner_app` column), not the list's flow flag. `partnerApp` (the FLOW) follows the public id kept in the clear: it is the deployment's current partner id, the same comparison that picks the
  // consent address. `partnerAppChanged` is true for a marked connection whose adapter is offered here and whose id is no longer the deployment's current one (or the deployment dropped its partner app): a partner seller
  // has no key to fix, so the card words it as "connect again" and Authorize is refused. An adapter that is off says nothing. Public ids only; no secret is opened.
  const partnerAppStateOf = (row: Pick<MarketplaceConnection, 'provider' | 'appKey' | 'partnerApp'>): { partnerApp: boolean; partnerAppChanged: boolean } => {
    const provider = marketplaceProviderOf(row.provider.slice('marketplace_'.length));
    const current = provider?.partnerApp !== undefined && row.appKey === provider.partnerApp.publicId;
    return { partnerApp: current, partnerAppChanged: !current && row.partnerApp === true && provider !== undefined };
  };
  const einvoiceProviderOf = (id: string): EInvoiceProvider | undefined => (Object.hasOwn(channels?.einvoiceProviders ?? {}, id) ? channels?.einvoiceProviders?.[id] : undefined);
  // The commands check the role again; this answers first, in words, before anything is sealed or called.
  const requireOwnerOrAdmin = async (context: RpcContext, message: string) => {
    const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
    if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, message);
  };
  // The assisted tax portal sync (issue #325): the steps check the member's role again in their commands; the password
  // in login's input goes to the portal and nowhere else.
  const inPortalSync = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor, sync: PortalSync) => Promise<T>) =>
    inFinance(context, (orgId, actor) => {
      if (!portalSync) throw new DomainError('PORTAL_SYNC_DISABLED', 404, 'Chức năng lấy dữ liệu từ cổng thuế chưa được bật trên máy chủ này');
      return fn(orgId, actor, portalSync);
    });

  // The multi-client home screen reads up to four orgs at once, a transaction each, on the API's pool of ten
  // connections (#495): one screen per user at a time and two per process; another is refused at once (OVERLOADED).
  const clientScreens = new ConcurrencyLimiter({ total: 2, perKey: 1 });

  const social = runtime.installed('social');
  const inSocial = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!social) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun mạng xã hội chưa được bật' });
    return inOrg(context, fn);
  };
  // The command or query checks the input again and its answer has the contract's shape (oRPC validates it).
  const socialCommand =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inSocial(context, (orgId, actor) => runtime.execute<O>(name, input, { actor, orgId }));
  const socialQuery =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inSocial(context, (orgId, actor) => runtime.query<O>(name, input, { actor, orgId }));

  // The crm module (#1314): its procedures answer 404 when the deployment leaves it out, as Social's do.
  const crm = runtime.installed('crm');
  const inCrm = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!crm) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun CRM chưa được bật' });
    return inOrg(context, fn);
  };
  const crmCommand =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inCrm(context, (orgId, actor) => runtime.execute<O>(name, input, { actor, orgId }));

  // The notes module (#1671): its procedures answer 404 when the deployment leaves it out, as CRM's do.
  const notes = runtime.installed('notes');
  const inNotes = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!notes) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Ghi chú chưa được bật' });
    return inOrg(context, fn);
  };
  const notesCommand =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inNotes(context, (orgId, actor) => runtime.execute<O>(name, input, { actor, orgId }));
  // Notes commands whose callers may send an optional caller-generated idempotencyKey for retry deduplication (#9410).
  const notesOptionalKeyCommand =
    (name: string) =>
    <O, I extends { idempotencyKey?: string | undefined } = { idempotencyKey?: string | undefined }>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inNotes(context, (orgId, actor) => {
        const { idempotencyKey, ...rest } = input;
        return runtime.execute<O>(name, rest, { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) });
      });
  const notesQuery =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inNotes(context, (orgId, actor) => runtime.query<O>(name, input, { actor, orgId }));

  // The meetings module (#2576): its procedures answer 404 when the deployment leaves it out.
  const meetings = runtime.installed('meetings');
  const inMeetings = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!meetings) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Cuộc họp chưa được bật' });
    return inOrg(context, fn);
  };
  // The minutes channels' API half (meeting-chat.ts): the credential broker seals (never opens); the worker job kernel-meeting-chat opens and posts.
  const minutesChat = (): MinutesChatDeps => {
    if (!channels) throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
    return { runtime, broker: channels.broker, publicUrl: channels.publicUrl ?? '', ...channels.minutes };
  };
  const meetingsCommand =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inMeetings(context, (orgId, actor) => runtime.execute<O>(name, input, { actor, orgId }));
  // A command whose caller may send its own key for a repeat of the call (meetings.create from a phone whose answer was lost): the key goes to the runtime, never into the command's input.
  // The key space is the member's (`user:<id>`), not the token's: a client that sends a key must keep one key per call, and not reuse it under a rotated token.
  const meetingsOptionalKeyCommand =
    (name: string) =>
    <O, I extends { idempotencyKey?: string | undefined } = { idempotencyKey?: string | undefined }>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inMeetings(context, (orgId, actor) => {
        const { idempotencyKey, ...rest } = input;
        return runtime.execute<O>(name, rest, { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) });
      });
  const meetingsQuery =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inMeetings(context, (orgId, actor) => runtime.query<O>(name, input, { actor, orgId }));
  // The HR module (#2530): its procedures answer 404 when the deployment leaves it out, as the notes module's do. Owners and admins only (the database's policy and
  // every command's and query's access); every read is a sensitive query.
  const hr = runtime.installed('hr');
  const inHr = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!hr) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Nhân sự chưa được bật' });
    return inOrg(context, fn);
  };
  const hrChatSaves = new HrChatSaveBudget();
  const hrChatTests = new HrChatTestBudget();
  const hrChat = (): HrChatDeps => ({
    runtime,
    broker: channels?.broker ?? null,
    publicUrl: channels?.publicUrl ?? '',
    saves: hrChatSaves,
    tests: hrChatTests,
  });
  const hrChatScope = async <T>(
    context: RpcContext,
    fn: (scope: { orgId: string; orgSlug: string | null; actor: UserActor; role: OrgSummary['role'] }) => Promise<T>,
  ) => {
    if (!hr) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Nhân sự chưa được bật' });
    return guard(async () => {
      const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
      return fn({ orgId, orgSlug: context.orgSlug, actor: actorOf(context.user), role });
    });
  };
  const hrCommand =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inHr(context, (orgId, actor) => runtime.execute<O>(name, input, { actor, orgId }));
  const payrollReads = (orgId: string, actor: UserActor): PayrollReads => ({
    authorize: () => runtime.query('hr.payroll.coworker.access', {}, { actor, orgId }),
    sheet: (runId) => runtime.query<HrRunSheet>('hr.payroll.run.sheet', { runId }, { actor, orgId }),
    runs: (legalEntityId) => runtime.query<HrRunSummary[]>('hr.payroll.run.list', { limit: 120, legalEntityId }, { actor, orgId }),
    payslip: (lineId) => runtime.query<HrPayslip>('hr.payroll.line.payslip', { lineId }, { actor, orgId }),
    previewDiff: (input) => runtime.query('hr.payroll.preview_diff', input, { actor, orgId }),
  });
  const selfPayrollExplainReads = (orgId: string, actor: UserActor): SelfPayrollExplainReads => ({
    authorize: () => runtime.query('hr.self.request_draft.context', {}, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.self.ai_status', {}, { actor, orgId })).aiStopped,
    payslip: (lineId) => runtime.query<HrPayslip>('hr.self.payslip.get', { lineId }, { actor, orgId }),
  });
  const laborCheckPorts = (orgId: string, actor: UserActor): LaborCheckPorts => ({
    read: (input) => runtime.query<HrLaborCheckSnapshot>('hr.payroll.labor_check.read', input, { actor, orgId }),
    record: (kind, checked) => runtime.execute('hr.payroll.labor_check.audit', { kind, checked }, { actor, orgId }),
  });
  const recruitingBriefPorts = (orgId: string, actor: UserActor): RecruitingBriefPorts => ({
    read: (candidateId, lang, includeNotes) =>
      runtime.query<HrRecruitingBriefSnapshot>('hr.recruiting.brief.read', { candidateId, lang, includeNotes }, { actor, orgId }),
    record: (candidateId, aiReason, includeNotes) =>
      runtime.execute('hr.recruiting.brief.audit', { candidateId, aiReason, includeNotes }, { actor, orgId }),
  });
  const attendanceAnomaliesPorts = (orgId: string, actor: UserActor): AttendanceAnomaliesPorts => ({
    read: (input) => runtime.query<HrAttendanceAnomaliesSnapshot>('hr.attendance.anomalies.read', input, { actor, orgId }),
    record: (month, legalEntityId, aiReason) =>
      runtime.execute('hr.attendance.anomalies.audit', { month, legalEntityId, aiReason }, { actor, orgId }),
  });
  const shiftCoveragePorts = (orgId: string, actor: UserActor): ShiftCoveragePorts => ({
    read: (input) => runtime.query<HrShiftCoverageSnapshot>('hr.shift.coverage.read', input, { actor, orgId }),
    record: (legalEntityId, weekStart, aiReason, conflictCount) =>
      runtime.execute('hr.shift.coverage.audit', { legalEntityId, weekStart, aiReason, conflictCount }, { actor, orgId }),
  });
  const hrExecutivePorts = (orgId: string, actor: UserActor): ExecutiveDigestPorts => ({
    read: (input) => runtime.query<HrExecutiveDigestSource>('hr.executive.digest.read', input, { actor, orgId }),
    record: (legalEntityId, asOfMonth, windowMonths, aiReason) =>
      runtime.execute('hr.executive.digest.audit', { legalEntityId, asOfMonth, windowMonths, aiReason }, { actor, orgId }),
  });
  const hrRaiseImpactPorts = (orgId: string, actor: UserActor): RaiseImpactPorts => ({
    read: (input) => runtime.query<HrRaiseImpactSource>('hr.payroll.raise.impact_read', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.payroll.raise.ai_status', {}, { actor, orgId })).aiStopped,
    record: (legalEntityId, month, aiReason) =>
      runtime.execute('hr.payroll.raise.impact_audit', { legalEntityId, month, aiReason }, { actor, orgId }),
  });
  const absenceCoveragePorts = (orgId: string, actor: UserActor): AbsenceCoveragePorts => ({
    read: (input) => runtime.query<HrAbsenceCoverageSnapshot>('hr.team.absence_coverage.read', input, { actor, orgId }),
    record: (legalEntityId, departmentId, startOn, endOn, aiReason, absenceCount) =>
      runtime.execute(
        'hr.team.absence_coverage.audit',
        { legalEntityId, departmentId, startOn, endOn, aiReason, absenceCount },
        { actor, orgId },
      ),
  });
  const hrProbationPorts = (orgId: string, actor: UserActor): HrProbationPorts => ({
    read: (input) => runtime.query<HrProbationBriefSource>('hr.probation.brief.read', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.probation.ai_status', {}, { actor, orgId })).aiStopped,
    record: (input) => runtime.execute('hr.probation.brief.audit', input, { actor, orgId }),
  });
  const hrStaffExpensePorts = (orgId: string, actor: UserActor): HrStaffExpenseBriefPorts => ({
    read: (input) =>
      runtime.query<HrStaffExpenseBriefSourceData>('hr.staff_expense.brief.read', input, { actor, orgId }),
    isAiStopped: async () =>
      (await runtime.query<{ aiStopped: boolean }>('hr.staff_expense.brief.ai_status', {}, { actor, orgId }))
        .aiStopped,
    record: (input) => runtime.execute('hr.staff_expense.brief.audit', input, { actor, orgId }),
  });
  const hrSelfAiPorts = (orgId: string, actor: UserActor): HrSelfAiPorts => ({
    readDraftContext: () => runtime.query<HrSelfAiStatusContext>('hr.self.request_draft.context', {}, { actor, orgId }),
    searchPolicyNotes: (input) => runtime.query<HrSelfPolicySearchContext>('hr.self.policy_qa.search', input, { actor, orgId }),
    isAiStopped: async (includeNotes = false) =>
      (await runtime.query<{ aiStopped: boolean }>('hr.self.ai_status', { includeNotes }, { actor, orgId })).aiStopped,
  });
  const hrSalaryAdvancePorts = (orgId: string, actor: UserActor): HrSalaryAdvancePorts => ({
    readSource: (input) => runtime.query<HrSalaryAdvanceAiSource>('hr.self.salary_advance.ai_source', input, { actor, orgId }),
    readAiStatus: () => runtime.query<HrSelfAiStatusContext>('hr.self.ai_status', { includeNotes: false }, { actor, orgId }),
    isAiStopped: async () =>
      (await runtime.query<{ aiStopped: boolean }>('hr.self.ai_status', { includeNotes: false }, { actor, orgId })).aiStopped,
  });
  const hrAddendumPorts = (orgId: string, actor: UserActor): HrAddendumPorts => ({
    read: (input) => runtime.query<HrAddendumCheckSource>('hr.addendum.check.read', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.addendum.ai_status', {}, { actor, orgId })).aiStopped,
    record: (input) => runtime.execute('hr.addendum.check.audit', input, { actor, orgId }),
  });
  const hrPayslipDeliveryPorts = (orgId: string, actor: UserActor): HrPayslipDeliveryPorts => ({
    read: (input) => runtime.query<HrPayslipDeliveryAiSource>('hr.payslip.email.ai_source', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.addendum.ai_status', {}, { actor, orgId })).aiStopped,
    record: (input) => runtime.execute('hr.payslip.email.ai_audit', input, { actor, orgId }),
  });
  const hrC12Ports = (orgId: string, actor: UserActor): HrC12Ports => ({
    read: (input) => runtime.query<HrC12AiSource>('hr.declaration.c12.ai_source', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.addendum.ai_status', {}, { actor, orgId })).aiStopped,
    record: (input) => runtime.execute('hr.declaration.c12.ai_audit', input, { actor, orgId }),
  });
  const hrContractRenewalPorts = (orgId: string, actor: UserActor): HrContractRenewalPorts => ({
    read: (input) => runtime.query<HrContractRenewalCheckSource>('hr.contract.renewal_check.read', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.contract.renewal_ai_status', {}, { actor, orgId })).aiStopped,
    record: (input) => runtime.execute('hr.contract.renewal_check.audit', input, { actor, orgId }),
  });
  const hrOkrPorts = (orgId: string, actor: UserActor): HrOkrPorts => ({
    read: (input) => runtime.query<HrOkrDraftSource>('hr.okr.draft.read', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.okr.ai_status', {}, { actor, orgId })).aiStopped,
    record: (input) => runtime.execute('hr.okr.draft.audit', input, { actor, orgId }),
  });
  const hrJdDraftPorts = (orgId: string, actor: UserActor): HrJdDraftPorts => ({
    authorize: (input) =>
      runtime.query<{ openingId: string | null; aiStopped: boolean }>('hr.recruiting.jd_draft.authorize', input, {
        actor,
        orgId,
      }),
    record: (input) => runtime.execute('hr.recruiting.jd_draft.audit', input, { actor, orgId }),
  });
  const hrScorecardSummaryPorts = (orgId: string, actor: UserActor): HrScorecardSummaryPorts => ({
    read: (input) => runtime.query<HrScorecardSummarySnapshot>('hr.recruiting.scorecard.summary_read', input, { actor, orgId }),
    record: (input) => runtime.execute('hr.recruiting.scorecard.summary_audit', input, { actor, orgId }),
  });
  const hrCandidateEmailDraftPorts = (orgId: string, actor: UserActor): HrCandidateEmailDraftPorts => ({
    read: (input) => runtime.query<HrCandidateEmailDraftSource>('hr.recruiting.email.draft_read', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
    record: (input) => runtime.execute('hr.recruiting.email.draft_audit', input, { actor, orgId }),
  });
  const hrStage8dPorts = (orgId: string, actor: UserActor): HrStage8dPorts => ({
    readOneOnOneSource: (input) => runtime.query<HrOneOnOneAiSource>('hr.one_on_one.ai_source', input, { actor, orgId }),
    recordOneOnOneAudit: (input) => runtime.execute('hr.one_on_one.draft_audit', input, { actor, orgId }),
    readPulseSource: (input) => runtime.query<HrPulseThemeAiSource>('hr.pulse.survey.ai_source', input, { actor, orgId }),
    recordPulseAudit: (input) => runtime.execute('hr.pulse.survey.theme_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrAssetClearancePorts = (orgId: string, actor: UserActor): HrAssetClearancePorts => ({
    readSource: (input) => runtime.query<HrAssetClearanceAiSource>('hr.assets.clearance_ai_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.assets.clearance_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrCertificatesPorts = (orgId: string, actor: UserActor): HrCertificatesPorts => ({
    readSource: (input) => runtime.query<HrCertificateComplianceSource>('hr.certificates.compliance_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.certificates.compliance_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrEmployeeDocumentsPorts = (orgId: string, actor: UserActor): HrEmployeeDocumentsPorts => ({
    readSource: (input) =>
      runtime.query<HrEmployeeDocumentChecklistAiSource>('hr.employee_document.checklist_ai_source', input, {
        actor,
        orgId,
      }),
    recordAudit: (input) => runtime.execute('hr.employee_document.checklist_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrRecognitionDisciplinePorts = (orgId: string, actor: UserActor): HrRecognitionDisciplinePorts => ({
    readSource: (input) => runtime.query<HrRecognitionDisciplineAiSource>('hr.recognition_discipline.ai_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.recognition_discipline.summary_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrApprovalTriagePorts = (orgId: string, actor: UserActor): HrApprovalTriagePorts => ({
    readSource: (input) => runtime.query<HrApprovalTriageAiSource>('hr.approvals.triage_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.approvals.triage_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrCandidateScreenPorts = (orgId: string, actor: UserActor): HrCandidateScreenPorts => ({
    readSource: (input) => runtime.query<HrRecruitingScreenSnapshot>('hr.recruiting.screen_read', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.recruiting.screen_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrReviewDraftPorts = (orgId: string, actor: UserActor): HrReviewDraftPorts => ({
    readSource: (input) => runtime.query<HrAppraisalReviewDraftSource>('hr.appraisal.draft_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.appraisal.draft_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrPitFinalizationPorts = (orgId: string, actor: UserActor): HrPitFinalizationPorts => ({
    readSource: (input) => runtime.query<HrPitFinalizationAiSource>('hr.declarations.pit_finalization.ai_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.declarations.pit_finalization.ai_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrContractorAiPorts = (orgId: string, actor: UserActor): HrContractorAiPorts => ({
    readSource: (input) => runtime.query<HrContractorAiSource>('hr.contractor.ai_check_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.contractor.ai_check', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrPreboardingAiPorts = (orgId: string, actor: UserActor): HrPreboardingAiPorts => ({
    readSource: (input) => runtime.query<HrPreboardingAiSource>('hr.preboarding.ai_readiness_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.preboarding.ai_readiness', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrShiftScheduleAiPorts = (orgId: string, actor: UserActor): HrShiftScheduleAiPorts => ({
    readSource: (input) => runtime.query<HrShiftScheduleAiSource>('hr.shift.schedule_ai_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.shift.schedule_ai', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrTimesheetFreezeAiPorts = (orgId: string, actor: UserActor): HrTimesheetFreezeAiPorts => ({
    readSource: (input) => runtime.query<HrTimesheetFreezeAiSource>('hr.timesheet_period.ai_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.timesheet_period.ai_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrPayrollVarianceAiPorts = (orgId: string, actor: UserActor): HrPayrollVarianceAiPorts => ({
    readSource: (input) => runtime.query<HrPayrollVarianceAiSource>('hr.payroll.variance.ai_source', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.payroll.variance.ai_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrPayrollGlReconcileAiPorts = (orgId: string, actor: UserActor): HrPayrollGlReconcileAiPorts => ({
    readSource: (input) => runtime.execute<HrPayrollGlReconcileResult>('hr.payroll.gl_reconcile.read', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.payroll.gl_reconcile.ai_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrPayrollPitAnnualAiPorts = (orgId: string, actor: UserActor): HrPayrollPitAnnualAiPorts => ({
    readSource: (input) => runtime.query<HrPayrollPitAnnualReconcileResult>('hr.payroll.pit_annual.reconcile', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.payroll.pit_annual.ai_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrPayrollBhxhReconcileAiPorts = (orgId: string, actor: UserActor): HrPayrollBhxhReconcileAiPorts => ({
    readSource: (input) => runtime.query<HrPayrollBhxhReconcileResult>('hr.payroll.bhxh_reconcile.read', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.payroll.bhxh_reconcile.ai_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrOffboardingBlockerAiPorts = (orgId: string, actor: UserActor): HrOffboardingBlockerAiPorts => ({
    readSource: (input) => runtime.query<HrOffboardingSettlementHubResult>('hr.offboarding.settlement_hub', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.offboarding.ai_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.stage8d.ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrContractConversionAiPorts = (orgId: string, actor: UserActor): HrContractConversionAiPorts => ({
    readHub: (input) => runtime.query<HrContractConversionHubResult>('hr.contract.conversion_hub', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.contract.conversion_ai_audit', input, { actor, orgId }),
    isAiStopped: async () => (await runtime.query<{ aiStopped: boolean }>('hr.contract.conversion_ai_status', {}, { actor, orgId })).aiStopped,
  });
  const hrSelfHubAiPorts = (orgId: string, actor: UserActor): HrSelfHubAiPorts => ({
    readHub: (input) => runtime.query<HrSelfHubReadResult>('hr.self.hub.read', input, { actor, orgId }),
    recordAudit: (input) => runtime.execute('hr.self.hub.ai_audit', input, { actor, orgId }),
    readAiStatus: () => runtime.query<HrSelfHubAiStatusResult>('hr.self.hub.ai_status', {}, { actor, orgId }),
  });
  const hrPayrollCloseHubAiPorts = (orgId: string, actor: UserActor): HrPayrollCloseHubAiPorts => ({
    readHub: (input) =>
      runtime.execute<HrPayrollCloseHubResult>('hr.payroll.close_hub.read', input, {
        actor,
        orgId,
      }),
    recordAudit: (input) =>
      runtime.execute('hr.payroll.close_hub.ai_audit', input, { actor, orgId }),
    readAiStatus: (input) =>
      runtime.query<HrPayrollCloseHubAiStatusResult>('hr.payroll.close_hub.ai_status', input, {
        actor,
        orgId,
      }),
  });
  const hrTeamManagerConsoleAiPorts = (
    orgId: string,
    actor: UserActor,
  ): HrTeamManagerConsoleAiPorts => ({
    readConsole: (input) =>
      runtime.query<HrTeamManagerConsoleResult>('hr.team.manager_console.read', input, {
        actor,
        orgId,
      }),
    recordAudit: (input) =>
      runtime.execute('hr.team.manager_console.ai_audit', input, { actor, orgId }),
    readAiStatus: (input) =>
      runtime.query<HrTeamManagerConsoleAiStatusResult>(
        'hr.team.manager_console.ai_status',
        input,
        { actor, orgId },
      ),
  });
  const hrQuery =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inHr(context, (orgId, actor) => runtime.query<O>(name, input, { actor, orgId }));
  // The projects module (#2591): its procedures answer 404 when the deployment leaves it out.
  const projects = runtime.installed('projects');
  const inProjects = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!projects) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Dự án chưa được bật' });
    return inOrg(context, fn);
  };
  const projectsCommand =
    (name: string) =>
    <O, I extends { idempotencyKey: string } = { idempotencyKey: string }>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inProjects(context, (orgId, actor) => {
        const { idempotencyKey, ...rest } = input;
        return runtime.execute<O>(name, rest, { actor, orgId, idempotencyKey });
      });
  const projectsQuery =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inProjects(context, (orgId, actor) => runtime.query<O>(name, input, { actor, orgId }));

  // The eSign module (#3323, #3325, #3351): answers 404 when the deployment leaves it out, and send / create_link omit idempotency.
  const sign = runtime.installed('sign');
  const inSign = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!sign) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Ký kết chưa được bật' });
    return inOrg(context, fn);
  };
  const signCommand =
    (name: string) =>
    <O, I extends { idempotencyKey?: string | undefined } = { idempotencyKey?: string | undefined }>({
      context,
      input,
    }: {
      context: RpcContext;
      input: I;
    }): Promise<O> =>
      inSign(context, (orgId, actor) => {
        const { idempotencyKey, ...rest } = input;
        return runtime.execute<O>(name, rest, { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) });
      });
  const signNoIdempotencyCommand =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inSign(context, (orgId, actor) => runtime.execute<O>(name, input, { actor, orgId }));
  const signQuery =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inSign(context, (orgId, actor) => runtime.query<O>(name, input, { actor, orgId }));

  // The analytics module (#9060, #9127): answers 404 when the deployment leaves it out; per-org toggle enforced via MODULE_OFF.
  const analytics = runtime.installed('analytics');
  const inAnalytics = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!analytics) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Phân tích chưa được bật' });
    return inOrg(context, fn);
  };
  const analyticsCommand =
    (name: string) =>
    <O, I extends { idempotencyKey?: string | undefined } = { idempotencyKey?: string | undefined }>({
      context,
      input,
    }: {
      context: RpcContext;
      input: I;
    }): Promise<O> =>
      inAnalytics(context, (orgId, actor) => {
        const { idempotencyKey, ...rest } = input;
        return runtime.execute<O>(name, rest, { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) });
      });
  const analyticsNoIdempotencyCommand =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inAnalytics(context, (orgId, actor) => runtime.execute<O>(name, input, { actor, orgId }));
  const analyticsQuery =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inAnalytics(context, (orgId, actor) => runtime.query<O>(name, input, { actor, orgId }));

  // Ludy Messenger Phase 2A (#9580, Refs #9274): answers 404 when the deployment leaves it out; per-org toggle enforced via MODULE_OFF.
  const messenger = runtime.installed('messenger');
  const messengerVyBudget = draftBucket(6, 30);
  const inMessenger = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!messenger) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Tin nhắn chưa được bật' });
    return inOrg(context, fn);
  };
  const messengerCommand =
    (name: string) =>
    <O, I extends { idempotencyKey?: string | undefined } = { idempotencyKey?: string | undefined }>({
      context,
      input,
    }: {
      context: RpcContext;
      input: I;
    }): Promise<O> =>
      inMessenger(context, (orgId, actor) => {
        const { idempotencyKey, ...rest } = input;
        return runtime.execute<O>(name, rest, { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) });
      });
  const messengerQuery =
    (name: string) =>
    <I, O>({ context, input }: { context: RpcContext; input: I }): Promise<O> =>
      inMessenger(context, (orgId, actor) => runtime.query<O>(name, input, { actor, orgId }));

  // The ads module (#2217): its procedures answer 404 when the deployment leaves it out, as the notes module's do.
  const ads = runtime.installed('ads');
  const email = runtime.installed('email');
  // The proposal request an ads change makes (kernel.proposal.request): the command it would run once approved, and what that
  // command's preparer takes.
  const adsRequestOf = (change: AdsChangeRequest) => {
    switch (change.change) {
      case 'write_enable':
        return { command: 'ads.write.enable', input: {} };
      case 'account_enable':
        return { command: 'ads.account.enable_write', input: { adAccountId: change.adAccountId } };
      case 'cap_set':
        return {
          command: 'ads.cap.set',
          input: { scope: change.scope, ...(change.adAccountId ? { adAccountId: change.adAccountId } : {}), period: change.period, amount: change.amount, currency: change.currency },
        };
      case 'launches_unblock':
        return { command: 'ads.launches.unblock', input: {} };
      case 'campaign_launch':
        return { command: 'ads.campaign.launch', input: { draftId: change.draftId } };
      // What can start or raise spend on a running ad (#3835, W4): each asks through its own preparer, and the approval runs the command.
      case 'object_resume':
        return { command: 'ads.object.resume', input: { launchId: change.launchId, slot: change.slot } };
      case 'budget_raise':
        return { command: 'ads.budget.raise', input: { launchId: change.launchId, dailyBudget: change.dailyBudget } };
      case 'schedule_extend':
        return { command: 'ads.schedule.extend', input: { launchId: change.launchId, endOn: change.endOn } };
    }
  };
  const inEmail = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!email) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Email chưa được bật' });
    return inOrg(context, fn);
  };
  const inAds = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor) => Promise<T>) => {
    if (!ads) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun Quảng cáo chưa được bật' });
    return inOrg(context, fn);
  };

  // The connector of an OAuth provider this deployment configured, for an owner or admin of the org in the header.
  // The commands check the role again; checking first keeps a member from learning how the deployment is set up.
  const oauthConnector = async (context: RpcContext, provider: string) => {
    const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
    if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
    // An ad platform (ADR-0040) connects only where the Ads module runs: its accounts are linked as the grant is finished.
    if (isAdProviderId(provider) && !runtime.installed('ads')) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Mô-đun Quảng cáo chưa được bật');
    // The write connection of an ad account (ADR-0043, W0b) is the owner's, and only while the org's switch is on: nobody is sent through
    // the platform's dialog for a token the org may not hold. The command that attaches it checks both again.
    if (isAdWriteProviderId(provider)) {
      if (role !== 'owner') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới kết nối được để chạy quảng cáo');
      const state = await runtime.query<{ writeEnabled: boolean }>('ads.write.state', {}, { actor: actorOf(context.user), orgId });
      if (!state.writeEnabled) throw new DomainError('ADS_WRITE_OFF', 409, 'Chủ sở hữu chưa bật việc chạy quảng cáo cho tổ chức này');
    }
    const connector = channels?.connectors?.[provider];
    if (!channels || !connector) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh này chưa được cấu hình trên máy chủ');
    // Checked before an attempt is written or used up: without a key the tokens could never be sealed, and the user
    // would go through the provider's dialog for nothing.
    if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
    return { orgId, actor: actorOf(context.user), connector, broker: channels.broker };
  };
  const calendarRedirectUri = (provider: string) => `${(channels?.publicUrl ?? '').replace(/\/$/, '')}/calendar/oauth/${provider}/callback`;
  // The adapter of a calendar provider this deployment configured, for a member who edits (a viewer has no calendar of
  // their own to connect). The commands check the role again.
  const calendarAdapter = async (context: RpcContext, provider: string) => {
    const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
    if (role === 'viewer') throw new DomainError('FORBIDDEN', 403, 'Người xem không kết nối được lịch');
    const adapter = channels?.calendars?.[provider];
    if (!channels || !adapter) throw new DomainError('CALENDAR_PROVIDER_DISABLED', 404, 'Loại lịch này chưa được cấu hình trên máy chủ');
    // Checked before an attempt is written or used up: without a key the tokens could never be sealed.
    if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
    return { orgId, actor: actorOf(context.user), adapter, broker: channels.broker };
  };
  const meetingPlatformRedirectUri = (platform: string) => `${(channels?.publicUrl ?? '').replace(/\/$/, '')}/meetings/oauth/${platform}/callback`;
  // The adapter of a meeting platform this deployment configured and that has a connect dialog, for a member who edits (a viewer connects nothing). The commands check the role again.
  const meetingPlatformConnector = async (context: RpcContext, platform: string) => {
    const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
    if (role === 'viewer') throw new DomainError('FORBIDDEN', 403, 'Người xem không kết nối được nền tảng họp');
    const adapter = channels?.meetingPlatforms?.[platform];
    if (!channels || !hasOAuth(adapter)) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Nền tảng họp này chưa được cấu hình trên máy chủ');
    // Checked before an attempt is written or used up: without a key the tokens could never be sealed.
    if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
    return { orgId, actor: actorOf(context.user), adapter, broker: channels.broker };
  };
  // The org's team chat for Social alerts (#863): the target is checked with the platform and sealed here, then saved by
  // the command. The API never reads it back: a test line is only asked for, and the worker sends it.
  const chatAlertTests = new ChatAlertTestBudget();
  const chatAlertSaves = new ChatAlertSaveBudget();
  const chatAlertScope = async (context: RpcContext) => {
    if (!social) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun mạng xã hội chưa được bật' });
    const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
    return { orgId, actor: actorOf(context.user), role };
  };
  // Stock photos (#1106): members and above, in an org with Social, on a deployment with the key, within the budget;
  // the order makes every refusal happen before any call to Pexels.
  const stockScope = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor, stock: StockPhotos) => Promise<T>) => {
    if (!social) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun mạng xã hội chưa được bật' });
    return guard(async () => {
      const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
      const stock = channels?.stockPhotos;
      if (!stock) throw new DomainError('STOCK_PHOTOS_DISABLED', 404, 'Ảnh từ Pexels chưa được bật trên máy chủ này');
      if (role === 'viewer') throw new DomainError('FORBIDDEN', 403, 'Người xem không tìm hoặc lưu được ảnh vào thư viện');
      const actor = actorOf(context.user);
      const ticket = stock.budget.take(orgId, actor.userId);
      if (!ticket.allowed) throw new DomainError('RATE_LIMITED', 429, 'Bạn đã tìm hoặc lưu nhiều ảnh trong phút này, hãy thử lại sau ít phút', { retryAfterSeconds: ticket.retryAfterSeconds });
      return fn(orgId, actor, stock);
    });
  };
  // The CSV import's image URLs (#1258): members and above, in an org with Social; the budget is per URL, so each
  // refused one says so on its row.
  const mediaUrlScope = async <T>(context: RpcContext, fn: (orgId: string, actor: UserActor, urls: MediaUrls) => Promise<T>) => {
    if (!social) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun mạng xã hội chưa được bật' });
    return guard(async () => {
      const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
      if (role === 'viewer') throw new DomainError('FORBIDDEN', 403, 'Người xem không thêm được ảnh vào thư viện');
      const urls = channels?.mediaUrls;
      if (!urls) throw new DomainError('MEDIA_URLS_DISABLED', 404, 'Máy chủ này chưa tải ảnh từ đường dẫn');
      return fn(orgId, actorOf(context.user), urls);
    });
  };
  const oauthRedirectUri = (provider: string) => `${(channels?.publicUrl ?? '').replace(/\/$/, '')}/channels/oauth/${provider}/callback`;

  const router = os.router({
    me: {
      get: os.me.get.handler(({ context }) =>
        guard(async () => {
          const actor = actorOf(context.user);
          if (externalOrgSync?.mode !== 'jwt' || context.user.extension) {
            const { orgs, welcomePending } = await runtime.forUser(actor, async (db) => {
              const visibleOrgs = await sessionOrgs(db, context.user.userId, context.user.sessionId ?? null);
              const pending = !context.user.extension && visibleOrgs.length > 0
                ? await safeIsWelcomeMailPending(db, context.user.userId)
                : false;
              return { orgs: visibleOrgs, welcomePending: pending };
            });
            if (welcomePending && orgs[0]) {
              await maybeEnqueueWelcomeMail(runtime, actor, orgs[0].orgId, null, context.acceptLanguage);
            }
            return {
              userId: context.user.userId,
              email: context.user.email,
              displayName: context.user.name,
              orgs,
            };
          }

          let activeOrgId: string | null = null;
          if (context.user.issuer && context.user.externalOrgs !== undefined) {
            const synced = await syncUserExternalOrgs(runtime, externalOrgSync.db, {
              actor,
              externalIssuer: context.user.issuer,
              claims: context.user.externalOrgs,
              activeExternalOrgId: context.user.activeExternalOrgId ?? null,
            });
            activeOrgId = synced.activeOrgId;
          }

          const { orgs, linked, welcomePending } = await runtime.forUser(actor, async (db) => {
            const visibleOrgs = await sessionOrgs(db, context.user.userId, context.user.sessionId ?? null);
            const externalLinks = context.user.issuer ? await listUserExternalOrgs(db, context.user.userId, context.user.issuer) : [];
            const pending = visibleOrgs.length > 0 ? await safeIsWelcomeMailPending(db, context.user.userId) : false;
            return { orgs: visibleOrgs, linked: externalLinks, welcomePending: pending };
          });

          const linkedOrgIds = new Set(linked.map((entry) => entry.orgId));
          if (activeOrgId === null && context.user.activeExternalOrgId) {
            activeOrgId =
              linked.find((entry) => entry.externalOrgId === context.user.activeExternalOrgId && entry.linkStatus === 'active')?.orgId ?? null;
          }
          if (activeOrgId !== null && !orgs.some((org) => org.orgId === activeOrgId)) {
            activeOrgId = null;
          }

          const welcomeTargetOrgId = activeOrgId ?? orgs[0]?.orgId ?? null;
          if (welcomePending && welcomeTargetOrgId) {
            await maybeEnqueueWelcomeMail(runtime, actor, welcomeTargetOrgId, null, context.acceptLanguage);
          }

          return {
            userId: context.user.userId,
            email: context.user.email,
            displayName: context.user.name,
            orgs: orgs.map((org) => ({ ...org, externallySynced: linkedOrgIds.has(org.orgId) })),
            activeOrgId,
          };
        }),
      ),
      // The multi-client home screen (issue #318): each org's figures are read in that org's own context.
      clients: os.me.clients.handler(({ context, signal }) =>
        guard(async () => {
          const release = clientScreens.tryAcquire(context.user.userId);
          if (!release) throw new DomainError('OVERLOADED', 503, 'Danh sách khách hàng đang được tải, hãy thử lại sau giây lát', { retryAfterSeconds: 2 });
          try {
            return await clientOverviews(runtime, actorOf(context.user), signal ? { signal } : {});
          } finally {
            release();
          }
        }),
      ),
    },
    today: {
      list: os.today.list.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.today', {}, { actor, orgId }))),
      contactAttention: os.today.contactAttention.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.signals.contact_attention', {}, { actor, orgId }))),
      // What each AI coworker prepared over the last day: counts of the member's readable activity rows (#3256), no model.
      sinceYesterday: os.today.sinceYesterday.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.since_yesterday', {}, { actor, orgId }))),
      // Vy's brief (#2383): written from the member's own list only (the same query, in their context), so it can say
      // nothing they could not see. No model, or the per-member AI rate limit: the plain template. The month's AI budget
      // spent: no brief, and Home shows the list alone. Nothing is stored.
      mail: {
        get: os.today.mail.get.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.today_mail.get', {}, { actor, orgId }))),
        set: os.today.mail.set.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.today_mail.set', input, { actor, orgId }))),
      },
      brief: os.today.brief.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const { items } = await runtime.query<TodayList>('kernel.today', {}, { actor, orgId });
          return briefAnswer(items, input.language, vietnamToday(), socialWriter?.brief, () => briefs.take(orgId, actor.userId));
        }),
      ),
      // "Tuần này" (#3257): the figures of the last 7 days from the lines' reads in the member's own context, then Vy's sentences over them (numbers checked) or the template. Nothing is stored.
      weekly: os.today.weekly.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const figures = await runtime.query<WeeklyFigures>(TODAY_WEEKLY_READ, {}, { actor, orgId });
          return weeklyAnswer(figures, input.language, socialWriter?.weekly, () => weeklies.take(orgId, actor.userId));
        }),
      ),
    },
    overview: {
      homeLayout: {
        get: os.overview.homeLayout.get.handler(({ context }) =>
          inOrg(context, (orgId, actor) => runtime.query('kernel.member.home_layout.get', {}, { actor, orgId })),
        ),
        save: os.overview.homeLayout.save.handler(({ context, input }) =>
          inOrg(context, (orgId, actor) => runtime.execute('kernel.member.home_layout.save', input, { actor, orgId })),
        ),
      },
    },
    org: {
      create: os.org.create.handler(({ context, input }) =>
        guard(async () => {
          const actor = actorOf(context.user);
          const created = await createOrg(runtime, actor, input.name, input.idempotencyKey, input.kind);
          await maybeEnqueueWelcomeMail(runtime, actor, created.orgId, input.kind ?? null, context.acceptLanguage);
          return created;
        }),
      ),
      get: os.org.get.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.org.get', {}, { actor, orgId }))),
      apps: os.org.apps.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.org.apps', {}, { actor, orgId }))),
      setApp: os.org.setApp.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.org.set_app', input, { actor, orgId }))),
      // The org's overview (#1249): the figures the multi-client home screen reads for each org, for this one.
      overview: os.org.overview.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.org.overview', {}, { actor, orgId }))),
      setTaxCode: os.org.setTaxCode.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.org.set_tax_code', input, { actor, orgId })),
      ),
      setVatFilingPeriod: os.org.setVatFilingPeriod.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.org.set_vat_filing_period', input, { actor, orgId })),
      ),
      setApprovalPreset: os.org.setApprovalPreset.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.org.set_approval_preset', input, { actor, orgId })),
      ),
      renameSlug: os.org.renameSlug.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.org.rename_slug', input, { actor, orgId })),
      ),
      setAddress: os.org.setAddress.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.org.set_address', input, { actor, orgId })),
      ),
      setContactEmail: os.org.setContactEmail.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.org.set_contact_email', input, { actor, orgId })),
      ),
      proposalPolicy: os.org.proposalPolicy.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.proposal_policy.get', {}, { actor, orgId }))),
      setProposalPolicy: os.org.setProposalPolicy.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.proposal_policy.save', input, { actor, orgId })),
      ),
      taxProfile: os.org.taxProfile.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.tax_profile.get', {}, { actor, orgId }))),
      setTaxProfile: os.org.setTaxProfile.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const result = await runtime.execute<TaxProfile & { since: string | null }>('kernel.tax_profile.save', input, { actor, orgId });
          monthEndReportCache.invalidate(orgId);
          return result;
        }),
      ),
      // The VAT return's done mark goes through finance when it is on (#1400): finance.vat.return_mark records the
      // return as filed, with Ludy's own figures, and writes the same done mark in the same transaction, so the next
      // period's [22] has a [43] to start from.
      markTaxObligation: os.org.markTaxObligation.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const { done, ...mark } = input;
          if (finance && mark.obligation === 'vat_return' && /^\d{4}-(\d{2}|Q\d)$/.test(mark.period)) {
            // Each legal entity files its own return (#1280 part 2b): the entity named, else the one resolved for the
            // caller, as on the VAT screen.
            await runtime.execute(
              'finance.vat.return_mark',
              { period: mark.period, done, ...(mark.legalEntityId !== undefined ? { legalEntityId: mark.legalEntityId } : {}) },
              { actor, orgId },
            );
            monthEndReportCache.invalidate(orgId, undefined, mark.legalEntityId);
            return { ...mark, done };
          }
          await runtime.execute(done ? 'kernel.tax_obligation.done' : 'kernel.tax_obligation.undo', mark, { actor, orgId });
          monthEndReportCache.invalidate(orgId, undefined, mark.legalEntityId);
          return { ...mark, done };
        }),
      ),
      audit: os.org.audit.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.audit.list', input, { actor, orgId }))),
      auditCommands: os.org.auditCommands.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.audit.commands', {}, { actor, orgId }))),
      auditExport: os.org.auditExport.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.audit.export', input, { actor, orgId }))),
      // A command, not a query: every search leaves an audit row (#1678).
      personalData: os.org.personalData.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.personal_data.find', input, { actor, orgId }))),
      personalDataErase: os.org.personalDataErase.handler(({ context, input }) => keyed(context, 'kernel.personal_data.erase', input)),
      personalDataNotify: os.org.personalDataNotify.handler(({ context, input }) => keyed(context, 'kernel.personal_data.notify', input)),
      // No idempotency key: the answer carries the invite token, which must never be stored with a key. The mail
      // goes out after the command has committed (invite-mail.ts says why), unless the org stopped mail to the
      // address (#538); its outcome is recorded on the invite's mail_message row and never changes the answer, which
      // stays the same whether or not the email has an account.
      invite: os.org.invite.handler(({ context, input }) =>
        guard(async () => {
          const org = await resolveMembership(runtime, context.user, context.orgSlug);
          const actor = actorOf(context.user);
          const created = await runtime.execute<CreatedInvite>('kernel.member.invite.create', input, { actor, orgId: org.orgId });
          // The invite's mail row, as the command wrote it: no row, or a read that fails, sends nothing, since an
          // address the org stopped must never get mail; the inviter still has the link.
          const mail = await runtime
            .query<DirectMail | null>('kernel.mail.direct.get', { source: 'kernel.member.invite.create', sourceId: created.inviteId }, { actor, orgId: org.orgId })
            .catch((error: unknown) => {
              console.error(`[mail] invite mail not sent, its record was not read: ${error instanceof Error ? error.name : 'unknown error'}`);
              return null;
            });
          if (mail?.status === 'sending') {
            let delivery: Delivery | 'error' = 'off';
            let sent: DeliveryResult | undefined;
            let inviteTemplate: { locale: EmailTemplateLocale; subject: string; preheader: string; blocks: EmailBlock[] } | undefined;
            if (runtime.installed('email')) {
              type ResolvedInvite = { source: 'override' | 'builtin'; locale: EmailTemplateLocale; subject: string; preheader: string; blocks: EmailBlock[] };
              let moduleOff = false;
              const resolveFor = (locale: EmailTemplateLocale) =>
                runtime
                  .query<ResolvedInvite>('email.template.resolve', { slot: 'kernel.member.invite', locale }, { actor, orgId: org.orgId })
                  .catch((error: unknown) => {
                    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
                      moduleOff = true;
                    } else {
                      console.error(`[mail] invite template resolution fell back to default: ${error instanceof Error ? error.name : 'unknown error'}`);
                    }
                    return null;
                  });
              let resolved = await resolveFor('vi');
              if (!moduleOff && resolved?.source !== 'override') {
                const resolvedEn = await resolveFor('en');
                if (resolvedEn?.source === 'override') resolved = resolvedEn;
              }
              if (resolved?.source === 'override') {
                inviteTemplate = {
                  locale: resolved.locale,
                  subject: resolved.subject,
                  preheader: resolved.preheader,
                  blocks: resolved.blocks,
                };
              }
            }
            try {
              sent = await sendInviteMail?.({
                  to: created.email,
                  orgName: org.name,
                  inviterName: context.user.name,
                  inviterEmail: context.user.email,
                  role: created.role,
                  expiresAt: created.expiresAt,
                  acceptPath: created.acceptPath,
                  messageId: mail.messageIdHeader,
                  bounceToken: mail.bounceToken,
                  ...(inviteTemplate ? { template: inviteTemplate } : {}),
                });
              delivery = sent?.status ?? 'off';
            } catch (error) {
              delivery = 'error';
              console.error(`[mail] invite mail not sent: ${error instanceof Error ? error.name : 'unknown error'}`);
            }
            const outcome = delivery === 'sent' ? { outcome: 'sent' as const } : { outcome: 'failed' as const, errorCode: DELIVERY_ERROR[delivery] };
            const provider = sent && delivery !== 'off' ? { provider: sent.provider, ...(sent.providerMessageId ? { providerMessageId: sent.providerMessageId } : {}) } : {};
            await runtime.execute('kernel.mail.record_direct', { messageId: mail.messageId, ...outcome, ...provider }, { actor, orgId: org.orgId }).catch((error: unknown) => {
              console.error(`[mail] invite mail outcome not recorded: ${error instanceof Error ? error.name : 'unknown error'}`);
            });
          }
          return created;
        }),
      ),
      listInvites: os.org.listInvites.handler(({ context }) =>
        inOrg(context, (orgId, actor) => runtime.query('kernel.member.invites.list', {}, { actor, orgId })),
      ),
      revokeInvite: os.org.revokeInvite.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.member.invite.revoke', input, { actor, orgId })),
      ),
      rotateInbound: os.org.rotateInbound.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          await runtime.execute('kernel.inbound.rotate', {}, { actor, orgId, idempotencyKey: input.idempotencyKey });
          // The current address, not the token stored with the idempotency key: a key replayed after a later
          // rotation must never show a retired address.
          const org = await runtime.query<{ inboundAddress: string | null }>('kernel.org.get', {}, { actor, orgId });
          return { inboundAddress: org.inboundAddress };
        }),
      ),
      issueConversationAddress: os.org.issueConversationAddress.handler(({ context }) =>
        inOrg(context, async (orgId, actor) => {
          await runtime.execute('kernel.conversation.address_issue', {}, { actor, orgId });
          const org = await runtime.query<{ conversationAddress: string | null }>('kernel.org.get', {}, { actor, orgId });
          return { conversationAddress: org.conversationAddress ?? null };
        }),
      ),
      rotateConversationAddress: os.org.rotateConversationAddress.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          await runtime.execute('kernel.conversation.address_rotate', {}, { actor, orgId, idempotencyKey: input.idempotencyKey });
          // The current address, not a stored result: a key replayed after a later rotation must never show a retired address.
          const org = await runtime.query<{ conversationAddress: string | null }>('kernel.org.get', {}, { actor, orgId });
          return { conversationAddress: org.conversationAddress ?? null };
        }),
      ),
      changeMemberRole: os.org.changeMemberRole.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.member.change_role', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      removeMember: os.org.removeMember.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.member.remove', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      memberRoles: os.org.memberRoles.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.member.roles.list', {}, { actor, orgId }))),
      assignRole: os.org.assignRole.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.member.role.assign', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      revokeRole: os.org.revokeRole.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.member.role.revoke', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      offboard: os.org.offboard.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.org.offboard', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      export: os.org.export.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.org.export.get', {}, { actor, orgId }))),
      hrMinutesAttach: {
        get: os.org.hrMinutesAttach.get.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.org.hr_minutes_attach.get', {}, { actor, orgId }))),
        set: os.org.hrMinutesAttach.set.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.org.set_hr_minutes_attach', input, { actor, orgId }))),
      },
      apiKeys: {
        list: os.org.apiKeys.list.handler(({ context }) =>
          inOrg(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Only workspace owners and admins can view API keys');
            return runtime.query<OrgApiKeyListResult>('kernel.api_key.list', {}, { actor, orgId });
          }),
        ),
        create: os.org.apiKeys.create.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Only workspace owners and admins can create API keys');
            const secret = `ludy_ak_${randomBytes(32).toString('base64url')}`;
            const keyPrefix = secret.slice(0, 16);
            const keySha256 = sha256Hex(secret);
            const apiKey = await runtime.execute<OrgApiKeyRecord>(
              'kernel.api_key.create',
              {
                name: input.name,
                keyPrefix,
                keySha256,
                scopes: input.scopes,
                expiresAt: input.expiresAt ?? null,
              },
              { actor, orgId },
            );
            return { apiKey, secret };
          }),
        ),
        rotate: os.org.apiKeys.rotate.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Only workspace owners and admins can rotate API keys');
            const secret = `ludy_ak_${randomBytes(32).toString('base64url')}`;
            const keyPrefix = secret.slice(0, 16);
            const keySha256 = sha256Hex(secret);
            const rotated = await runtime.execute<{ apiKey: OrgApiKeyRecord; previousKey: OrgApiKeyRecord }>(
              'kernel.api_key.rotate',
              {
                apiKeyId: input.apiKeyId,
                keyPrefix,
                keySha256,
                graceWindow: input.graceWindow,
                expiresAt: input.expiresAt ?? null,
              },
              { actor, orgId },
            );
            return { apiKey: rotated.apiKey, previousKey: rotated.previousKey, secret };
          }),
        ),
        revoke: os.org.apiKeys.revoke.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Only workspace owners and admins can revoke API keys');
            return runtime.execute<OrgApiKeyRecord>('kernel.api_key.revoke', input, {
              actor,
              orgId,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            });
          }),
        ),
      },
    },
    hr: {
      departments: {
        list: os.hr.departments.list.handler(hrQuery('hr.department.list')),
        add: os.hr.departments.add.handler(hrCommand('hr.department.add')),
        edit: os.hr.departments.edit.handler(hrCommand('hr.department.edit')),
        setManager: os.hr.departments.setManager.handler(hrCommand('hr.department.set_manager')),
        archive: os.hr.departments.archive.handler(hrCommand('hr.department.archive')),
      },
      workLocations: {
        list: os.hr.workLocations.list.handler(hrQuery('hr.workLocation.list')),
        create: os.hr.workLocations.create.handler(hrCommand('hr.workLocation.create')),
        update: os.hr.workLocations.update.handler(hrCommand('hr.workLocation.update')),
        archive: os.hr.workLocations.archive.handler(hrCommand('hr.workLocation.archive')),
        setManager: os.hr.workLocations.setManager.handler(hrCommand('hr.workLocation.setManager')),
        summary: os.hr.workLocations.summary.handler(hrQuery('hr.branch.summary.get')),
      },
      employee: {
        contractPdf: os.hr.employee.contractPdf.handler(hrQuery('hr.employee.contract_pdf')),
      },
      contract: {
        renewalPreview: os.hr.contract.renewalPreview.handler(hrQuery('hr.contract.renewal_preview')),
        renewalCheck: os.hr.contract.renewalCheck.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            checkContractRenewalDraft(
              addendumAi,
              hrContractRenewalPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
            ),
          ),
        ),
        renew: os.hr.contract.renew.handler(hrCommand('hr.contract.renew')),
        addendumTemplates: os.hr.contract.addendumTemplates.handler(hrQuery('hr.contract.addendum_templates')),
        lifecycleQueue: os.hr.contract.lifecycleQueue.handler(hrQuery('hr.contract.lifecycle_queue')),
        sendLifecycleReminders: os.hr.contract.sendLifecycleReminders.handler(hrCommand('hr.contract.reminders.send')),
        conversionHub: os.hr.contract.conversionHub.handler(hrQuery('hr.contract.conversion_hub')),
        conversionAiStatus: os.hr.contract.conversionAiStatus.handler(hrQuery('hr.contract.conversion_ai_status')),
        conversionAiAudit: os.hr.contract.conversionAiAudit.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            runHrContractConversionAuditWithLy(
              contractConversionAi,
              hrContractConversionAiPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
        oneClickConvert: os.hr.contract.oneClickConvert.handler(hrCommand('hr.contract.one_click_convert')),
      },
      executive: {
        dashboard: os.hr.executive.dashboard.handler(hrQuery('hr.executive.dashboard')),
        exportFile: os.hr.executive.exportFile.handler(hrQuery('hr.executive.export')),
        digest: os.hr.executive.digest.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            generateHrExecutiveDigest(hrExecutiveAi, hrExecutivePorts(orgId, actor), orgId, actor.userId, input),
          ),
        ),
      },
      self: {
        profile: { get: os.hr.self.profile.get.handler(hrQuery('hr.self.profile.get')) },
        leave: {
          balance: os.hr.self.leave.balance.handler(hrQuery('hr.self.leave.balance')),
          requests: os.hr.self.leave.requests.handler(hrQuery('hr.self.leave.requests')),
          submit: os.hr.self.leave.submit.handler(hrCommand('hr.self.leave.request_submit')),
          cancel: os.hr.self.leave.cancel.handler(hrCommand('hr.self.leave.request_cancel')),
        },
        payslips: {
          list: os.hr.self.payslips.list.handler(hrQuery('hr.self.payslips.list')),
          get: os.hr.self.payslips.get.handler(hrQuery('hr.self.payslip.get')),
          receipts: os.hr.self.payslips.receipts.handler(hrQuery('hr.self.payslip_receipt.list')),
          markViewed: os.hr.self.payslips.markViewed.handler(hrCommand('hr.self.payslip.view')),
          confirm: os.hr.self.payslips.confirm.handler(hrCommand('hr.self.payslip.confirm')),
          dispute: os.hr.self.payslips.dispute.handler(hrCommand('hr.self.payslip.dispute')),
          explain: os.hr.self.payslips.explain.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              explainSelfPayslip(selfPayrollExplainAi, selfPayrollExplainReads(orgId, actor), orgId, actor.userId, input.lineId, input.lang ?? 'vi'),
            ),
          ),
        },
        policies: {
          list: os.hr.self.policies.list.handler(hrQuery('hr.self.policy.acknowledgement.list')),
          acknowledge: os.hr.self.policies.acknowledge.handler(hrCommand('hr.self.policy.acknowledge')),
        },
        attendance: {
          checkIn: os.hr.self.attendance.checkIn.handler(hrCommand('hr.self.attendance.check_in')),
          checkOut: os.hr.self.attendance.checkOut.handler(hrCommand('hr.self.attendance.check_out')),
          list: os.hr.self.attendance.list.handler(hrQuery('hr.self.attendance.list')),
          corrections: {
            list: os.hr.self.attendance.corrections.list.handler(hrQuery('hr.self.attendance.corrections.list')),
            submit: os.hr.self.attendance.corrections.submit.handler(hrCommand('hr.self.attendance.corrections.submit')),
            cancel: os.hr.self.attendance.corrections.cancel.handler(hrCommand('hr.self.attendance.corrections.cancel')),
          },
        },
        kiosk: {
          pin: {
            status: os.hr.self.kiosk.pin.status.handler(hrQuery('hr.self.kiosk.pin.status')),
            set: os.hr.self.kiosk.pin.set.handler(hrCommand('hr.self.kiosk.pin.set')),
          },
        },
        compOff: {
          balance: os.hr.self.compOff.balance.handler(hrQuery('hr.self.comp_off.balance')),
        },
        onboarding: {
          get: os.hr.self.onboarding.get.handler(hrQuery('hr.self.onboarding.get')),
          submit: os.hr.self.onboarding.submit.handler(hrCommand('hr.self.onboarding.submit')),
          cancel: os.hr.self.onboarding.cancel.handler(hrCommand('hr.self.onboarding.cancel')),
          ocrAutofill: os.hr.self.onboarding.ocrAutofill.handler(({ context, input }) => {
            if (context.user.extension) throw new DomainError('FORBIDDEN', 403, 'Extension không có quyền sử dụng OCR hồ sơ');
            return inHr(context, (orgId, actor) =>
              runHrIdOcrAutofill({
                runtime,
                orgId,
                actor,
                mode: 'self',
                input,
                ...(extract !== undefined ? { extract } : {}),
              }),
            );
          }),
        },
        dependents: {
          get: os.hr.self.dependents.get.handler(hrQuery('hr.self.dependents.get')),
          submit: os.hr.self.dependents.submit.handler(hrCommand('hr.self.dependents.submit')),
          cancel: os.hr.self.dependents.cancel.handler(hrCommand('hr.self.dependents.cancel')),
        },
        overtime: {
          list: os.hr.self.overtime.list.handler(hrQuery('hr.self.overtime.list')),
          preview: os.hr.self.overtime.preview.handler(hrQuery('hr.self.overtime.preview')),
          submit: os.hr.self.overtime.submit.handler(hrCommand('hr.self.overtime.submit')),
          cancel: os.hr.self.overtime.cancel.handler(hrCommand('hr.self.overtime.cancel')),
        },
        holidays: {
          list: os.hr.self.holidays.list.handler(hrQuery('hr.self.holidays.list')),
        },
        salaryAdvance: {
          list: os.hr.self.salaryAdvance.list.handler(hrQuery('hr.self.salary_advance.list')),
          preview: os.hr.self.salaryAdvance.preview.handler(hrQuery('hr.self.salary_advance.preview')),
          summary: os.hr.self.salaryAdvance.summary.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              summarizeSelfSalaryAdvance(
                salaryAdvanceAi,
                hrSalaryAdvancePorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
          submit: os.hr.self.salaryAdvance.submit.handler(hrCommand('hr.self.salary_advance.submit')),
          cancel: os.hr.self.salaryAdvance.cancel.handler(hrCommand('hr.self.salary_advance.cancel')),
        },
        businessTrips: {
          list: os.hr.self.businessTrips.list.handler(hrQuery('hr.self.business_trip.list')),
          submit: os.hr.self.businessTrips.submit.handler(hrCommand('hr.self.business_trip.submit')),
          cancel: os.hr.self.businessTrips.cancel.handler(hrCommand('hr.self.business_trip.cancel')),
        },
        businessTripExpenses: {
          list: os.hr.self.businessTripExpenses.list.handler(hrQuery('hr.self.business_trip_expense.list')),
          checkDuplicate: os.hr.self.businessTripExpenses.checkDuplicate.handler(
            hrQuery('hr.self.business_trip_expense.check_duplicate'),
          ),
          submit: os.hr.self.businessTripExpenses.submit.handler(hrCommand('hr.self.business_trip_expense.submit')),
          submitDraft: os.hr.self.businessTripExpenses.submitDraft.handler(hrCommand('hr.self.business_trip_expense.submit_draft')),
          cancel: os.hr.self.businessTripExpenses.cancel.handler(hrCommand('hr.self.business_trip_expense.cancel')),
          ocrAutofill: os.hr.self.businessTripExpenses.ocrAutofill.handler(({ context, input }) => {
            if (context.user.extension) throw new DomainError('FORBIDDEN', 403, 'Extension không có quyền sử dụng OCR chứng từ công tác');
            return inHr(context, (orgId, actor) =>
              runHrReceiptOcrAutofill({
                runtime,
                orgId,
                actor,
                mode: 'self',
                input,
                ai: receiptOcrCoworker,
                meter: aiMeter ? aiMeter(actor) : 'runtime',
                ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
                ...(extract !== undefined ? { extract } : {}),
              }),
            );
          }),
        },
        staffExpense: {
          list: os.hr.self.staffExpense.list.handler(hrQuery('hr.self.staff_expense.list')),
          checkDuplicate: os.hr.self.staffExpense.checkDuplicate.handler(
            hrQuery('hr.self.staff_expense.check_duplicate'),
          ),
          submit: os.hr.self.staffExpense.submit.handler(hrCommand('hr.self.staff_expense.submit')),
          updateDraft: os.hr.self.staffExpense.updateDraft.handler(
            hrCommand('hr.self.staff_expense.update_draft'),
          ),
          submitDraft: os.hr.self.staffExpense.submitDraft.handler(
            hrCommand('hr.self.staff_expense.submit_draft'),
          ),
          cancel: os.hr.self.staffExpense.cancel.handler(hrCommand('hr.self.staff_expense.cancel')),
          ocrAutofill: os.hr.self.staffExpense.ocrAutofill.handler(({ context, input }) => {
            if (context.user.extension) {
              throw new DomainError(
                'FORBIDDEN',
                403,
                'Extension không có quyền sử dụng OCR chứng từ hoàn ứng',
              );
            }
            return inHr(context, (orgId, actor) =>
              runHrStaffExpenseOcrAutofill({
                runtime,
                orgId,
                actor,
                input,
                ai: receiptOcrCoworker,
                meter: aiMeter ? aiMeter(actor) : 'runtime',
                ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
                ...(extract !== undefined ? { extract } : {}),
              }),
            );
          }),
        },
        requestDraft: os.hr.self.requestDraft.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            draftSelfHrRequest(
              selfHrAi,
              hrSelfAiPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
        policyQa: os.hr.self.policyQa.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            askSelfHrPolicy(
              selfHrAi,
              hrSelfAiPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
        assets: {
          list: os.hr.self.assets.list.handler(hrQuery('hr.self.assets.list')),
          acknowledge: os.hr.self.assets.acknowledge.handler(hrCommand('hr.self.assets.acknowledge')),
        },
        certificates: {
          list: os.hr.self.certificates.list.handler(hrQuery('hr.self.certificates.list')),
        },
        employeeDocuments: {
          list: os.hr.self.employeeDocuments.list.handler(hrQuery('hr.self.employee_document.list')),
          submit: os.hr.self.employeeDocuments.submit.handler(hrCommand('hr.self.employee_document.submit')),
        },
        recognitionDiscipline: {
          list: os.hr.self.recognitionDiscipline.list.handler(hrQuery('hr.self.recognition_discipline.list')),
          submitKudos: os.hr.self.recognitionDiscipline.submitKudos.handler(hrCommand('hr.self.kudos.submit')),
        },
        shifts: {
          list: os.hr.self.shifts.list.handler(hrQuery('hr.self.shifts.list')),
          swapSubmit: os.hr.self.shifts.swapSubmit.handler(hrCommand('hr.self.shift_swap.submit')),
          swapCancel: os.hr.self.shifts.swapCancel.handler(hrCommand('hr.self.shift_swap.cancel')),
          openSlots: {
            list: os.hr.self.shifts.openSlots.list.handler(hrQuery('hr.self.shift.open_slot.list')),
          },
          openClaims: {
            submit: os.hr.self.shifts.openClaims.submit.handler(hrCommand('hr.self.shift.open_claim.submit')),
            cancel: os.hr.self.shifts.openClaims.cancel.handler(hrCommand('hr.self.shift.open_claim.cancel')),
          },
        },
        compensation: {
          list: os.hr.self.compensation.list.handler(hrQuery('hr.self.compensation.list')),
        },
        pulse: {
          list: os.hr.self.pulse.list.handler(hrQuery('hr.self.pulse.list')),
          submit: os.hr.self.pulse.submit.handler(hrCommand('hr.self.pulse.submit')),
          results: os.hr.self.pulse.results.handler(hrQuery('hr.pulse.survey.results')),
        },
        profileChanges: {
          get: os.hr.self.profileChanges.get.handler(hrQuery('hr.self.profile_changes.get')),
          submit: os.hr.self.profileChanges.submit.handler(hrCommand('hr.self.profile_change.submit')),
          cancel: os.hr.self.profileChanges.cancel.handler(hrCommand('hr.self.profile_change.cancel')),
        },
        letters: {
          list: os.hr.self.letters.list.handler(hrQuery('hr.self.employment_letter.list')),
          submit: os.hr.self.letters.submit.handler(hrCommand('hr.self.employment_letter.submit')),
          cancel: os.hr.self.letters.cancel.handler(hrCommand('hr.self.employment_letter.cancel')),
          pdf: os.hr.self.letters.pdf.handler(hrQuery('hr.employment_letter.pdf')),
        },
        pitAuthorization: {
          get: os.hr.self.pitAuthorization.get.handler(hrQuery('hr.self.pit_authorization.get')),
          submit: os.hr.self.pitAuthorization.submit.handler(hrCommand('hr.self.pit_authorization.submit')),
          pdf: os.hr.self.pitAuthorization.pdf.handler(hrQuery('hr.declarations.pit_authorization.pdf')),
        },
        chatLink: {
          get: os.hr.self.chatLink.get.handler(hrQuery('hr.self.chat_link.get')),
          save: os.hr.self.chatLink.save.handler(hrCommand('hr.self.chat_link.save')),
          revoke: os.hr.self.chatLink.revoke.handler(hrCommand('hr.self.chat_link.revoke')),
        },
        timesheet: {
          list: os.hr.self.timesheet.list.handler(hrQuery('hr.self.timesheet.list')),
          get: os.hr.self.timesheet.get.handler(hrQuery('hr.self.timesheet.get')),
          confirm: os.hr.self.timesheet.confirm.handler(hrCommand('hr.self.timesheet.confirm')),
          dispute: os.hr.self.timesheet.dispute.handler(hrCommand('hr.self.timesheet.dispute')),
        },
        attendancePay: {
          get: os.hr.self.attendancePay.get.handler(hrQuery('hr.self.attendance_pay.get')),
        },
        hub: {
          read: os.hr.self.hub.read.handler(hrQuery('hr.self.hub.read')),
          aiStatus: os.hr.self.hub.aiStatus.handler(hrQuery('hr.self.hub.ai_status')),
          explainVariance: os.hr.self.hub.explainVariance.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              runHrSelfPayslipVarianceExplainWithLy(
                selfHubAi,
                hrSelfHubAiPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
        },
      },
      timesheetPeriod: {
        get: os.hr.timesheetPeriod.get.handler(hrQuery('hr.timesheet_period.get')),
        publish: os.hr.timesheetPeriod.publish.handler(hrCommand('hr.timesheet_period.publish')),
        lock: os.hr.timesheetPeriod.lock.handler(hrCommand('hr.timesheet_period.lock')),
        reopen: os.hr.timesheetPeriod.reopen.handler(hrCommand('hr.timesheet_period.reopen')),
        resolveDispute: os.hr.timesheetPeriod.resolveDispute.handler(hrCommand('hr.timesheet_confirmation.resolve_dispute')),
        aiFreezeCheck: os.hr.timesheetPeriod.aiFreezeCheck.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            checkHrTimesheetFreezeWithLy(
              timesheetFreezeAi,
              hrTimesheetFreezeAiPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
            ),
          ),
        ),
      },
      shifts: {
        templates: {
          list: os.hr.shifts.templates.list.handler(hrQuery('hr.shift.template.list')),
          create: os.hr.shifts.templates.create.handler(hrCommand('hr.shift.template.create')),
          update: os.hr.shifts.templates.update.handler(hrCommand('hr.shift.template.update')),
          archive: os.hr.shifts.templates.archive.handler(hrCommand('hr.shift.template.archive')),
          seedDefaults: os.hr.shifts.templates.seedDefaults.handler(hrCommand('hr.shift.template.seed_defaults')),
        },
        roster: {
          get: os.hr.shifts.roster.get.handler(hrQuery('hr.shift.roster.get')),
          copyWeek: os.hr.shifts.roster.copyWeek.handler(hrCommand('hr.shift.roster.copy_week')),
          publish: os.hr.shifts.roster.publish.handler(hrCommand('hr.shift.roster.publish')),
        },
        assignments: {
          upsert: os.hr.shifts.assignments.upsert.handler(hrCommand('hr.shift.assignment.upsert')),
          delete: os.hr.shifts.assignments.delete.handler(hrCommand('hr.shift.assignment.delete')),
        },
        swaps: {
          list: os.hr.shifts.swaps.list.handler(hrQuery('hr.shift_swap.list')),
          approve: os.hr.shifts.swaps.approve.handler(hrCommand('hr.shift_swap.approve')),
          reject: os.hr.shifts.swaps.reject.handler(hrCommand('hr.shift_swap.reject')),
        },
        coverage: {
          suggest: os.hr.shifts.coverage.suggest.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              generateShiftCoverageBrief(shiftCoverageAi, shiftCoveragePorts(orgId, actor), orgId, actor.userId, input),
            ),
          ),
          branchGaps: os.hr.shifts.coverage.branchGaps.handler(hrQuery('hr.shift.coverage.branchGaps')),
        },
        openSlots: {
          list: os.hr.shifts.openSlots.list.handler(hrQuery('hr.shift.open_slot.list')),
          create: os.hr.shifts.openSlots.create.handler(hrCommand('hr.shift.open_slot.create')),
          close: os.hr.shifts.openSlots.close.handler(hrCommand('hr.shift.open_slot.close')),
        },
        openClaims: {
          list: os.hr.shifts.openClaims.list.handler(hrQuery('hr.shift.open_claim.list')),
          approve: os.hr.shifts.openClaims.approve.handler(hrCommand('hr.shift.open_claim.approve')),
          reject: os.hr.shifts.openClaims.reject.handler(hrCommand('hr.shift.open_claim.reject')),
        },
        staffingTargets: {
          list: os.hr.shifts.staffingTargets.list.handler(hrQuery('hr.shift.staffingTarget.list')),
          upsert: os.hr.shifts.staffingTargets.upsert.handler(hrCommand('hr.shift.staffingTarget.upsert')),
          archive: os.hr.shifts.staffingTargets.archive.handler(hrCommand('hr.shift.staffingTarget.archive')),
        },
        aiScheduleCheck: os.hr.shifts.aiScheduleCheck.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            checkHrShiftScheduleWithLy(
              shiftScheduleAi,
              hrShiftScheduleAiPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
            ),
          ),
        ),
      },
      team: {
        directory: os.hr.team.directory.handler(hrQuery('hr.team.directory')),
        orgChart: os.hr.team.orgChart.handler(hrQuery('hr.team.org_chart')),
        absences: os.hr.team.absences.handler(hrQuery('hr.team.absences')),
        celebrations: os.hr.team.celebrations.handler(hrQuery('hr.team.celebrations')),
        absenceCoverage: os.hr.team.absenceCoverage.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            generateAbsenceCoverageBrief(absenceCoverageAi, absenceCoveragePorts(orgId, actor), orgId, actor.userId, input),
          ),
        ),
        managerConsole: {
          read: os.hr.team.managerConsole.read.handler(hrQuery('hr.team.manager_console.read')),
          aiStatus: os.hr.team.managerConsole.aiStatus.handler(
            hrQuery('hr.team.manager_console.ai_status'),
          ),
          adviseCoverage: os.hr.team.managerConsole.adviseCoverage.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              runHrTeamManagerCoverageAdviseWithLy(
                teamManagerConsoleAi,
                hrTeamManagerConsoleAiPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
        },
      },
      attendance: {
        list: os.hr.attendance.list.handler(hrQuery('hr.attendance.list')),
        adjust: os.hr.attendance.adjust.handler(hrCommand('hr.attendance.adjust')),
        decideException: os.hr.attendance.decideException.handler(hrCommand('hr.attendance.exception.decide')),
        corrections: {
          list: os.hr.attendance.corrections.list.handler(hrQuery('hr.attendance.corrections.list')),
          approveL1: os.hr.attendance.corrections.approveL1.handler(hrCommand('hr.attendance.corrections.approve_l1')),
          approveFinal: os.hr.attendance.corrections.approveFinal.handler(hrCommand('hr.attendance.corrections.approve_final')),
          reject: os.hr.attendance.corrections.reject.handler(hrCommand('hr.attendance.corrections.reject')),
        },
        compOff: {
          list: os.hr.attendance.compOff.list.handler(hrQuery('hr.comp_off.list')),
          adjust: os.hr.attendance.compOff.adjust.handler(hrCommand('hr.comp_off.adjust')),
        },
        qr: {
          rotate: os.hr.attendance.qr.rotate.handler(hrCommand('hr.attendance.qr.rotate')),
          rotating: {
            get: os.hr.attendance.qr.rotating.get.handler(hrCommand('hr.attendance.qr.rotating.get')),
            rotate: os.hr.attendance.qr.rotating.rotate.handler(hrCommand('hr.attendance.qr.rotating.rotate')),
          },
        },
        geofence: {
          list: os.hr.attendance.geofence.list.handler(hrQuery('hr.attendance.geofence.list')),
          create: os.hr.attendance.geofence.create.handler(hrCommand('hr.attendance.geofence.create')),
          update: os.hr.attendance.geofence.update.handler(hrCommand('hr.attendance.geofence.update')),
          toggle: os.hr.attendance.geofence.toggle.handler(hrCommand('hr.attendance.geofence.toggle')),
        },
        anomaliesBrief: os.hr.attendance.anomaliesBrief.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            generateAttendanceAnomaliesBrief(attendanceAnomaliesAi, attendanceAnomaliesPorts(orgId, actor), orgId, actor.userId, input),
          ),
        ),
        rollupToPayroll: os.hr.attendance.rollupToPayroll.handler(hrCommand('hr.attendance.rollup_to_payroll')),
        holidays: {
          list: os.hr.attendance.holidays.list.handler(hrQuery('hr.attendance.holidays.list')),
          upsert: os.hr.attendance.holidays.upsert.handler(hrCommand('hr.attendance.holidays.upsert')),
          delete: os.hr.attendance.holidays.delete.handler(hrCommand('hr.attendance.holidays.delete')),
        },
        import: {
          preview: os.hr.attendance.import.preview.handler(hrQuery('hr.attendance.import.preview')),
          commit: os.hr.attendance.import.commit.handler(hrCommand('hr.attendance.import.commit')),
          batches: os.hr.attendance.import.batches.handler(hrQuery('hr.attendance.import.batches')),
          anomaliesBrief: os.hr.attendance.import.anomaliesBrief.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              generateAttendanceImportAnomaliesBrief(
                attendanceAnomaliesAi,
                async () => {
                  await runtime.query(
                    'hr.attendance.import.batches',
                    { ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}), limit: 1 },
                    { actor, orgId },
                  );
                },
                orgId,
                actor.userId,
                input,
              ),
            ),
          ),
        },
      },
      kiosk: {
        device: {
          list: os.hr.kiosk.device.list.handler(hrQuery('hr.kiosk.device.list')),
          pair: os.hr.kiosk.device.pair.handler(hrCommand('hr.kiosk.device.pair')),
          rotateToken: os.hr.kiosk.device.rotateToken.handler(hrCommand('hr.kiosk.device.rotateToken')),
          revoke: os.hr.kiosk.device.revoke.handler(hrCommand('hr.kiosk.device.revoke')),
        },
        pin: {
          list: os.hr.kiosk.pin.list.handler(hrQuery('hr.kiosk.pin.list')),
          set: os.hr.kiosk.pin.set.handler(hrCommand('hr.kiosk.pin.set')),
          clear: os.hr.kiosk.pin.clear.handler(hrCommand('hr.kiosk.pin.clear')),
          unlock: os.hr.kiosk.pin.unlock.handler(hrCommand('hr.kiosk.pin.unlock')),
        },
        offlinePunch: {
          list: os.hr.kiosk.offlinePunch.list.handler(hrQuery('hr.kiosk.offlinePunch.list')),
          decide: os.hr.kiosk.offlinePunch.decide.handler(hrCommand('hr.kiosk.offlinePunch.decide')),
        },
      },
      onboarding: {
        list: os.hr.onboarding.list.handler(hrQuery('hr.onboarding.list')),
        approve: os.hr.onboarding.approve.handler(hrCommand('hr.onboarding.approve')),
        reject: os.hr.onboarding.reject.handler(hrCommand('hr.onboarding.reject')),
      },
      preboarding: {
        list: os.hr.preboarding.list.handler(hrQuery('hr.preboarding.invite.list')),
        create: os.hr.preboarding.create.handler(hrCommand('hr.preboarding.invite.create')),
        get: os.hr.preboarding.get.handler(hrQuery('hr.preboarding.invite.get')),
        revoke: os.hr.preboarding.revoke.handler(hrCommand('hr.preboarding.invite.revoke')),
        approve: os.hr.preboarding.approve.handler(hrCommand('hr.preboarding.invite.approve')),
        reject: os.hr.preboarding.reject.handler(hrCommand('hr.preboarding.invite.reject')),
        aiReadiness: os.hr.preboarding.aiReadiness.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            checkHrPreboardingWithLy(
              preboardingAi,
              hrPreboardingAiPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
            ),
          ),
        ),
      },
      overtimeRequests: {
        list: os.hr.overtimeRequests.list.handler(hrQuery('hr.overtime.list')),
        approveL1: os.hr.overtimeRequests.approveL1.handler(hrCommand('hr.overtime.approve_l1')),
        approveFinal: os.hr.overtimeRequests.approveFinal.handler(hrCommand('hr.overtime.approve_final')),
        reject: os.hr.overtimeRequests.reject.handler(hrCommand('hr.overtime.reject')),
        creditCompOff: os.hr.overtimeRequests.creditCompOff.handler(hrCommand('hr.overtime.credit_comp_off')),
        settings: {
          get: os.hr.overtimeRequests.settings.get.handler(hrQuery('hr.overtime.settings.get')),
          set: os.hr.overtimeRequests.settings.set.handler(hrCommand('hr.overtime.settings.set')),
        },
        ytdSummary: os.hr.overtimeRequests.ytdSummary.handler(hrQuery('hr.overtime.ytd_summary')),
      },
      salaryAdvances: {
        list: os.hr.salaryAdvances.list.handler(hrQuery('hr.salary_advance.list')),
        approveL1: os.hr.salaryAdvances.approveL1.handler(hrCommand('hr.salary_advance.approve_l1')),
        approveFinal: os.hr.salaryAdvances.approveFinal.handler(hrCommand('hr.salary_advance.approve_final')),
        reject: os.hr.salaryAdvances.reject.handler(hrCommand('hr.salary_advance.reject')),
        settings: {
          get: os.hr.salaryAdvances.settings.get.handler(hrQuery('hr.salary_advance.settings.get')),
          set: os.hr.salaryAdvances.settings.set.handler(hrCommand('hr.salary_advance.settings.set')),
        },
      },
      businessTrips: {
        list: os.hr.businessTrips.list.handler(hrQuery('hr.business_trip.list')),
        approveL1: os.hr.businessTrips.approveL1.handler(hrCommand('hr.business_trip.approve_l1')),
        approveFinal: os.hr.businessTrips.approveFinal.handler(hrCommand('hr.business_trip.approve_final')),
        reject: os.hr.businessTrips.reject.handler(hrCommand('hr.business_trip.reject')),
        expenses: {
          list: os.hr.businessTrips.expenses.list.handler(hrQuery('hr.business_trip_expense.list')),
          approve: os.hr.businessTrips.expenses.approve.handler(hrCommand('hr.business_trip_expense.approve')),
          reject: os.hr.businessTrips.expenses.reject.handler(hrCommand('hr.business_trip_expense.reject')),
          ocrAutofill: os.hr.businessTrips.expenses.ocrAutofill.handler(({ context, input }) => {
            if (context.user.extension) throw new DomainError('FORBIDDEN', 403, 'Extension không có quyền sử dụng OCR chứng từ công tác');
            return inHr(context, (orgId, actor) =>
              runHrReceiptOcrAutofill({
                runtime,
                orgId,
                actor,
                mode: 'admin',
                input,
                ai: receiptOcrCoworker,
                meter: aiMeter ? aiMeter(actor) : 'runtime',
                ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
                ...(extract !== undefined ? { extract } : {}),
              }),
            );
          }),
        },
      },
      staffExpense: {
        policy: {
          list: os.hr.staffExpense.policy.list.handler(hrQuery('hr.staff_expense.policy.list')),
          upsert: os.hr.staffExpense.policy.upsert.handler(
            hrCommand('hr.staff_expense.policy.upsert'),
          ),
          archive: os.hr.staffExpense.policy.archive.handler(
            hrCommand('hr.staff_expense.policy.archive'),
          ),
        },
        list: os.hr.staffExpense.list.handler(hrQuery('hr.staff_expense.list')),
        approve: os.hr.staffExpense.approve.handler(hrCommand('hr.staff_expense.approve')),
        reject: os.hr.staffExpense.reject.handler(hrCommand('hr.staff_expense.reject')),
        settlePayroll: os.hr.staffExpense.settlePayroll.handler(
          hrCommand('hr.staff_expense.settle_payroll'),
        ),
        settleVoucher: os.hr.staffExpense.settleVoucher.handler(
          hrCommand('hr.staff_expense.settle_voucher'),
        ),
        exportXlsx: os.hr.staffExpense.exportXlsx.handler(
          hrCommand('hr.staff_expense.export_xlsx'),
        ),
        brief: os.hr.staffExpense.brief.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            generateHrStaffExpenseBrief(
              staffExpenseAi,
              hrStaffExpensePorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
      },
      probation: {
        preview: os.hr.probation.preview.handler(hrQuery('hr.probation.preview')),
        draftSummary: os.hr.probation.draftSummary.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            draftProbationSummary(
              probationAi,
              hrProbationPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
        decide: os.hr.probation.decide.handler(hrCommand('hr.probation.decide')),
        list: os.hr.probation.list.handler(hrQuery('hr.probation.list')),
        dueQueue: os.hr.probation.dueQueue.handler(hrQuery('hr.probation.due_queue')),
        sendReminders: os.hr.probation.sendReminders.handler(hrCommand('hr.probation.reminders.send')),
      },
      addendum: {
        list: os.hr.addendum.list.handler(hrQuery('hr.addendum.list')),
        create: os.hr.addendum.create.handler(hrCommand('hr.addendum.create')),
        update: os.hr.addendum.update.handler(hrCommand('hr.addendum.update')),
        issue: os.hr.addendum.issue.handler(hrCommand('hr.addendum.issue')),
        void: os.hr.addendum.void.handler(hrCommand('hr.addendum.void')),
        pdf: os.hr.addendum.pdf.handler(hrQuery('hr.addendum.pdf')),
        check: os.hr.addendum.check.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            checkAddendumDraft(
              addendumAi,
              hrAddendumPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
        esign: {
          link: os.hr.addendum.esign.link.handler(hrCommand('hr.addendum.esign.link')),
          sync: os.hr.addendum.esign.sync.handler(hrCommand('hr.addendum.esign.sync')),
        },
      },
      timeline: {
        get: os.hr.timeline.get.handler(hrQuery('hr.timeline.get')),
      },
      assets: {
        list: os.hr.assets.list.handler(hrQuery('hr.assets.list')),
        ledger: os.hr.assets.ledger.handler(hrQuery('hr.assets.ledger')),
        assign: os.hr.assets.assign.handler(hrCommand('hr.assets.assign')),
        updateStatus: os.hr.assets.updateStatus.handler(hrCommand('hr.assets.update_status')),
        clearanceSummary: os.hr.assets.clearanceSummary.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            summarizeEmployeeAssetClearance(
              assetClearanceAi,
              hrAssetClearancePorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
      },
      certificates: {
        list: os.hr.certificates.list.handler(hrQuery('hr.certificates.list')),
        create: os.hr.certificates.create.handler(hrCommand('hr.certificates.create')),
        update: os.hr.certificates.update.handler(hrCommand('hr.certificates.update')),
        renew: os.hr.certificates.renew.handler(hrCommand('hr.certificates.renew')),
        revoke: os.hr.certificates.revoke.handler(hrCommand('hr.certificates.revoke')),
        complianceSummary: os.hr.certificates.complianceSummary.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            summarizeEmployeeCertificates(
              certificatesAi,
              hrCertificatesPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
      },
      employeeDocuments: {
        list: os.hr.employeeDocuments.list.handler(hrQuery('hr.employee_document.list')),
        upsert: os.hr.employeeDocuments.upsert.handler(hrCommand('hr.employee_document.upsert')),
        verify: os.hr.employeeDocuments.verify.handler(hrCommand('hr.employee_document.verify')),
        revoke: os.hr.employeeDocuments.revoke.handler(hrCommand('hr.employee_document.revoke')),
        checklist: os.hr.employeeDocuments.checklist.handler(hrQuery('hr.employee_document.checklist')),
        checklistSummary: os.hr.employeeDocuments.checklistSummary.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            summarizeEmployeeDocumentsChecklist(
              employeeDocumentsAi,
              hrEmployeeDocumentsPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
      },
      recognitionDiscipline: {
        list: os.hr.recognitionDiscipline.list.handler(hrQuery('hr.recognition_discipline.list')),
        create: os.hr.recognitionDiscipline.create.handler(hrCommand('hr.recognition_discipline.create')),
        linkBonus: os.hr.recognitionDiscipline.linkBonus.handler(hrCommand('hr.recognition_discipline.link_bonus')),
        expunge: os.hr.recognitionDiscipline.expunge.handler(hrCommand('hr.recognition_discipline.expunge')),
        revoke: os.hr.recognitionDiscipline.revoke.handler(hrCommand('hr.recognition_discipline.revoke')),
        summary: os.hr.recognitionDiscipline.summary.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            summarizeEmployeeRecognitionDiscipline(
              recognitionDisciplineAi,
              hrRecognitionDisciplinePorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
      },
      okr: {
        tree: os.hr.okr.tree.handler(hrQuery('hr.okr.tree')),
        alignmentOptions: os.hr.okr.alignmentOptions.handler(hrQuery('hr.okr.alignment_options')),
        projectOptions: os.hr.okr.projectOptions.handler(hrQuery('hr.okr.project_options')),
        projectTasks: os.hr.okr.projectTasks.handler(hrQuery('hr.okr.project_tasks')),
        draftCheckin: os.hr.okr.draftCheckin.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            draftOkrCheckinSummary(
              okrAi,
              hrOkrPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
        objective: {
          create: os.hr.okr.objective.create.handler(hrCommand('hr.okr.objective.create')),
          update: os.hr.okr.objective.update.handler(hrCommand('hr.okr.objective.update')),
          updateStatus: os.hr.okr.objective.updateStatus.handler(hrCommand('hr.okr.objective.set_status')),
        },
        kr: {
          add: os.hr.okr.kr.add.handler(hrCommand('hr.okr.kr.add')),
          update: os.hr.okr.kr.update.handler(hrCommand('hr.okr.kr.update')),
          remove: os.hr.okr.kr.remove.handler(hrCommand('hr.okr.kr.remove')),
          checkin: os.hr.okr.kr.checkin.handler(hrCommand('hr.okr.kr.checkin')),
          syncProjects: os.hr.okr.kr.syncProjects.handler(hrCommand('hr.okr.kr.sync_projects')),
        },
      },
      leaveRequests: {
        list: os.hr.leaveRequests.list.handler(hrQuery('hr.leave_request.list')),
        approveL1: os.hr.leaveRequests.approveL1.handler(hrCommand('hr.leave_request.approve_l1')),
        approveFinal: os.hr.leaveRequests.approveFinal.handler(hrCommand('hr.leave_request.approve_final')),
        reject: os.hr.leaveRequests.reject.handler(hrCommand('hr.leave_request.reject')),
      },
      dependentRequests: {
        list: os.hr.dependentRequests.list.handler(hrQuery('hr.dependent_request.list')),
        approve: os.hr.dependentRequests.approve.handler(hrCommand('hr.dependent_request.approve')),
        reject: os.hr.dependentRequests.reject.handler(hrCommand('hr.dependent_request.reject')),
      },
      payroll: {
        employees: {
          list: os.hr.payroll.employees.list.handler(hrQuery('hr.payroll.employee.list')),
          get: os.hr.payroll.employees.get.handler(hrQuery('hr.payroll.employee.get')),
          add: os.hr.payroll.employees.add.handler(hrCommand('hr.payroll.employee.add')),
          edit: os.hr.payroll.employees.edit.handler(hrCommand('hr.payroll.employee.edit')),
          linkMember: os.hr.payroll.employees.linkMember.handler(hrCommand('hr.payroll.employee.link_member')),
          finalization: os.hr.payroll.employees.finalization.handler(hrCommand('hr.payroll.employee.finalization.set')),
          end: os.hr.payroll.employees.end.handler(hrCommand('hr.payroll.employee.end')),
          erase: os.hr.payroll.employees.erase.handler(hrCommand('hr.payroll.employee.erase')),
          severance: os.hr.payroll.employees.severance.handler(hrQuery('hr.payroll.employee.severance')),
          job_loss: os.hr.payroll.employees.job_loss.handler(hrQuery('hr.payroll.employee.job_loss')),
          bulkTemplate: os.hr.payroll.employees.bulkTemplate.handler(hrQuery('hr.employee.bulk_import.template')),
          bulkPreview: os.hr.payroll.employees.bulkPreview.handler(hrQuery('hr.employee.bulk_import.preview')),
          bulkCommit: os.hr.payroll.employees.bulkCommit.handler(hrCommand('hr.employee.bulk_import.commit')),
          bulkExport: os.hr.payroll.employees.bulkExport.handler(hrQuery('hr.employee.bulk_export')),
          ocrAutofill: os.hr.payroll.employees.ocrAutofill.handler(({ context, input }) => {
            if (context.user.extension) throw new DomainError('FORBIDDEN', 403, 'Extension không có quyền sử dụng OCR hồ sơ');
            return inHr(context, (orgId, actor) =>
              runHrIdOcrAutofill({
                runtime,
                orgId,
                actor,
                mode: 'admin',
                input,
                ...(extract !== undefined ? { extract } : {}),
              }),
            );
          }),
        },
        bankTemplates: {
          list: os.hr.payroll.bankTemplates.list.handler(hrQuery('hr.payroll.bank_template.list')),
          create: os.hr.payroll.bankTemplates.create.handler(hrCommand('hr.payroll.bank_template.create')),
          edit: os.hr.payroll.bankTemplates.edit.handler(hrCommand('hr.payroll.bank_template.edit')),
          delete: os.hr.payroll.bankTemplates.delete.handler(hrCommand('hr.payroll.bank_template.delete')),
        },
        laborCheck: os.hr.payroll.laborCheck.handler(({ context, input }) =>
          inHr(context, (orgId, actor) => checkLaborReadiness(laborCheckAi, laborCheckPorts(orgId, actor), orgId, actor.userId, input)),
        ),
        c12: {
          preview: os.hr.payroll.c12.preview.handler(hrQuery('hr.declaration.c12.preview')),
          save: os.hr.payroll.c12.save.handler(hrCommand('hr.declaration.c12.save')),
          confirm: os.hr.payroll.c12.confirm.handler(hrCommand('hr.declaration.c12.confirm')),
          archive: os.hr.payroll.c12.archive.handler(hrCommand('hr.declaration.c12.archive')),
          list: os.hr.payroll.c12.list.handler(hrQuery('hr.declaration.c12.list')),
          summary: os.hr.payroll.c12.summary.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              summarizeBhxhC12Reconciliation(
                c12Ai,
                hrC12Ports(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
        },
        employments: { add: os.hr.payroll.employments.add.handler(hrCommand('hr.payroll.employment.add')) },
        dependents: {
          add: os.hr.payroll.dependents.add.handler(hrCommand('hr.payroll.dependent.add')),
          end: os.hr.payroll.dependents.end.handler(hrCommand('hr.payroll.dependent.end')),
        },
        runs: {
          list: os.hr.payroll.runs.list.handler(hrQuery('hr.payroll.run.list')),
          sheet: os.hr.payroll.runs.sheet.handler(hrQuery('hr.payroll.run.sheet')),
          open: os.hr.payroll.runs.open.handler(hrCommand('hr.payroll.run.open')),
          recalculate: os.hr.payroll.runs.recalculate.handler(hrCommand('hr.payroll.run.recalculate')),
          importTimekeeping: os.hr.payroll.runs.importTimekeeping.handler(hrCommand('hr.payroll.run.import_timekeeping')),
          thirteenthMonthPreview: os.hr.payroll.runs.thirteenthMonthPreview.handler(hrQuery('hr.payroll.run.thirteenth_month_preview')),
          applyThirteenthMonth: os.hr.payroll.runs.applyThirteenthMonth.handler(hrCommand('hr.payroll.run.apply_thirteenth_month')),
          syncLeave: os.hr.payroll.runs.syncLeave.handler(hrCommand('hr.payroll.run.sync_leave')),
          syncOvertime: os.hr.payroll.runs.syncOvertime.handler(hrCommand('hr.payroll.run.sync_overtime')),
          syncStage6b: os.hr.payroll.runs.syncStage6b.handler(hrCommand('hr.payroll.run.sync_stage6b')),
          syncStage8c: os.hr.payroll.runs.syncStage8c.handler(hrCommand('hr.payroll.run.sync_stage8c')),
          syncAttendancePay: os.hr.payroll.runs.syncAttendancePay.handler(
            hrCommand('hr.payroll.run.sync_attendance_pay'),
          ),
          approve: os.hr.payroll.runs.approve.handler(hrCommand('hr.payroll.run.approve')),
          variance: os.hr.payroll.runs.variance.handler(hrQuery('hr.payroll.run.variance')),
          varianceDigest: os.hr.payroll.runs.varianceDigest.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              summarizeHrPayrollVarianceWithLy(
                payrollVarianceAi,
                hrPayrollVarianceAiPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
        },
        recurringAllowances: {
          list: os.hr.payroll.recurringAllowances.list.handler(hrQuery('hr.payroll.allowance.list')),
          create: os.hr.payroll.recurringAllowances.create.handler(hrCommand('hr.payroll.allowance.create')),
          update: os.hr.payroll.recurringAllowances.update.handler(hrCommand('hr.payroll.allowance.update')),
          deactivate: os.hr.payroll.recurringAllowances.deactivate.handler(hrCommand('hr.payroll.allowance.deactivate')),
        },
        attendanceBonusPolicies: {
          list: os.hr.payroll.attendanceBonusPolicies.list.handler(hrQuery('hr.payroll.attendance_bonus_policy.list')),
          create: os.hr.payroll.attendanceBonusPolicies.create.handler(
            hrCommand('hr.payroll.attendance_bonus_policy.create'),
          ),
          update: os.hr.payroll.attendanceBonusPolicies.update.handler(
            hrCommand('hr.payroll.attendance_bonus_policy.update'),
          ),
          archive: os.hr.payroll.attendanceBonusPolicies.archive.handler(
            hrCommand('hr.payroll.attendance_bonus_policy.archive'),
          ),
        },
        attendancePay: {
          preview: os.hr.payroll.attendancePay.preview.handler(hrQuery('hr.payroll.attendance_pay.preview')),
        },
        branchCost: {
          get: os.hr.payroll.branchCost.get.handler(hrQuery('hr.payroll.branch_cost.get')),
          exportXlsx: os.hr.payroll.branchCost.exportXlsx.handler(hrCommand('hr.payroll.branch_cost.export_xlsx')),
        },
        kpiCommissions: {
          list: os.hr.payroll.kpiCommissions.list.handler(hrQuery('hr.payroll.kpi.list')),
          create: os.hr.payroll.kpiCommissions.create.handler(hrCommand('hr.payroll.kpi.create')),
          update: os.hr.payroll.kpiCommissions.update.handler(hrCommand('hr.payroll.kpi.update')),
          approve: os.hr.payroll.kpiCommissions.approve.handler(hrCommand('hr.payroll.kpi.approve')),
          reject: os.hr.payroll.kpiCommissions.reject.handler(hrCommand('hr.payroll.kpi.reject')),
          cancel: os.hr.payroll.kpiCommissions.cancel.handler(hrCommand('hr.payroll.kpi.cancel')),
        },
        raiseSimulator: {
          simulate: os.hr.payroll.raiseSimulator.simulate.handler(hrQuery('hr.payroll.raise.simulate')),
          impactSummary: os.hr.payroll.raiseSimulator.impactSummary.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              generateHrRaiseImpactSummary(
                hrRaiseImpactAi,
                hrRaiseImpactPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
          applyRaise: os.hr.payroll.raiseSimulator.applyRaise.handler(hrCommand('hr.payroll.raise.apply')),
        },
        adjustments: {
          list: os.hr.payroll.adjustments.list.handler(hrQuery('hr.payroll.adjustment.list')),
          create: os.hr.payroll.adjustments.create.handler(hrCommand('hr.payroll.adjustment.create')),
          approve: os.hr.payroll.adjustments.approve.handler(hrCommand('hr.payroll.adjustment.approve')),
          reject: os.hr.payroll.adjustments.reject.handler(hrCommand('hr.payroll.adjustment.reject')),
          cancel: os.hr.payroll.adjustments.cancel.handler(hrCommand('hr.payroll.adjustment.cancel')),
        },
        leave: {
          balance: os.hr.payroll.leave.balance.handler(hrQuery('hr.payroll.leave.balance')),
          set: os.hr.payroll.leave.set.handler(hrCommand('hr.payroll.leave.set')),
          delete: os.hr.payroll.leave.delete.handler(hrCommand('hr.payroll.leave.delete')),
          carryover: {
            list: os.hr.payroll.leave.carryover.list.handler(hrQuery('hr.payroll.leave.carryover.list')),
            preview: os.hr.payroll.leave.carryover.preview.handler(hrCommand('hr.payroll.leave.carryover.preview')),
            commit: os.hr.payroll.leave.carryover.commit.handler(hrCommand('hr.payroll.leave.carryover.commit')),
            expire: os.hr.payroll.leave.carryover.expire.handler(hrCommand('hr.payroll.leave.carryover.expire')),
            settle: os.hr.payroll.leave.carryover.settle.handler(hrCommand('hr.payroll.leave.carryover.settle')),
            settleOffboarding: os.hr.payroll.leave.carryover.settleOffboarding.handler(
              hrCommand('hr.payroll.leave.carryover.settle_offboarding'),
            ),
            cancel: os.hr.payroll.leave.carryover.cancel.handler(hrCommand('hr.payroll.leave.carryover.cancel')),
          },
        },
        // Where the posting and the payments of an approved month stand (#2532): finance reads its own books and the open proposals; owners and admins.
        settlement: os.hr.payroll.settlement.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.payroll.settlement', input, { actor, orgId }))),
        // Continuous payroll fluctuation preview and What-Changed diff (#4445): read-only, owners and admins.
        previewDiff: os.hr.payroll.previewDiff.handler(hrQuery('hr.payroll.preview_diff')),
        // Stage 14C (S14-3, #6973): Department personnel cost summary & accounting Excel export.
        departmentCostSummary: os.hr.payroll.departmentCostSummary.handler(hrQuery('hr.payroll.department_cost.summary')),
        departmentCostExport: os.hr.payroll.departmentCostExport.handler(hrCommand('hr.payroll.department_cost.export')),
        // Stage 11E (S11-5, #7023): Per-employee VietQR payloads for Micro-SME approved runs.
        vietqrList: os.hr.payroll.vietqrList.handler(hrQuery('hr.payroll.vietqr.list')),
        // Stage 20 (S20-3, #8139): Zero-PII bank readiness summary for an approved run.
        bankFileSummary: os.hr.payroll.bankFileSummary.handler(hrQuery('hr.payroll.bank_file.summary')),
        // Stage 24 (S24-2, #8528): 1-Click monthly filing pack readiness summary & audited .xlsx export.
        filingPack: {
          summary: os.hr.payroll.filingPack.summary.handler(hrQuery('hr.payroll.filing_pack.summary')),
          export: os.hr.payroll.filingPack.export.handler(hrCommand('hr.payroll.filing_pack.export')),
        },
        // Stage 26 (S26-2, #8609): 1-Click BHXH dossier pack readiness summary & audited 4-sheet .xlsx export.
        bhxhPack: {
          summary: os.hr.payroll.bhxhPack.summary.handler(hrQuery('hr.payroll.bhxh_pack.summary')),
          export: os.hr.payroll.bhxhPack.export.handler(hrCommand('hr.payroll.bhxh_pack.export')),
        },
        // Stage 27 (S27-2, #8651): 1-Click Offboarding pack readiness summary & audited 4-sheet .xlsx export.
        offboardingPack: {
          summary: os.hr.payroll.offboardingPack.summary.handler(hrQuery('hr.payroll.offboarding_pack.summary')),
          export: os.hr.payroll.offboardingPack.export.handler(hrCommand('hr.payroll.offboarding_pack.export')),
        },
        // Stage 25 (S25-1 #8575 & S25-2 #8576): Annual PIT-to-GL 3335 reconciliation, Ly audit, 1-click pack (.xlsx) & batch 03/TNCN issuance.
        pitAnnual: {
          summary: os.hr.payroll.pitAnnual.summary.handler(hrQuery('hr.payroll.pit_annual.summary')),
          export: os.hr.payroll.pitAnnual.export.handler(hrCommand('hr.payroll.pit_annual.export')),
          reconcile: os.hr.payroll.pitAnnual.reconcile.handler(hrQuery('hr.payroll.pit_annual.reconcile')),
          explain: os.hr.payroll.pitAnnual.explain.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              explainHrPayrollPitAnnualWithLy(
                payrollPitAnnualAi,
                hrPayrollPitAnnualAiPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
        },
        pitFinalization: {
          batchIssue03: os.hr.payroll.pitFinalization.batchIssue03.handler(
            hrCommand('hr.payroll.pit_finalization.batch_issue_03'),
          ),
        },
        // Stage 24 (S24-1, #8527): Payroll-to-GL reconciliation, 05/KK-TNCN <-> 3335 tie-out & Ly variance explainer.
        glReconcile: {
          read: os.hr.payroll.glReconcile.read.handler(hrCommand('hr.payroll.gl_reconcile.read')),
          explain: os.hr.payroll.glReconcile.explain.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              explainHrPayrollGlReconcileWithLy(
                payrollGlReconcileAi,
                hrPayrollGlReconcileAiPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
        },
        // Stage 26 (S26-1, #8608): BHXH C12-TS fund-by-fund reconciliation (3383/3384/3385-3386/3382), D02-LT/TK1-TS readiness & Ly variance explainer.
        bhxhReconcile: {
          read: os.hr.payroll.bhxhReconcile.read.handler(hrQuery('hr.payroll.bhxh_reconcile.read')),
          explain: os.hr.payroll.bhxhReconcile.explain.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              explainHrPayrollBhxhReconcileWithLy(
                payrollBhxhReconcileAi,
                hrPayrollBhxhReconcileAiPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
        },
        lines: {
          setInputs: os.hr.payroll.lines.setInputs.handler(hrCommand('hr.payroll.line.inputs.set')),
          adjust: os.hr.payroll.lines.adjust.handler(hrCommand('hr.payroll.line.adjust')),
          payslip: os.hr.payroll.lines.payslip.handler(hrQuery('hr.payroll.line.payslip')),
        },
        // The coworker's part (#2534, #4445): the stored run is read through the audited sensitive queries in the member's own authority, then the model is asked outside any transaction.
        coworker: {
          prepare: os.hr.payroll.coworker.prepare.handler(({ context, input }) => inHr(context, (orgId, actor) => prepareMonth(payrollAi, payrollReads(orgId, actor), orgId, actor.userId, input.runId, input.lang ?? 'vi'))),
          flag: os.hr.payroll.coworker.flag.handler(({ context, input }) => inHr(context, (orgId, actor) => flagMonth(payrollAi, payrollReads(orgId, actor), orgId, actor.userId, input.runId, input.lang ?? 'vi'))),
          explain: os.hr.payroll.coworker.explain.handler(({ context, input }) => inHr(context, (orgId, actor) => explainPayslip(payrollAi, payrollReads(orgId, actor), orgId, actor.userId, input.lineId, input.lang ?? 'vi'))),
          explainDiff: os.hr.payroll.coworker.explainDiff.handler(({ context, input }) => inHr(context, (orgId, actor) => explainPayrollDiff(payrollAi, payrollReads(orgId, actor), orgId, actor.userId, input))),
        },
        payslips: {
          publish: os.hr.payroll.payslips.publish.handler(hrCommand('hr.payslip.publish')),
          receipts: os.hr.payroll.payslips.receipts.handler(hrQuery('hr.payslip.receipt.list')),
          resolveDispute: os.hr.payroll.payslips.resolveDispute.handler(hrCommand('hr.payslip.dispute.resolve')),
          emailList: os.hr.payroll.payslips.emailList.handler(hrQuery('hr.payslip.email.list')),
          emailSend: os.hr.payroll.payslips.emailSend.handler(hrCommand('hr.payslip.email.send')),
          emailDeliverySummary: os.hr.payroll.payslips.emailDeliverySummary.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              summarizePayslipDelivery(
                payslipDeliveryAi,
                hrPayslipDeliveryPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
          chatStatus: os.hr.payroll.payslips.chatStatus.handler(hrQuery('hr.payslip.chat_status')),
          chatNotify: os.hr.payroll.payslips.chatNotify.handler(hrCommand('hr.payslip.chat_notify')),
        },
        closeHub: {
          read: os.hr.payroll.closeHub.read.handler(hrCommand('hr.payroll.close_hub.read')),
          aiStatus: os.hr.payroll.closeHub.aiStatus.handler(
            hrQuery('hr.payroll.close_hub.ai_status'),
          ),
          audit: os.hr.payroll.closeHub.audit.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              runHrPayrollCloseAuditWithLy(
                payrollCloseHubAi,
                hrPayrollCloseHubAiPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
                aiPrice ? { price: aiPrice } : undefined,
              ),
            ),
          ),
        },
      },
      policies: {
        notes: os.hr.policies.notes.handler(hrQuery('hr.policy.notes.list')),
        publish: os.hr.policies.publish.handler(hrCommand('hr.policy.publish')),
        acknowledgements: os.hr.policies.acknowledgements.handler(hrQuery('hr.policy.acknowledgement.list')),
      },
      offboarding: {
        checklist: os.hr.offboarding.checklist.handler(hrQuery('hr.offboarding.checklist')),
        bootstrap: os.hr.offboarding.bootstrap.handler(hrCommand('hr.offboarding.bootstrap')),
        addTask: os.hr.offboarding.addTask.handler(hrCommand('hr.offboarding.task.add')),
        updateTask: os.hr.offboarding.updateTask.handler(hrCommand('hr.offboarding.task.update')),
        revokeAccess: os.hr.offboarding.revokeAccess.handler(hrCommand('hr.offboarding.revoke_access')),
        completeTermination: os.hr.offboarding.completeTermination.handler(hrCommand('hr.offboarding.complete_termination')),
        pdf: os.hr.offboarding.pdf.handler(hrQuery('hr.offboarding.pdf')),
        clearanceRemind: os.hr.offboarding.clearanceRemind.handler(hrCommand('hr.offboarding.clearance_remind')),
        syncFinalSettlement: os.hr.offboarding.syncFinalSettlement.handler(hrCommand('hr.offboarding.sync_final_settlement')),
        settleAndClose: os.hr.offboarding.settleAndClose.handler(hrCommand('hr.offboarding.settle_and_close')),
        settlementHub: os.hr.offboarding.settlementHub.handler(hrQuery('hr.offboarding.settlement_hub')),
        explainBlockers: os.hr.offboarding.explainBlockers.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            explainHrOffboardingBlockersWithLy(
              offboardingBlockerAi,
              hrOffboardingBlockerAiPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
      },
      oneOnOne: {
        list: os.hr.oneOnOne.list.handler(hrQuery('hr.one_on_one.list')),
        create: os.hr.oneOnOne.create.handler(hrCommand('hr.one_on_one.create')),
        update: os.hr.oneOnOne.update.handler(hrCommand('hr.one_on_one.update')),
        draftSummary: os.hr.oneOnOne.draftSummary.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            draftOneOnOneSummary(
              stage8dAi,
              hrStage8dPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
      },
      pulse: {
        list: os.hr.pulse.list.handler(hrQuery('hr.pulse.survey.list')),
        create: os.hr.pulse.create.handler(hrCommand('hr.pulse.survey.create')),
        updateStatus: os.hr.pulse.updateStatus.handler(hrCommand('hr.pulse.survey.set_status')),
        results: os.hr.pulse.results.handler(hrQuery('hr.pulse.survey.results')),
        themeSummary: os.hr.pulse.themeSummary.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            summarizePulseSurveyThemes(
              stage8dAi,
              hrStage8dPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
              aiPrice ? { price: aiPrice } : undefined,
            ),
          ),
        ),
      },
      recruiting: {
        openings: {
          list: os.hr.recruiting.openings.list.handler(hrQuery('hr.recruiting.opening.list')),
          add: os.hr.recruiting.openings.add.handler(hrCommand('hr.recruiting.opening.add')),
          edit: os.hr.recruiting.openings.edit.handler(hrCommand('hr.recruiting.opening.edit')),
          close: os.hr.recruiting.openings.close.handler(hrCommand('hr.recruiting.opening.close')),
        },
        candidates: {
          list: os.hr.recruiting.candidates.list.handler(hrQuery('hr.recruiting.candidate.list')),
          get: os.hr.recruiting.candidates.get.handler(hrQuery('hr.recruiting.candidate.get')),
          add: os.hr.recruiting.candidates.add.handler(hrCommand('hr.recruiting.candidate.add')),
          edit: os.hr.recruiting.candidates.edit.handler(hrCommand('hr.recruiting.candidate.edit')),
          moveStage: os.hr.recruiting.candidates.moveStage.handler(hrCommand('hr.recruiting.candidate.move_stage')),
          scheduleInterview: os.hr.recruiting.candidates.scheduleInterview.handler(hrCommand('hr.recruiting.candidate.schedule_interview')),
          cancelInterview: os.hr.recruiting.candidates.cancelInterview.handler(hrCommand('hr.recruiting.candidate.cancel_interview')),
          hirePreview: os.hr.recruiting.candidates.hirePreview.handler(hrQuery('hr.recruiting.candidate.hire_preview')),
          hire: os.hr.recruiting.candidates.hire.handler(hrCommand('hr.recruiting.candidate.hire')),
          erase: os.hr.recruiting.candidates.erase.handler(({ context, input }) =>
            inHr(context, async (orgId, actor): Promise<HrCandidateEraseResult> => {
              const erased = await runtime.execute<HrCandidateEraseResult & { deletableCvStorageKey?: string }>(
                'hr.recruiting.candidate.erase',
                input,
                { actor, orgId },
              );
              if (erased.deletableCvStorageKey && store) {
                await store.delete(erased.deletableCvStorageKey).catch(() => {});
              }
              return { candidateId: erased.candidateId, erasedAt: erased.erasedAt };
            }),
          ),
          cvDownload: os.hr.recruiting.candidates.cvDownload.handler(({ context, input }) =>
            inHr(context, async (orgId, actor): Promise<HrCandidateCvResult> => {
              const meta = await runtime.query<HrCandidateCvMeta>('hr.recruiting.candidate.cv_meta', input, { actor, orgId });
              if (!store) {
                throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Kho lưu trữ tệp chưa sẵn sàng');
              }
              const bytes = await readVerified(
                store,
                { key: meta.storageKey, generation: meta.storageGeneration, sha256: meta.sha256 },
                meta.sizeBytes,
              );
              return {
                candidateId: meta.candidateId,
                filename: meta.filename,
                contentType: meta.mimeType,
                sizeBytes: meta.sizeBytes,
                sha256: meta.sha256,
                cvBase64: Buffer.from(bytes).toString('base64'),
              };
            }),
          ),
          returningHistory: os.hr.recruiting.candidates.returningHistory.handler(
            hrQuery('hr.recruiting.candidate.returning_history'),
          ),
        },
        interviewBookings: {
          list: os.hr.recruiting.interviewBookings.list.handler(hrQuery('hr.recruiting.interview_booking.list')),
          create: os.hr.recruiting.interviewBookings.create.handler(hrCommand('hr.recruiting.interview_booking.create')),
          cancel: os.hr.recruiting.interviewBookings.cancel.handler(hrCommand('hr.recruiting.interview_booking.cancel')),
        },
        scorecards: {
          list: os.hr.recruiting.scorecards.list.handler(hrQuery('hr.recruiting.scorecard.list')),
          create: os.hr.recruiting.scorecards.create.handler(hrCommand('hr.recruiting.scorecard.create')),
          update: os.hr.recruiting.scorecards.update.handler(hrCommand('hr.recruiting.scorecard.update')),
          summary: os.hr.recruiting.scorecards.summary.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              generateHrScorecardSummary(hrStage7fAi, hrScorecardSummaryPorts(orgId, actor), orgId, actor.userId, input),
            ),
          ),
        },
        offers: {
          list: os.hr.recruiting.offers.list.handler(hrQuery('hr.recruiting.offer.list')),
          create: os.hr.recruiting.offers.create.handler(hrCommand('hr.recruiting.offer.create')),
          update: os.hr.recruiting.offers.update.handler(hrCommand('hr.recruiting.offer.update')),
          approve: os.hr.recruiting.offers.approve.handler(hrCommand('hr.recruiting.offer.approve')),
          markStatus: os.hr.recruiting.offers.markStatus.handler(hrCommand('hr.recruiting.offer.mark_status')),
          pdf: os.hr.recruiting.offers.pdf.handler(hrQuery('hr.recruiting.offer.pdf')),
        },
        jdDraft: os.hr.recruiting.jdDraft.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            generateHrJdDraft(hrStage7fAi, hrJdDraftPorts(orgId, actor), orgId, actor.userId, input),
          ),
        ),
        jdTemplates: os.hr.recruiting.jdTemplates.handler(hrQuery('hr.recruiting.jd_templates')),
        followUpQueue: os.hr.recruiting.followUpQueue.handler(hrQuery('hr.recruiting.follow_up_queue')),
        sendFollowUpReminders: os.hr.recruiting.sendFollowUpReminders.handler(
          hrCommand('hr.recruiting.reminders.send'),
        ),
        interviewers: {
          list: os.hr.recruiting.interviewers.list.handler(({ context }) =>
            inHr(context, (orgId, actor) => runtime.query('hr.recruiting.interviewers.list', {}, { actor, orgId })),
          ),
        },
        interviewSlots: os.hr.recruiting.interviewSlots.handler(hrQuery('hr.recruiting.interview_slots')),
        brief: os.hr.recruiting.brief.handler(({ context, input }) =>
          inHr(context, (orgId, actor) => generateRecruitingBrief(recruitingBriefAi, recruitingBriefPorts(orgId, actor), orgId, actor.userId, input)),
        ),
        screenDraft: os.hr.recruiting.screenDraft.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            screenCandidateDraftWithLy(
              candidateScreenAi,
              hrCandidateScreenPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
            ),
          ),
        ),
        analytics: os.hr.recruiting.analytics.handler(hrQuery('hr.recruiting.analytics')),
        inviteDraft: os.hr.recruiting.inviteDraft.handler(({ context, input }) =>
          inHr(context, async (orgId, actor) => {
            const ctxData = await runtime.query<HrInviteDraftContext>('hr.recruiting.invite_draft.context', input, { actor, orgId });
            const draft = buildEngageInviteDraftResult(ctxData);
            await runtime.execute(
              'hr.recruiting.invite_draft.audit',
              { candidateId: draft.candidateId, channel: draft.channel, slotCount: draft.slots.length },
              { actor, orgId },
            );
            return draft;
          }),
        ),
        email: {
          list: os.hr.recruiting.email.list.handler(hrQuery('hr.recruiting.email.list')),
          send: os.hr.recruiting.email.send.handler(hrCommand('hr.recruiting.email.send')),
          draft: os.hr.recruiting.email.draft.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              generateCandidateEmailDraft(
                candidateEmailAi,
                hrCandidateEmailDraftPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
              ),
            ),
          ),
        },
      },
      minutesCopy: {
        list: os.hr.minutesCopy.list.handler(hrQuery('hr.minutes_copy.list')),
        get: os.hr.minutesCopy.get.handler(hrQuery('hr.minutes_copy.get')),
        delete: os.hr.minutesCopy.delete.handler(hrCommand('hr.minutes_copy.delete')),
      },
      profileChanges: {
        list: os.hr.profileChanges.list.handler(hrQuery('hr.profile_change.list')),
        decide: os.hr.profileChanges.decide.handler(hrCommand('hr.profile_change.decide')),
      },
      employmentLetters: {
        list: os.hr.employmentLetters.list.handler(hrQuery('hr.employment_letter.list')),
        decide: os.hr.employmentLetters.decide.handler(hrCommand('hr.employment_letter.decide')),
        attachEnvelope: os.hr.employmentLetters.attachEnvelope.handler(hrCommand('hr.employment_letter.attach_envelope')),
        pdf: os.hr.employmentLetters.pdf.handler(hrQuery('hr.employment_letter.pdf')),
      },
      approvals: {
        inbox: os.hr.approvals.inbox.handler(hrQuery('hr.approvals.inbox')),
        batchDecide: os.hr.approvals.batchDecide.handler(hrCommand('hr.approvals.batch_decide')),
        triage: os.hr.approvals.triage.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            triageHrApprovalsWithLy(
              approvalTriageAi,
              hrApprovalTriagePorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
            ),
          ),
        ),
        delegation: {
          list: os.hr.approvals.delegation.list.handler(hrQuery('hr.approvals.delegation.list')),
          create: os.hr.approvals.delegation.create.handler(hrCommand('hr.approvals.delegation.create')),
          revoke: os.hr.approvals.delegation.revoke.handler(hrCommand('hr.approvals.delegation.revoke')),
        },
      },
      appraisal: {
        cyclesList: os.hr.appraisal.cyclesList.handler(hrQuery('hr.appraisal.cycles.list')),
        cycleCreate: os.hr.appraisal.cycleCreate.handler(hrCommand('hr.appraisal.cycle.create')),
        cycleSetStatus: os.hr.appraisal.cycleSetStatus.handler(hrCommand('hr.appraisal.cycle.set_status')),
        list: os.hr.appraisal.list.handler(hrQuery('hr.appraisal.list')),
        selfSubmit: os.hr.appraisal.selfSubmit.handler(hrCommand('hr.appraisal.self.submit')),
        managerSubmit: os.hr.appraisal.managerSubmit.handler(hrCommand('hr.appraisal.manager.submit')),
        finalize: os.hr.appraisal.finalize.handler(hrCommand('hr.appraisal.finalize')),
        reviewDraft: os.hr.appraisal.reviewDraft.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            draftHrReviewWithLy(
              reviewDraftAi,
              hrReviewDraftPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
            ),
          ),
        ),
      },
      declarations: {
        pitFinalization: {
          list: os.hr.declarations.pitFinalization.list.handler(hrQuery('hr.declarations.pit_finalization.list')),
          sync: os.hr.declarations.pitFinalization.sync.handler(hrCommand('hr.declarations.pit_finalization.sync')),
          update: os.hr.declarations.pitFinalization.update.handler(hrCommand('hr.declarations.pit_finalization.update')),
          attachEnvelope: os.hr.declarations.pitFinalization.attachEnvelope.handler(
            hrCommand('hr.declarations.pit_authorization.attach_envelope'),
          ),
          syncSign: os.hr.declarations.pitFinalization.syncSign.handler(hrCommand('hr.declarations.pit_finalization.sync_sign')),
          pdf: os.hr.declarations.pitFinalization.pdf.handler(hrQuery('hr.declarations.pit_authorization.pdf')),
          summary: os.hr.declarations.pitFinalization.summary.handler(({ context, input }) =>
            inHr(context, (orgId, actor) =>
              summarizeHrPitFinalizationWithLy(
                pitFinalizationAi,
                hrPitFinalizationPorts(orgId, actor),
                runtime,
                orgId,
                actor,
                input,
                aiMeter ? aiMeter(actor) : 'runtime',
              ),
            ),
          ),
        },
      },
      today: {
        actionFeed: os.hr.today.actionFeed.handler(hrQuery('hr.action_feed')),
      },
      chat: {
        channels: os.hr.chat.channels.handler(hrQuery('hr.chat.channels')),
        save: os.hr.chat.save.handler(({ context, input }) =>
          hrChatScope(context, (scope) => saveHrChatChannel(hrChat(), scope, input)),
        ),
        toggle: os.hr.chat.toggle.handler(hrCommand('hr.chat.channel_toggle')),
        remove: os.hr.chat.remove.handler(hrCommand('hr.chat.channel_remove')),
        test: os.hr.chat.test.handler(({ context, input }) =>
          hrChatScope(context, (scope) => testHrChatChannel(hrChat(), scope, input)),
        ),
        remindersPreview: os.hr.chat.remindersPreview.handler(hrQuery('hr.chat.reminders_preview')),
        remindersRun: os.hr.chat.remindersRun.handler(hrCommand('hr.chat.reminders_run')),
      },
      contractors: {
        list: os.hr.contractors.list.handler(hrQuery('hr.contractor.list')),
        detail: os.hr.contractors.detail.handler(hrQuery('hr.contractor.detail')),
        create: os.hr.contractors.create.handler(hrCommand('hr.contractor.create')),
        update: os.hr.contractors.update.handler(hrCommand('hr.contractor.update')),
        end: os.hr.contractors.end.handler(hrCommand('hr.contractor.end')),
        erase: os.hr.contractors.erase.handler(hrCommand('hr.contractor.erase')),
        commitmentSave: os.hr.contractors.commitmentSave.handler(hrCommand('hr.contractor.commitment.save')),
        commitmentRevoke: os.hr.contractors.commitmentRevoke.handler(hrCommand('hr.contractor.commitment.revoke')),
        payoutList: os.hr.contractors.payoutList.handler(hrQuery('hr.contractor.payout.list')),
        payoutCreate: os.hr.contractors.payoutCreate.handler(hrCommand('hr.contractor.payout.create')),
        payoutApprove: os.hr.contractors.payoutApprove.handler(hrCommand('hr.contractor.payout.approve')),
        payoutMarkPaid: os.hr.contractors.payoutMarkPaid.handler(hrCommand('hr.contractor.payout.mark_paid')),
        payoutVoid: os.hr.contractors.payoutVoid.handler(hrCommand('hr.contractor.payout.void')),
        payoutVietqr: os.hr.contractors.payoutVietqr.handler(hrQuery('hr.contractor.vietqr.get')),
        postingSubmit: os.hr.contractors.postingSubmit.handler(hrCommand('hr.contractor.posting.submit')),
        aiCheck: os.hr.contractors.aiCheck.handler(({ context, input }) =>
          inHr(context, (orgId, actor) =>
            checkHrContractorsWithLy(
              contractorAi,
              hrContractorAiPorts(orgId, actor),
              runtime,
              orgId,
              actor,
              input,
              aiMeter ? aiMeter(actor) : 'runtime',
            ),
          ),
        ),
      },
    },
    notes: {
      list: os.notes.list.handler(notesQuery('notes.note.list')),
      get: os.notes.get.handler(notesQuery('notes.note.get')),
      resolveEmbeds: os.notes.resolveEmbeds.handler(notesQuery('notes.embeds.resolve')),
      backlinks: os.notes.backlinks.handler(notesQuery('notes.note.backlinks')),
      outgoingLinks: os.notes.outgoingLinks.handler(notesQuery('notes.note.outgoing_links')),
      search: os.notes.search.handler(notesQuery('notes.note.search')),
      panel: os.notes.panel.handler(notesQuery('notes.record.panel')),
      create: os.notes.create.handler(notesOptionalKeyCommand('notes.note.create')),
      clip: os.notes.clip.handler(notesCommand('notes.note.clip')),
      fromMessengerThread: os.notes.fromMessengerThread.handler(
        notesOptionalKeyCommand('notes.note.from_messenger_thread'),
      ),
      fromMeetingSummary: os.notes.fromMeetingSummary.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) => saveMeetingSummaryAsNote(runtime, orgId, actor, input)),
      ),
      refreshFromMeetingSummary: os.notes.refreshFromMeetingSummary.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) => refreshMeetingSummaryNote(runtime, orgId, actor, input)),
      ),
      meetingHandoffState: os.notes.meetingHandoffState.handler(notesQuery('notes.meeting_handoff.state')),
      update: os.notes.update.handler(notesCommand('notes.note.update')),
      setSopStatus: os.notes.setSopStatus.handler(notesCommand('notes.note.set_sop_status')),
      versions: os.notes.versions.handler(notesQuery('notes.note.versions')),
      restoreVersion: os.notes.restoreVersion.handler(notesCommand('notes.note.restore_version')),
      setVisibility: os.notes.setVisibility.handler(notesCommand('notes.note.set_visibility')),
      pin: os.notes.pin.handler(notesCommand('notes.note.pin')),
      unpin: os.notes.unpin.handler(notesCommand('notes.note.unpin')),
      archive: os.notes.archive.handler(notesCommand('notes.note.archive')),
      restore: os.notes.restore.handler(notesCommand('notes.note.restore')),
      delete: os.notes.delete.handler(notesCommand('notes.note.delete')),
      linkAdd: os.notes.linkAdd.handler(notesCommand('notes.link.add')),
      linkRemove: os.notes.linkRemove.handler(notesCommand('notes.link.remove')),
      attachments: {
        list: os.notes.attachments.list.handler(notesQuery('notes.attachment.list')),
        delete: os.notes.attachments.delete.handler(notesCommand('notes.attachment.delete')),
      },
      shareLinks: {
        list: os.notes.shareLinks.list.handler(notesQuery('notes.share_link.list')),
        create: os.notes.shareLinks.create.handler(notesCommand('notes.share_link.create')),
        revoke: os.notes.shareLinks.revoke.handler(notesCommand('notes.share_link.revoke')),
      },
      wikiLinks: {
        list: os.notes.wikiLinks.list.handler(notesQuery('notes.notebook_share_link.list')),
        create: os.notes.wikiLinks.create.handler(notesCommand('notes.notebook_share_link.create')),
        revoke: os.notes.wikiLinks.revoke.handler(notesCommand('notes.notebook_share_link.revoke')),
      },
      onboardingPacks: {
        list: os.notes.onboardingPacks.list.handler(notesQuery('notes.onboarding_pack.list')),
        progress: os.notes.onboardingPacks.progress.handler(notesQuery('notes.onboarding_pack.progress')),
        myPending: os.notes.onboardingPacks.myPending.handler(notesQuery('notes.onboarding_pack.my_pending')),
        create: os.notes.onboardingPacks.create.handler(notesCommand('notes.onboarding_pack.create')),
        update: os.notes.onboardingPacks.update.handler(notesCommand('notes.onboarding_pack.update')),
        delete: os.notes.onboardingPacks.delete.handler(notesCommand('notes.onboarding_pack.delete')),
        assign: os.notes.onboardingPacks.assign.handler(notesCommand('notes.onboarding_pack.assign')),
        unassign: os.notes.onboardingPacks.unassign.handler(notesCommand('notes.onboarding_pack.unassign')),
      },
      comments: {
        list: os.notes.comments.list.handler(notesQuery('notes.comment.list')),
        create: os.notes.comments.create.handler(notesCommand('notes.comment.create')),
        update: os.notes.comments.update.handler(notesCommand('notes.comment.update')),
        resolve: os.notes.comments.resolve.handler(notesCommand('notes.comment.resolve')),
        delete: os.notes.comments.delete.handler(notesCommand('notes.comment.delete')),
      },
      sop: {
        acknowledge: os.notes.sop.acknowledge.handler(notesCommand('notes.sop.acknowledge')),
        ackSummary: os.notes.sop.ackSummary.handler(notesQuery('notes.sop.ack_summary')),
        governanceList: os.notes.sop.governanceList.handler(notesQuery('notes.sop.governance_list')),
      },
      notebooks: {
        list: os.notes.notebooks.list.handler(notesQuery('notes.notebook.list')),
        create: os.notes.notebooks.create.handler(notesCommand('notes.notebook.create')),
        update: os.notes.notebooks.update.handler(notesCommand('notes.notebook.update')),
        delete: os.notes.notebooks.delete.handler(notesCommand('notes.notebook.delete')),
      },
      privateCounts: os.notes.privateCounts.handler(notesQuery('notes.private_counts')),
      exportMine: os.notes.exportMine.handler(notesQuery('notes.mine.export')),
      vyStatus: os.notes.vyStatus.handler(({ context }) =>
        inNotes(context, (orgId, actor) => notesVyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor)),
      ),
      summarize: os.notes.summarize.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesSummarize({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteSummaryBudget }, orgId, actor, input),
        ),
      ),
      suggestTodos: os.notes.suggestTodos.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesSuggestTodos({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteSuggestBudget }, orgId, actor, input),
        ),
      ),
      todoPlan: os.notes.todoPlan.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesTodoPlan({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteTodoPlanBudget }, orgId, actor, input),
        ),
      ),
      organize: os.notes.organize.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesOrganize({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteOrganizeBudget }, orgId, actor, input),
        ),
      ),
      transformSelection: os.notes.transformSelection.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesTransformSelection({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteOrganizeBudget }, orgId, actor, input),
        ),
      ),
      knowledgeQa: os.notes.knowledgeQa.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesKnowledgeQa({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteKnowledgeQaBudget }, orgId, actor, input),
        ),
      ),
      standardizeSop: os.notes.standardizeSop.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesStandardizeSop({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteOrganizeBudget }, orgId, actor, input),
        ),
      ),
      auditWiki: os.notes.auditWiki.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesAuditWiki({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteOrganizeBudget }, orgId, actor, input),
        ),
      ),
      wikiSopAudit: os.notes.wikiSopAudit.handler(({ context, input }) =>
        inNotes(context, async (orgId, actor) => {
          const source = await runtime.query<NotesWikiSopAuditInputs>(
            'notes.vy.wiki_sop_audit_inputs',
            input.notebookId !== undefined ? { notebookId: input.notebookId } : {},
            { actor, orgId },
          );
          return prepareNotesWikiSopAudit(
            notesWikiSopAuditCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
            { meter: aiMeter ? aiMeter(actor) : null },
          );
        }),
      ),
      dailyReview: os.notes.dailyReview.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesDailyReview({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteTodoPlanBudget }, orgId, actor, input),
        ),
      ),
      weeklyFocusPlan: os.notes.weeklyFocusPlan.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesWeeklyFocusPlan({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteTodoPlanBudget }, orgId, actor, input),
        ),
      ),
      proposeFromTranscriptStatus: os.notes.proposeFromTranscriptStatus.handler(({ context }) =>
        inNotes(context, (orgId, actor) => notesVyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor)),
      ),
      proposeFromTranscript: os.notes.proposeFromTranscript.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) =>
          runNotesProposeFromTranscript({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteTranscriptBudget }, orgId, actor, input),
        ),
      ),
      vyResults: os.notes.vyResults.handler(({ context, input }) =>
        inNotes(context, (orgId, actor) => readNotesVyResults({ runtime }, orgId, actor, input.noteId)),
      ),
      acceptSummary: os.notes.acceptSummary.handler(notesCommand('notes.note.accept_summary')),
      starterTemplates: os.notes.starterTemplates.handler(notesQuery('notes.template.starters')),
      installSopPack: os.notes.installSopPack.handler(notesCommand('notes.note.install_sop_pack')),
      templates: {
        list: os.notes.templates.list.handler(notesQuery('notes.template.list')),
        create: os.notes.templates.create.handler(notesCommand('notes.template.create')),
        update: os.notes.templates.update.handler(notesCommand('notes.template.update')),
        delete: os.notes.templates.delete.handler(notesCommand('notes.template.delete')),
      },
      // A member's own to-dos (#1673).
      todos: {
        list: os.notes.todos.list.handler(notesQuery('notes.todo.list')),
        get: os.notes.todos.get.handler(notesQuery('notes.todo.get')),
        create: os.notes.todos.create.handler(notesOptionalKeyCommand('notes.todo.create')),
        quickCapture: os.notes.todos.quickCapture.handler(notesCommand('notes.todo.quick_capture')),
        acceptSuggestions: os.notes.todos.acceptSuggestions.handler(notesOptionalKeyCommand('notes.todo.accept_suggestions')),
        fromMeetingActionItem: os.notes.todos.fromMeetingActionItem.handler(({ context, input }) =>
          inNotes(context, (orgId, actor) => saveMeetingActionItemsAsTodos(runtime, orgId, actor, input)),
        ),
        update: os.notes.todos.update.handler(notesCommand('notes.todo.update')),
        complete: os.notes.todos.complete.handler(notesCommand('notes.todo.complete')),
        reopen: os.notes.todos.reopen.handler(notesCommand('notes.todo.reopen')),
        reorder: os.notes.todos.reorder.handler(notesCommand('notes.todo.reorder')),
        reschedule: os.notes.todos.reschedule.handler(notesCommand('notes.todo.reschedule')),
        timeblock: os.notes.todos.timeblock.handler(notesCommand('notes.todo.timeblock')),
        timeblockBatch: os.notes.todos.timeblockBatch.handler(notesCommand('notes.todo.timeblock_batch')),
        untimeblock: os.notes.todos.untimeblock.handler(notesCommand('notes.todo.untimeblock')),
        weekCapacity: os.notes.todos.weekCapacity.handler(notesQuery('notes.todo.week_capacity')),
        delete: os.notes.todos.delete.handler(notesCommand('notes.todo.delete')),
        restore: os.notes.todos.restore.handler(notesCommand('notes.todo.restore')),
        linkAdd: os.notes.todos.linkAdd.handler(notesCommand('notes.todo.link_add')),
        linkRemove: os.notes.todos.linkRemove.handler(notesCommand('notes.todo.link_remove')),
        handOver: os.notes.todos.handOver.handler(notesCommand('notes.todo.hand_over')),
        myWork: os.notes.todos.myWork.handler(notesQuery('notes.my_work')),
        counts: os.notes.todos.counts.handler(notesQuery('notes.todo.counts')),
        feed: {
          get: os.notes.todos.feed.get.handler(notesQuery('notes.todo_feed.get')),
          create: os.notes.todos.feed.create.handler(notesCommand('notes.todo_feed.create')),
          setIncludeTitles: os.notes.todos.feed.setIncludeTitles.handler(notesCommand('notes.todo_feed.set_include_titles')),
          revoke: os.notes.todos.feed.revoke.handler(notesCommand('notes.todo_feed.revoke')),
        },
        lists: {
          list: os.notes.todos.lists.list.handler(notesQuery('notes.todo_list.list')),
          create: os.notes.todos.lists.create.handler(notesCommand('notes.todo_list.create')),
          update: os.notes.todos.lists.update.handler(notesCommand('notes.todo_list.update')),
          delete: os.notes.todos.lists.delete.handler(notesCommand('notes.todo_list.delete')),
        },
        filters: {
          list: os.notes.todos.filters.list.handler(notesQuery('notes.todo_filter.list')),
          create: os.notes.todos.filters.create.handler(notesCommand('notes.todo_filter.create')),
          update: os.notes.todos.filters.update.handler(notesCommand('notes.todo_filter.update')),
          delete: os.notes.todos.filters.delete.handler(notesCommand('notes.todo_filter.delete')),
        },
      },
    },
    meetings: {
      list: os.meetings.list.handler(meetingsQuery('meetings.meeting.list')),
      get: os.meetings.get.handler(meetingsQuery('meetings.meeting.get')),
      extensionStatus: os.meetings.extensionStatus.handler(meetingsQuery('meetings.meeting.extension_status')),
      linkTargets: os.meetings.linkTargets.handler(meetingsQuery('meetings.meeting.link_targets')),
      recordingStopped: os.meetings.recordingStopped.handler(meetingsCommand('meetings.meeting.recording_stopped')),
      notesAppend: os.meetings.notesAppend.handler(meetingsCommand('meetings.notes.append')),
      captureHeartbeat: os.meetings.captureHeartbeat.handler(meetingsCommand('meetings.capture.heartbeat')),
      captureSuggest: os.meetings.captureSuggest.handler(meetingsQuery('meetings.capture.suggest')),
      captureDetachEvent: os.meetings.captureDetachEvent.handler(meetingsCommand('meetings.capture.detach_event')),
      recordingNow: os.meetings.recordingNow.handler(meetingsQuery('meetings.meeting.recording_now')),
      create: os.meetings.create.handler(meetingsOptionalKeyCommand('meetings.meeting.create')),
      importStart: os.meetings.importStart.handler(meetingsCommand('meetings.import.start')),
      importDiscardEmpty: os.meetings.importDiscardEmpty.handler(meetingsCommand('meetings.import.discard_empty')),
      importTranscriptFile: os.meetings.importTranscriptFile.handler(meetingsOptionalKeyCommand('meetings.import.transcript_file')),
      next: {
        status: os.meetings.next.status.handler(meetingsQuery('meetings.next.status')),
        confirm: os.meetings.next.confirm.handler(meetingsCommand('meetings.next.confirm')),
      },
      setTemplate: os.meetings.setTemplate.handler(meetingsCommand('meetings.minutes.set_template')),
      rename: os.meetings.rename.handler(meetingsCommand('meetings.meeting.rename')),
      setPlace: os.meetings.setPlace.handler(meetingsCommand('meetings.meeting.set_place')),
      delete: os.meetings.delete.handler(meetingsCommand('meetings.meeting.delete')),
      ownerDelete: os.meetings.ownerDelete.handler(meetingsCommand('meetings.meeting.owner_delete')),
      ownerList: os.meetings.ownerList.handler(meetingsCommand('meetings.meeting.owner_list')),
      // The recorder's live notes pane (L4a-2, #3110): the poll, the tick that copies a finished window and starts the next, and the two buttons.
      liveStatus: os.meetings.liveStatus.handler(meetingsQuery('meetings.live.status')),
      liveStart: os.meetings.liveStart.handler(meetingsCommand('meetings.live.start')),
      liveTick: os.meetings.liveTick.handler(meetingsCommand('meetings.live.tick')),
      liveStop: os.meetings.liveStop.handler(meetingsCommand('meetings.live.stop')),
      // Meeting bot consent, status, and one-click stop and delete (ADR-0052 L4b-5, #6083).
      bot: {
        status: os.meetings.bot.status.handler(meetingsQuery('meetings.bot.status')),
        confirmNotice: os.meetings.bot.confirmNotice.handler(meetingsCommand('meetings.bot.confirm_notice')),
        stop: os.meetings.bot.stop.handler(meetingsCommand('meetings.bot.stop')),
      },
      // The running notes, from the new lines and the previous notes only (the same stage A shape as the summary, see member-vy-ports.ts).
      liveNotes: os.meetings.liveNotes.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runLiveNotes({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
      ),
      followup: {
        draft: os.meetings.followup.draft.handler(meetingsQuery('meetings.followup.draft')),
        // Which recipients answered the sent follow-up (#6102): the recorder's, a verified reply and its Inbox thread, no text of the reply.
        replies: os.meetings.followup.replies.handler(meetingsQuery('meetings.followup.replies')),
        replyStatus: os.meetings.followup.replyStatus.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => followupReplyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        replyCheck: os.meetings.followup.replyCheck.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingFollowupReply({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
        // The wording is asked of the model outside any transaction, from the language and sender the draft read in the recorder's own one (recorder only).
        wording: os.meetings.followup.wording.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => followupWordingOf({ runtime, ai: followupAi }, orgId, actor, input)),
        ),
        noteStatus: os.meetings.followup.noteStatus.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => followupNoteStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        note: os.meetings.followup.note.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingFollowupNote({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input)),
        ),
        // A send runs once per idempotency key: a double click or a retry gets the first answer, never a second mail.
        send: os.meetings.followup.send.handler(({ context, input }) => inMeetings(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('meetings.followup.send', rest, { actor, orgId, idempotencyKey });
        })),
      },
      // Vy proposing the update of the deal a meeting is linked to (#4766): the status, the one model call (the recorder's own run and meter, counts only stored) and the recorder's confirm, which runs once
      // per idempotency key (a double click or a retry gets the first answer, never a second task).
      dealUpdate: {
        status: os.meetings.dealUpdate.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => dealUpdateStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        propose: os.meetings.dealUpdate.propose.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingDealUpdate({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input)),
        ),
        confirm: os.meetings.dealUpdate.confirm.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('meetings.deal_update.confirm', rest, { actor, orgId, idempotencyKey });
          }),
        ),
      },
      portalUpdate: {
        source: os.meetings.portalUpdate.source.handler(({ context, input }) =>
          inMeetings(context, async (orgId, actor) => {
            const source = await runtime.query<MeetingPortalUpdateSource>(
              'meetings.portal_update.source',
              { meetingId: input.meetingId },
              { actor, orgId },
            );
            return enrichMeetingPortalUpdateSource(meetingPortalUpdateCoworker, source);
          }),
        ),
        draftWithVy: os.meetings.portalUpdate.draftWithVy.handler(({ context, input }) =>
          inMeetings(context, async (orgId, actor) => {
            const source = await runtime.query<MeetingPortalUpdateSource>(
              'meetings.portal_update.source',
              { meetingId: input.meetingId },
              { actor, orgId },
            );
            const enriched = enrichMeetingPortalUpdateSource(meetingPortalUpdateCoworker, source);
            return draftMeetingPortalUpdateWithVy(
              meetingPortalUpdateCoworker,
              orgId,
              actor.userId,
              enriched,
              {
                ...(input.portalLinkId === undefined ? {} : { portalLinkId: input.portalLinkId }),
                ...(input.language === undefined ? {} : { language: input.language }),
              },
            );
          }),
        ),
      },
      // Minutes to a Slack or Teams channel (B4, #3168). The API only seals the pasted address and queues the recorder's click; the worker job (kernel-meeting-chat) opens the sealed address and posts (ADR-0025).
      chat: {
        channels: os.meetings.chat.channels.handler(meetingsQuery('meetings.chat.channels')),
        saveChannel: os.meetings.chat.saveChannel.handler(({ context, input }) => inMeetings(context, (orgId, actor) => saveMinutesChannel(minutesChat(), { orgId, orgSlug: context.orgSlug, actor }, input))),
        removeChannel: os.meetings.chat.removeChannel.handler(meetingsCommand('meetings.chat.channel_remove')),
        status: os.meetings.chat.status.handler(meetingsQuery('meetings.chat.status')),
        preview: os.meetings.chat.preview.handler(({ context, input }) =>
          inMeetings(context, async (orgId, actor) => {
            const view = await runtime.query<ChatPreview>('meetings.chat.preview', input, { actor, orgId });
            return { ...view, link: minutesLink(channels?.publicUrl ?? '', context.orgSlug, input.meetingId) };
          }),
        ),
        post: os.meetings.chat.post.handler(({ context, input }) => inMeetings(context, (orgId, actor) => postMinutesFromClick(minutesChat(), { orgId, orgSlug: context.orgSlug, actor }, input))),
      },
      links: {
        add: os.meetings.links.add.handler(meetingsCommand('meetings.link.add')),
        remove: os.meetings.links.remove.handler(meetingsCommand('meetings.link.remove')),
        list: os.meetings.links.list.handler(meetingsQuery('meetings.link.list')),
        byTarget: os.meetings.links.byTarget.handler(meetingsQuery('meetings.link.by_target')),
        projectCard: os.meetings.links.projectCard.handler(meetingsQuery('meetings.link.project_card')),
        suggest: os.meetings.links.suggest.handler(meetingsQuery('meetings.link.suggest')),
      },
      reminder: {
        overdueItems: os.meetings.reminder.overdueItems.handler(meetingsQuery('meetings.reminder.overdue_items')),
        // The wording of the greeting and the closing (#6055 step 2): the roles of the read of the items and whether Vy may be used (vy.use, the switches, the budget) first (#7502: refused or answered before a ticket is taken), then the one model call, outside any transaction.
        words: os.meetings.reminder.words.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => meetingReminderWordsOf({ runtime, ai: meetingReminderAi }, orgId, actor, input)),
        ),
      },
      payPromise: {
        check: os.meetings.payPromise.check.handler(meetingsQuery('meetings.pay_promise.check')),
        status: os.meetings.payPromise.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => meetingVyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, 'meetings.pay_promise.status', orgId, actor, input.meetingId)),
        ),
        vy: os.meetings.payPromise.vy.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingPayPromise({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
      },
      template: {
        list: os.meetings.template.list.handler(meetingsQuery('meetings.template.list')),
        create: os.meetings.template.create.handler(meetingsCommand('meetings.template.create')),
        update: os.meetings.template.update.handler(meetingsCommand('meetings.template.update')),
        archive: os.meetings.template.archive.handler(meetingsCommand('meetings.template.archive')),
      },
      glossary: {
        list: os.meetings.glossary.list.handler(meetingsQuery('meetings.glossary.list')),
        add: os.meetings.glossary.add.handler(meetingsCommand('meetings.glossary.add')),
        update: os.meetings.glossary.update.handler(meetingsCommand('meetings.glossary.update')),
        remove: os.meetings.glossary.remove.handler(meetingsCommand('meetings.glossary.remove')),
      },
      settings: {
        get: os.meetings.settings.get.handler(meetingsQuery('meetings.settings.get')),
        set: os.meetings.settings.set.handler(meetingsCommand('meetings.settings.set')),
      },
      consentPolicy: {
        get: os.meetings.consentPolicy.get.handler(meetingsQuery('meetings.consent_policy.get')),
        set: os.meetings.consentPolicy.set.handler(meetingsCommand('meetings.consent_policy.set')),
      },
      minutesDocx: {
        download: os.meetings.minutesDocx.download.handler(meetingsQuery('meetings.minutes_docx.download')),
      },
      minutesEsign: {
        get: os.meetings.minutesEsign.get.handler(meetingsQuery('meetings.minutes_esign.get')),
        set: os.meetings.minutesEsign.set.handler(meetingsCommand('meetings.minutes_esign.set')),
      },
      minutesLink: {
        switch: {
          get: os.meetings.minutesLink.switch.get.handler(meetingsQuery('meetings.minutes_link.switch.get')),
          set: os.meetings.minutesLink.switch.set.handler(meetingsCommand('meetings.minutes_link.switch.set')),
        },
        create: os.meetings.minutesLink.create.handler(meetingsCommand('meetings.minutes_link.create')),
        revoke: os.meetings.minutesLink.revoke.handler(meetingsCommand('meetings.minutes_link.revoke')),
        list: os.meetings.minutesLink.list.handler(meetingsQuery('meetings.minutes_link.list')),
        orgList: os.meetings.minutesLink.orgList.handler(meetingsQuery('meetings.minutes_link.org_list')),
      },
      minutesHr: {
        list: os.meetings.minutesHr.list.handler(meetingsQuery('meetings.minutes.hr_links')),
        attach: os.meetings.minutesHr.attach.handler(meetingsCommand('meetings.minutes.attach_hr')),
        detach: os.meetings.minutesHr.detach.handler(meetingsCommand('meetings.minutes.detach_hr')),
      },
      search: os.meetings.search.handler(meetingsQuery('meetings.search')),
      decisions: {
        list: os.meetings.decisions.list.handler(meetingsQuery('meetings.decisions.list')),
        ask: os.meetings.decisions.ask.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingDecisionsAsk({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: asks, price: aiPrice }, orgId, actor, input)),
        ),
      },
      speakingStyle: { get: os.meetings.speakingStyle.get.handler(meetingsQuery('meetings.speaking_style.get')) },
      transcript: {
        get: os.meetings.transcript.get.handler(meetingsQuery('meetings.transcript.get')),
        download: os.meetings.transcript.download.handler(meetingsQuery('meetings.transcript.download')),
        draftStore: os.meetings.transcript.draftStore.handler(meetingsCommand('meetings.transcript.draft_store')),
        attachFile: os.meetings.transcript.attachFile.handler(meetingsCommand('meetings.transcript.attach_file')),
        correct: os.meetings.transcript.correct.handler(meetingsCommand('meetings.transcript.correct')),
        mergeLines: os.meetings.transcript.mergeLines.handler(meetingsCommand('meetings.transcript.merge_lines')),
        wordMatches: os.meetings.transcript.wordMatches.handler(meetingsQuery('meetings.transcript.word_matches')),
        replaceWord: os.meetings.transcript.replaceWord.handler(meetingsOptionalKeyCommand('meetings.transcript.replace_word')),
        wordLookalikesStatus: os.meetings.transcript.wordLookalikesStatus.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => wordLookalikesStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), price: aiPrice }, orgId, actor, input.meetingId)),
        ),
        wordLookalikes: os.meetings.transcript.wordLookalikes.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingWordLookalikes({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input)),
        ),
        start: os.meetings.transcript.start.handler(meetingsCommand('meetings.transcript.start')),
        cancel: os.meetings.transcript.cancel.handler(meetingsCommand('meetings.transcript.cancel')),
        status: os.meetings.transcript.status.handler(meetingsQuery('meetings.transcript.status')),
        copyResult: os.meetings.transcript.copyResult.handler(meetingsCommand('meetings.transcript.copy_result')),
        redactCandidates: os.meetings.transcript.redactCandidates.handler(meetingsQuery('meetings.transcript.redact_candidates')),
        redact: os.meetings.transcript.redact.handler(meetingsCommand('meetings.transcript.redact')),
      },
      // A member's own webhook for the minutes they publish (A6, #3164): the secret is made and sealed here, and only the person who asked sees it, once.
      hook: {
        get: os.meetings.hook.get.handler(({ context }) =>
          inOrg(context, async (orgId, actor) => {
            const state = await runtime.query<{ switchOn: boolean; hook: MeetingHookView | null }>('meetings.hook.get', {}, { actor, orgId });
            return { ...state, sealing: Boolean(channels?.broker) && channels?.broker.id !== 'none' };
          }),
        ),
        set: os.meetings.hook.set.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            const broker = channels?.broker;
            if (!broker || broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới cài được địa chỉ nhận biên bản');
            // The command checks again; looking the name up first keeps a member from learning how the deployment resolves names for an address that is refused anyway.
            await assertWakeHostPublic(input.url, channels?.wakeResolve);
            const made = makeHookSecret(broker, orgId, actor.userId);
            const done = await runtime.execute<{ created: boolean }>('meetings.hook.set', { ...input, credential: made.credential }, { actor, orgId });
            const state = await runtime.query<{ switchOn: boolean; hook: MeetingHookView | null }>('meetings.hook.get', {}, { actor, orgId });
            if (!state.hook) throw new DomainError('MEETING_HOOK_NOT_FOUND', 404, 'Bạn chưa có địa chỉ nhận biên bản');
            // The secret goes back only when this call made the webhook; a change to an existing one leaves its secret alone and the one made here is dropped.
            return { ...state.hook, secret: done.created ? made.secret : null };
          }),
        ),
        rotateSecret: os.meetings.hook.rotateSecret.handler(({ context }) =>
          inOrg(context, async (orgId, actor) => {
            const broker = channels?.broker;
            if (!broker || broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đổi được khóa bí mật');
            const made = makeHookSecret(broker, orgId, actor.userId);
            await runtime.execute('meetings.hook.rotate_secret', { credential: made.credential }, { actor, orgId });
            const state = await runtime.query<{ switchOn: boolean; hook: MeetingHookView | null }>('meetings.hook.get', {}, { actor, orgId });
            if (!state.hook) throw new DomainError('MEETING_HOOK_NOT_FOUND', 404, 'Bạn chưa có địa chỉ nhận biên bản');
            return { ...state.hook, secret: made.secret };
          }),
        ),
        clear: os.meetings.hook.clear.handler(meetingsCommand('meetings.hook.clear')),
        test: os.meetings.hook.test.handler(meetingsCommand('meetings.hook.test')),
        switch: os.meetings.hook.switch.handler(meetingsCommand('meetings.hooks.switch.set')),
      },
      results: {
        get: os.meetings.results.get.handler(meetingsQuery('meetings.result.get')),
        saveSummary: os.meetings.results.saveSummary.handler(meetingsCommand('meetings.summary.save')),
        publish: os.meetings.results.publish.handler(meetingsCommand('meetings.result.publish')),
        copySummary: os.meetings.results.copySummary.handler(meetingsCommand('meetings.summary.copy_result')),
        review: os.meetings.results.review.handler(meetingsCommand('meetings.draft.review')),
        summaryStatus: os.meetings.results.summaryStatus.handler(meetingsQuery('meetings.summary.status')),
        // The recorder's Vy summarizing the meeting (#2580, M6 part B2): the first interactive stage A run; see meetings-summary.ts.
        summarize: os.meetings.results.summarize.handler(({ context, input }) =>
          inOrg(context, (orgId, actor) => runMeetingSummary({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
        // The recorder's rough notes and Vy's expansion of them (A5, #3163): the same run family, budget and checks as the summary; see member-vy-ports.ts.
        notesGet: os.meetings.results.notesGet.handler(meetingsQuery('meetings.notes.get')),
        notesSave: os.meetings.results.notesSave.handler(meetingsCommand('meetings.notes.save')),
        // The table of contents of a meeting (#3844).
        chaptersGet: os.meetings.results.chaptersGet.handler(meetingsQuery('meetings.chapters.get')),
        chaptersSave: os.meetings.results.chaptersSave.handler(meetingsCommand('meetings.chapters.save')),
        chaptersStatus: os.meetings.results.chaptersStatus.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => meetingVyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, 'meetings.chapters.status', orgId, actor, input.meetingId)),
        ),
        chaptersCopy: os.meetings.results.chaptersCopy.handler(meetingsCommand('meetings.chapters.copy_result')),
        chaptersRun: os.meetings.results.chaptersRun.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingChapters({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
        enhance: os.meetings.results.enhance.handler(({ context, input }) =>
          inOrg(context, (orgId, actor) => runNotesEnhance({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
        enhancePreview: os.meetings.results.enhancePreview.handler(meetingsQuery('meetings.notes.preview')),
        // Speaker names (#3502, #6565): what the recorder's Vy suggested, and the recorder's click that applies one; see modules/meetings/src/summary.ts and speaker-guess.ts.
        speakerSuggestions: os.meetings.results.speakerSuggestions.handler(meetingsQuery('meetings.speaker.suggestions')),
        nameSpeaker: os.meetings.results.nameSpeaker.handler(meetingsCommand('meetings.speaker.name')),
        speakerGuessStatus: os.meetings.results.speakerGuessStatus.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => speakerGuessStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), price: aiPrice }, orgId, actor, input.meetingId)),
        ),
        speakerGuess: os.meetings.results.speakerGuess.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingSpeakerGuess({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input)),
        ),
      },
      // The machine translation of the summary the member reads (meetings integrations E1, #3184): the member's own Vy, the answer theirs alone; see member-vy-ports.ts.
      translation: {
        status: os.meetings.translation.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => translationStatusOf({ runtime, price: aiPrice }, orgId, actor, input.meetingId, input.stage, input.to)),
        ),
        translate: os.meetings.translation.translate.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingTranslation({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: translations, price: aiPrice }, orgId, actor, input.meetingId, input.stage, input.to)),
        ),
        get: os.meetings.translation.get.handler(meetingsQuery('meetings.translation.get')),
        source: os.meetings.translation.source.handler(meetingsQuery('meetings.translation.source')),
        // The transcript (E2, #3185): the member's own Vy translates the next batch of the lines they read, in the request; the page asks again while it is open.
        transcriptStatus: os.meetings.translation.transcriptStatus.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => transcriptTranslationStatusOf({ runtime, price: aiPrice, hasModel: summaryModel !== null }, orgId, actor, input.meetingId, input.to)),
        ),
        transcriptTranslate: os.meetings.translation.transcriptTranslate.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runTranscriptTranslation({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: transcriptTranslations, price: aiPrice }, orgId, actor, input.meetingId, input.to)),
        ),
        transcriptStop: os.meetings.translation.transcriptStop.handler(meetingsCommand('meetings.translation.transcript_stop')),
        transcriptGet: os.meetings.translation.transcriptGet.handler(meetingsQuery('meetings.translation.transcript_get')),
      },
      // The second-language version of the published minutes (#4777): the recorder's reviewed text, published by their click, read by every reader; see modules/meetings/src/minutes-version.ts.
      minutesVersion: {
        get: os.meetings.minutesVersion.get.handler(meetingsQuery('meetings.minutes_version.get')),
        publish: os.meetings.minutesVersion.publish.handler(meetingsCommand('meetings.minutes_version.publish')),
        unpublish: os.meetings.minutesVersion.unpublish.handler(meetingsCommand('meetings.minutes_version.unpublish')),
      },
      // Ask across meetings (A3, #3161): the member's own Vy answers from the lines the member's own search finds, each sentence with a citation to a transcript line; nothing is stored or sent;
      // see member-vy-ports.ts.
      ask: {
        status: os.meetings.ask.status.handler(({ context }) => inMeetings(context, (orgId, actor) => askStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor))),
        ask: os.meetings.ask.ask.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingAsk({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: asks, price: aiPrice }, orgId, actor, input.question, input.meetingId, input.target, input.window)),
        ),
        // The plain list of one meeting or of one customer's meetings takes a ticket of the question's budget (plainAskLines): it makes no model call, so no AI meter stops a loop.
        lines: os.meetings.ask.lines.handler(({ context, input }) => inMeetings(context, (orgId, actor) => plainAskLines({ runtime, budget: asks }, orgId, actor, input))),
      },
      // Vy's brief before a meeting (#3543): the facts are read as the member (no model); the click has the member's own Vy write two or three sentences from them, each citing facts, and a sentence whose figure no
      // cited fact writes is refused; nothing is stored or sent. See member-vy-ports.ts.
      brief: {
        facts: os.meetings.brief.facts.handler(meetingsQuery('meetings.brief.facts')),
        status: os.meetings.brief.status.handler(({ context }) => inMeetings(context, (orgId, actor) => briefStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor))),
        write: os.meetings.brief.write.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingBrief({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingBriefs, price: aiPrice }, orgId, actor, input)),
        ),
      },
      briefDraft: {
        list: os.meetings.briefDraft.list.handler(meetingsQuery('meetings.brief_draft.list')),
        save: os.meetings.briefDraft.save.handler(meetingsCommand('meetings.brief_draft.save')),
        remove: os.meetings.briefDraft.remove.handler(meetingsCommand('meetings.brief_draft.remove')),
        putToNotes: os.meetings.briefDraft.putToNotes.handler(meetingsCommand('meetings.brief_draft.put_to_notes')),
      },
      // The recorder's Vy suggesting a title from the transcript (#3947): `status` feeds the button, `suggest` runs the recorder's own Vy once and returns up to three checked candidates to the browser; nothing
      // is stored. The pick is `rename`. See member-vy-ports.ts.
      title: {
        status: os.meetings.title.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => titleStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        suggest: os.meetings.title.suggest.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingTitle({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
      },
      // Spoken cues to Vy (#4807): the recorder's click drafts a marked action item for each cue found in the transcript, by code; see modules/meetings/src/voice-cue.ts.
      voiceCue: {
        draft: os.meetings.voiceCue.draft.handler(meetingsCommand('meetings.voice_cue.draft')),
      },
      // What each speaker committed to or decided (#3954): `status` feeds the button, `list` runs the recorder's own Vy once and returns the checked lines, grouped by speaker, to the browser; nothing is stored,
      // published or made a task. See member-vy-ports.ts.
      commitments: {
        status: os.meetings.commitments.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => meetingVyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, 'meetings.commitments.status', orgId, actor, input.meetingId)),
        ),
        list: os.meetings.commitments.list.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingCommitments({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
      },
      // Suggesting the minutes template from the meeting itself (#4772): `suggest` is code's answer (no model), `status` feeds the button of Vy's fallback and `vy` runs the recorder's own Vy once when code cannot tell; nothing
      // is stored, and the recorder accepts with `setTemplate`. See member-vy-ports.ts.
      templateSuggest: {
        suggest: os.meetings.templateSuggest.suggest.handler(meetingsQuery('meetings.template.suggest')),
        status: os.meetings.templateSuggest.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => meetingVyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, 'meetings.template_suggest.status', orgId, actor, input.meetingId)),
        ),
        vy: os.meetings.templateSuggest.vy.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingTemplateSuggest({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
      },
      // What a meeting left open (#4768): `status` feeds the button, `list` runs the recorder's own Vy once and returns the checked questions and decisions, each with the second of its line, to the browser; nothing is
      // stored, published or made a task. See member-vy-ports.ts.
      openPoints: {
        status: os.meetings.openPoints.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => meetingVyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, 'meetings.open_points.status', orgId, actor, input.meetingId)),
        ),
        list: os.meetings.openPoints.list.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingOpenPoints({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
      },
      // A decision of the draft that contradicts an earlier one of the same series (#6097): `status` feeds the card, `check` runs the recorder's own Vy once over the draft's decisions and the series' published
      // ones the recorder reads, and returns the checked conflicts (both lines as written, one line of why) to the browser; nothing is stored, sent or published, and it never blocks the publish. See member-vy-ports.ts.
      decisionConflict: {
        status: os.meetings.decisionConflict.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => meetingVyStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, 'meetings.decision_conflict.status', orgId, actor, input.meetingId)),
        ),
        check: os.meetings.decisionConflict.check.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingDecisionConflict({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
      },
      quoteCheck: {
        status: os.meetings.quoteCheck.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) =>
            quoteCheckStatusOf(
              { runtime, model: summaryModel, meter: aiMeter ?? (() => null), price: aiPrice },
              orgId,
              actor,
              input.quoteId,
              input.quoteVersion !== undefined ? { quoteVersion: input.quoteVersion } : undefined,
            ),
          ),
        ),
        check: os.meetings.quoteCheck.check.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) =>
            runMeetingQuoteCheck(
              { runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries },
              orgId,
              actor,
              input.quoteId,
              input.quoteVersion !== undefined ? { quoteVersion: input.quoteVersion } : undefined,
            ),
          ),
        ),
      },
      // "Viết thành quy trình" (#5888): `status` feeds the button, `propose` runs the recorder's own Vy once, stores the checked proposal in the run's private result and returns it, with the run's id, to the browser.
      // `save` is the recorder's second click and takes the run only: the stored proposal is read, refused if the transcript changed since, and one private note linked to the meeting is written. See member-vy-ports.ts.
      procedure: {
        status: os.meetings.procedure.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => procedureStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        propose: os.meetings.procedure.propose.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingProcedure({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
        save: os.meetings.procedure.save.handler(meetingsCommand('meetings.procedure.save')),
      },
      // Catch-up summary for a member who missed a meeting (#5130, L33): `status` returns whether Vy is available plus code-built `yourItems` (works with AI off),
      // `write` runs the reader's own Vy once over published minutes only (never transcript, draft or notes) and stores counts only.
      catchUp: {
        status: os.meetings.catchUp.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => catchUpStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        write: os.meetings.catchUp.write.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingCatchUp({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingBriefs, price: aiPrice }, orgId, actor, input.meetingId)),
        ),
      },
      // "Tóm tắt cho nhóm chat" (#8896): `status` is the button (the code-built recap, which works with AI off, and whether the caller's own Vy may be asked), `write` has the caller's own Vy word the recap
      // of the published decisions and action items (the shorter one on request), falling back to the code-built list; nothing is sent or stored (counts only).
      chatRecap: {
        status: os.meetings.chatRecap.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => chatRecapStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        write: os.meetings.chatRecap.write.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingChatRecap({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingBriefs, price: aiPrice }, orgId, actor, input)),
        ),
      },
      // "Kiểm tra trước khi chia sẻ ra ngoài" (#9049): `status` is the button (recorder only, with AI on), `write` has the recorder's own Vy point at the lines of the published minutes an outsider should probably not read,
      // as numbers and fixed categories only; an answer that breaks a rule is a failure, never "nothing found". Nothing is sent or stored (counts only).
      shareCheck: {
        status: os.meetings.shareCheck.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => shareCheckStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        write: os.meetings.shareCheck.write.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingShareCheck({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingBriefs, price: aiPrice }, orgId, actor, input)),
        ),
      },
      // Draft minutes from typed notes for an unrecorded meeting (#5129, L32): recorder-only, zero transcript segments, returns cited proposal and stores counts only.
      notesMinutes: {
        status: os.meetings.notesMinutes.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => notesMinutesStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        apply: os.meetings.notesMinutes.apply.handler(meetingsCommand('meetings.notes_minutes.apply')),
        write: os.meetings.notesMinutes.write.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingNotesMinutes({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingNotesMinutes, price: aiPrice }, orgId, actor, input.meetingId)),
        ),
      },
      // Sales call insights for a meeting linked to an open deal (#4920, L26): recorder-only foreground Vy run with cited transcript line IDs and code-computed customer talk share.
      salesInsight: {
        status: os.meetings.salesInsight.status.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => salesInsightStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        analyze: os.meetings.salesInsight.analyze.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingSalesInsight({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
      },
      // This week's decisions and what is still open, across the meetings the member reads (#3949): the facts are read as the member (no model); the click has the member's own Vy write two or three sentences from
      // them, each citing facts, and a sentence whose figure no cited fact writes is refused; nothing is stored or sent. See member-vy-ports.ts.
      digest: {
        facts: os.meetings.digest.facts.handler(meetingsQuery('meetings.digest.facts')),
        status: os.meetings.digest.status.handler(({ context }) => inMeetings(context, (orgId, actor) => digestStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor))),
        recap: os.meetings.digest.recap.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingDigest({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingDigests, price: aiPrice }, orgId, actor, input)),
        ),
      },
      // What to do first on the Open actions tab (#8899): the click has the member's own Vy pick at most five of the open rows the member reads, each with a one-line reason built from the row's own facts and checked by
      // code; with AI off, the budget spent or no pick holding up, the answer is the code-built top five. Nothing is stored or sent. See member-vy-ports.ts.
      openFocus: {
        pick: os.meetings.openFocus.pick.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingOpenFocus({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingOpenFocus, price: aiPrice }, orgId, actor, input)),
        ),
      },
      // What customers said this month (#9050): the click has the member's own Vy roll up what customers keep raising across the customer meetings the member reads in the last 30 days, at most six themes citing the
      // published minutes and checked by code; with AI off, the budget spent or no theme holding up, the answer is the code-only list of tracked words per customer meeting. Nothing is stored or sent. See member-vy-ports.ts.
      customerVoice: {
        status: os.meetings.customerVoice.status.handler(({ context }) => inMeetings(context, (orgId, actor) => customerVoiceStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor))),
        gather: os.meetings.customerVoice.gather.handler(({ context }) =>
          inMeetings(context, (orgId, actor) => runMeetingCustomerVoice({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingCustomerVoice, price: aiPrice }, orgId, actor)),
        ),
      },
      // The status of a project from its meetings (#9051): the click has the member's own Vy write, from the published minutes of the project's meetings of the last 30 days that the member reads, at most four points
      // of what was decided and four of what may be at risk, each citing the minutes and checked by code; what is still open is code's. With AI off, the budget spent or no point holding up, the answer is the code-only
      // timeline of decisions. Nothing is stored or sent. See member-vy-ports.ts.
      projectStatus: {
        status: os.meetings.projectStatus.status.handler(({ context }) => inMeetings(context, (orgId, actor) => projectStatusStatusOf({ runtime, price: aiPrice, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor))),
        write: os.meetings.projectStatus.write.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingProjectStatus({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingProjectStatus, price: aiPrice }, orgId, actor, input)),
        ),
      },
      // Who an action item belongs to, by Vy, when code found nobody (#3921, step 2): the click has the member's own Vy pick one of the people the member may give the work to from the said name, or nobody; the model
      // sees names only and nothing is stored. See member-vy-ports.ts.
      assignee: {
        status: os.meetings.assignee.status.handler(({ context }) => inMeetings(context, (orgId, actor) => assigneeStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor))),
        suggest: os.meetings.assignee.suggest.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingAssignee({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingAssignees, price: aiPrice }, orgId, actor, input)),
        ),
      },
      // The week's meeting load for an owner or an admin (#4770): per member and the series worth trimming, read by code under the caller's own row security; see modules/meetings/src/load.ts.
      load: {
        week: os.meetings.load.week.handler(meetingsQuery('meetings.load.week')),
      },
      // Keyword trackers (#4818): the org's tracked words, and the hits counted by code under the caller's own row security; see modules/meetings/src/trackers.ts.
      tracker: {
        list: os.meetings.tracker.list.handler(meetingsQuery('meetings.tracker.list')),
        add: os.meetings.tracker.add.handler(meetingsCommand('meetings.tracker.add')),
        remove: os.meetings.tracker.remove.handler(meetingsCommand('meetings.tracker.remove')),
        hits: os.meetings.tracker.hits.handler(meetingsQuery('meetings.tracker.hits')),
        week: os.meetings.tracker.week.handler(meetingsQuery('meetings.tracker.week')),
        alertGet: os.meetings.tracker.alertGet.handler(meetingsQuery('meetings.tracker.alert_get')),
        alertSet: os.meetings.tracker.alertSet.handler(meetingsCommand('meetings.tracker.alert_set')),
      },
      // Highlights on a transcript line or range (#4819): the marks of a meeting, and the caller's own add and remove, under the caller's own row security; see modules/meetings/src/highlights.ts.
      highlight: {
        list: os.meetings.highlight.list.handler(meetingsQuery('meetings.highlight.list')),
        add: os.meetings.highlight.add.handler(meetingsCommand('meetings.highlight.add')),
        remove: os.meetings.highlight.remove.handler(meetingsCommand('meetings.highlight.remove')),
      },
      // Labels on a meeting (#4955): the labels of a meeting and the recorder's add and remove (the labels of the meetings on the list come with the list, #4966), under the caller's own row security; see modules/meetings/src/labels.ts.
      label: {
        list: os.meetings.label.list.handler(meetingsQuery('meetings.label.list')),
        add: os.meetings.label.add.handler(meetingsCommand('meetings.label.add')),
        remove: os.meetings.label.remove.handler(meetingsCommand('meetings.label.remove')),
        // The recorder's Vy suggesting up to three labels (#5010): `suggestStatus` feeds the button, `suggest` runs the recorder's own Vy once over the title and the labels the recorder already reads and returns the checked
        // suggestions to the browser; nothing is stored. The pick is `add`. See member-vy-ports.ts.
        suggestStatus: os.meetings.label.suggestStatus.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => labelSuggestStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor, input.meetingId)),
        ),
        suggest: os.meetings.label.suggest.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingLabelSuggest({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: summaries }, orgId, actor, input.meetingId)),
        ),
      },
      // The Today view (#3955): the member's own agenda for today with the facts of each event's brief, read as the member in one call (no model, nothing in the background); see modules/meetings/src/today.ts.
      today: {
        facts: os.meetings.today.facts.handler(meetingsQuery('meetings.today.facts')),
      },
      // The opt-in morning notice of the day's meetings (#3955, part B): the member's own setting; see modules/meetings/src/morning.ts.
      morning: {
        get: os.meetings.morning.get.handler(meetingsQuery('meetings.morning.get')),
        set: os.meetings.morning.set.handler(meetingsCommand('meetings.morning.set')),
      },
      // The opt-in weekly notice of the week's meetings (#4967): the member's own setting; see modules/meetings/src/weekly.ts.
      weekly: {
        get: os.meetings.weekly.get.handler(meetingsQuery('meetings.weekly.get')),
        set: os.meetings.weekly.set.handler(meetingsCommand('meetings.weekly.set')),
      },
      // Read-only sample meeting shown on first use (#6178): per-member permanent dismissal state.
      sample: {
        status: os.meetings.sample.status.handler(meetingsQuery('meetings.sample.status')),
        dismiss: os.meetings.sample.dismiss.handler(meetingsCommand('meetings.sample.dismiss')),
      },
      // Agenda adherence (#3959): `agenda` is the open-item list the recorder sees before clicking (no model), `status` the button, `check` the click that has the recorder's own Vy compare the agenda with the transcript
      // and answer, per agenda line, covered with the transcript lines it cites, or not heard. Nothing is stored; see member-vy-ports.ts.
      adherence: {
        agenda: os.meetings.adherence.agenda.handler(meetingsQuery('meetings.adherence.agenda')),
        status: os.meetings.adherence.status.handler(({ context, input }) => inMeetings(context, (orgId, actor) => adherenceStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), price: aiPrice }, orgId, actor, input.meetingId))),
        check: os.meetings.adherence.check.handler(({ context, input }) =>
          inMeetings(context, (orgId, actor) => runMeetingAdherence({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: meetingAdherence, price: aiPrice }, orgId, actor, input)),
        ),
      },
      // A member's own Google Calendar meetings (B1, #3165): the member's own rows, no model; see modules/meetings/src/agenda.ts.
      agenda: {
        list: os.meetings.agenda.list.handler(meetingsQuery('meetings.agenda.list')),
        // The extension's "Sắp họp" card: the `agenda` token scope opens these two read-only procedures (auth-extension.ts lists both routes).
        next: os.meetings.agenda.next.handler(meetingsQuery('meetings.agenda.next')),
        prep: os.meetings.agenda.prep.handler(meetingsQuery('meetings.agenda.prep')),
        suggest: os.meetings.agenda.suggest.handler(meetingsQuery('meetings.agenda.suggest')),
        setReadEvents: os.meetings.agenda.setReadEvents.handler(meetingsCommand('meetings.agenda.set_read_events')),
        link: os.meetings.agenda.link.handler(meetingsCommand('meetings.agenda.link')),
      },
      series: {
        openItems: os.meetings.series.openItems.handler(meetingsQuery('meetings.series.open_items')),
        set: os.meetings.series.set.handler(meetingsCommand('meetings.series.set')),
        contextHistory: os.meetings.series.contextHistory.handler(meetingsQuery('meetings.series.context_history')),
      },
      actionItems: {
        create: os.meetings.actionItems.create.handler(meetingsCommand('meetings.action_item.create')),
        edit: os.meetings.actionItems.edit.handler(meetingsCommand('meetings.action_item.edit')),
        delete: os.meetings.actionItems.delete.handler(meetingsCommand('meetings.action_item.delete')),
        accept: os.meetings.actionItems.accept.handler(meetingsCommand('meetings.action_item.accept')),
        dismiss: os.meetings.actionItems.dismiss.handler(meetingsCommand('meetings.action_item.dismiss')),
        acceptClean: os.meetings.actionItems.acceptClean.handler(meetingsCommand('meetings.action_item.accept_clean')),
        source: os.meetings.actionItems.source.handler(meetingsQuery('meetings.action_item.source')),
        openList: os.meetings.actionItems.openList.handler(meetingsQuery('meetings.action_item.open_list')),
      },
      readers: {
        add: os.meetings.readers.add.handler(meetingsCommand('meetings.reader.add')),
        remove: os.meetings.readers.remove.handler(meetingsCommand('meetings.reader.remove')),
      },
    },
    crm: {
      pipeline: {
        stages: os.crm.pipeline.stages.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.stage.list', {}, { actor, orgId }))),
        setup: os.crm.pipeline.setup.handler(crmCommand('crm.pipeline.setup')),
        addStage: os.crm.pipeline.addStage.handler(crmCommand('crm.stage.add')),
        renameStage: os.crm.pipeline.renameStage.handler(crmCommand('crm.stage.rename')),
        reorderStages: os.crm.pipeline.reorderStages.handler(crmCommand('crm.stage.reorder')),
        removeStage: os.crm.pipeline.removeStage.handler(crmCommand('crm.stage.remove')),
        setStageProbability: os.crm.pipeline.setStageProbability.handler(crmCommand('crm.stage.set_probability')),
      },
      parties: { search: os.crm.parties.search.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.party.search', input, { actor, orgId }))) },
      deals: {
        board: os.crm.deals.board.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.board', input, { actor, orgId }))),
        list: os.crm.deals.list.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.list', input, { actor, orgId }))),
        get: os.crm.deals.get.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.get', input, { actor, orgId }))),
        byParty: os.crm.deals.byParty.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.party.deals', input, { actor, orgId }))),
        analytics: os.crm.deals.analytics.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.analytics', input, { actor, orgId }))),
        insights: os.crm.deals.insights.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            summarizePipelineInsightsWithDy(pipelineInsightsCoworker, orgId, actor.userId, input.days === undefined ? 90 : input.days, {
              readSource: () => runtime.query<DealInsightsSourceOutput>('crm.deal.insights_source', input, { actor, orgId }),
            }),
          ),
        ),
        bookings: os.crm.deals.bookings.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.bookings', input, { actor, orgId }))),
        conversations: os.crm.deals.conversations.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.conversations', input, { actor, orgId }))),
        timeline: os.crm.deals.timeline.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.timeline', input, { actor, orgId }))),
        create: os.crm.deals.create.handler(crmCommand('crm.deal.create')),
        update: os.crm.deals.update.handler(crmCommand('crm.deal.update')),
        move: os.crm.deals.move.handler(crmCommand('crm.deal.move')),
        delete: os.crm.deals.delete.handler(crmCommand('crm.deal.delete')),
        importCsv: os.crm.deals.importCsv.handler(crmCommand('crm.deal.import_csv')),
      },
      activities: {
        byParty: os.crm.activities.byParty.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.party.activity_list', input, { actor, orgId }))),
        create: os.crm.activities.create.handler(crmCommand('crm.activity.create')),
        update: os.crm.activities.update.handler(crmCommand('crm.activity.update')),
        delete: os.crm.activities.delete.handler(crmCommand('crm.activity.delete')),
      },
      // The stale-deal rule's next steps (#2381): read them, mark them done or snooze them; the rule itself runs in the worker.
      nextSteps: {
        list: os.crm.nextSteps.list.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.next_step.list', input, { actor, orgId }))),
        quietCustomers: os.crm.nextSteps.quietCustomers.handler(({ context }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.quiet_customers.list', {}, { actor, orgId })),
        ),
        dueBackCustomers: os.crm.nextSteps.dueBackCustomers.handler(({ context }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.due_back.list', {}, { actor, orgId })),
        ),
        snoozeDueBack: os.crm.nextSteps.snoozeDueBack.handler(crmCommand('crm.due_back.snooze')),
        done: os.crm.nextSteps.done.handler(crmCommand('crm.next_step.done')),
        snooze: os.crm.nextSteps.snooze.handler(crmCommand('crm.next_step.snooze')),
        draft: os.crm.nextSteps.draft.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            const queryInput =
              'nextStepId' in input
                ? { nextStepId: input.nextStepId }
                : input.reason === 'quote_viewed'
                  ? { reason: 'quote_viewed' as const, quoteId: input.quoteId }
                  : input.reason === 'customer_replied'
                    ? { reason: 'customer_replied' as const, partyId: input.partyId, conversationId: input.conversationId }
                    : {
                        reason: input.reason,
                        partyId: input.partyId,
                        ...(input.dealId !== undefined ? { dealId: input.dealId } : {}),
                      };
            const source = await runtime.query<FollowupSource>('crm.followup.source', queryInput, { actor, orgId });
            // No link is made here (#3114): the person's own crm.quotes.createLink makes it when they use the text.
            return draftCrmFollowup({ ai: followupCoworker }, orgId, actor.userId, source, input.hint);
          }),
        ),
      },
      reviewAsks: {
        list: os.crm.reviewAsks.list.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.review_asks.list', input, { actor, orgId })),
        ),
      },
      salesWeek: {
        summary: os.crm.salesWeek.summary.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.sales_week.summary', input, { actor, orgId })),
        ),
      },
      targets: {
        progress: os.crm.targets.progress.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.sales_target.progress', input, { actor, orgId })),
        ),
        upsert: os.crm.targets.upsert.handler(crmCommand('crm.sales_target.upsert')),
        delete: os.crm.targets.delete.handler(crmCommand('crm.sales_target.delete')),
      },
      dealSetting: {
        get: os.crm.dealSetting.get.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal_setting.get', {}, { actor, orgId }))),
        set: os.crm.dealSetting.set.handler(crmCommand('crm.deal_setting.set')),
      },
      quietCustomerSetting: {
        get: os.crm.quietCustomerSetting.get.handler(({ context }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.quiet_customer_setting.get', {}, { actor, orgId })),
        ),
        set: os.crm.quietCustomerSetting.set.handler(crmCommand('crm.quiet_customer_setting.set')),
      },
      dyBundles: {
        list: os.crm.dyBundles.list.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.dy_bundle.list', input, { actor, orgId }))),
        approve: os.crm.dyBundles.approve.handler(crmCommand('crm.dy_bundle.approve')),
        dismiss: os.crm.dyBundles.dismiss.handler(crmCommand('crm.dy_bundle.dismiss')),
      },
      preMeetingBriefs: {
        list: os.crm.preMeetingBriefs.list.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.pre_meeting_brief.list', input, { actor, orgId })),
        ),
        acknowledge: os.crm.preMeetingBriefs.acknowledge.handler(crmCommand('crm.pre_meeting_brief.acknowledge')),
        dismiss: os.crm.preMeetingBriefs.dismiss.handler(crmCommand('crm.pre_meeting_brief.dismiss')),
      },
      coworkerTelemetry: {
        summary: os.crm.coworkerTelemetry.summary.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.coworker_telemetry.summary', input, { actor, orgId })),
        ),
      },
      repStyle: {
        get: os.crm.repStyle.get.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.rep_style.get', {}, { actor, orgId }))),
        set: os.crm.repStyle.set.handler(crmCommand('crm.rep_style.set')),
      },
      // Quotes of a deal (#2693): reads for every role, writes for the roles that write deals; no command sends anything.
      quotes: {
        list: os.crm.quotes.list.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.quote.list', input, { actor, orgId }))),
        get: os.crm.quotes.get.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.quote.get', input, { actor, orgId }))),
        byDeal: os.crm.quotes.byDeal.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.quotes', input, { actor, orgId }))),
        defaults: os.crm.quotes.defaults.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.quote.defaults', input, { actor, orgId }))),
        report: os.crm.quotes.report.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.quote.report', input, { actor, orgId }))),
        presets: {
          list: os.crm.quotes.presets.list.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.quote_preset.list', input, { actor, orgId }))),
          create: os.crm.quotes.presets.create.handler(crmCommand('crm.quote_preset.create')),
          update: os.crm.quotes.presets.update.handler(crmCommand('crm.quote_preset.update')),
          archive: os.crm.quotes.presets.archive.handler(crmCommand('crm.quote_preset.archive')),
        },
        suggest: os.crm.quotes.suggest.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            // The published minutes of the deal's meetings the member reads join the source (#5889), asked for inside the suggestion once the model, the org's switch and the budget say yes.
            return suggestQuoteForDeal(runtime, quoteCoworker, orgId, actor, input);
          }),
        ),
        save: os.crm.quotes.save.handler(crmCommand('crm.quote.save')),
        deleteDraft: os.crm.quotes.deleteDraft.handler(crmCommand('crm.quote.delete_draft')),
        revise: os.crm.quotes.revise.handler(crmCommand('crm.quote.revise')),
        accept: os.crm.quotes.accept.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            // Attest server-rendered with-logo PDF SHA-256 outside the DB transaction for the duration of
            // this in-process Runtime.execute call (crm.quote.accept_approved rejects 'esign', so no out-of-process worker runs this).
            let releaseLogoAttestation: (() => void) | null = null;
            if (input.acceptedVia === 'esign' && input.acceptedEnvelopeId && store) {
              let document: QuoteDocumentData | null = null;
              let logoFile: QuoteDocumentData['logoFile'] = null;
              try {
                const loaded = await runtime.query<QuoteDocumentData>(
                  'crm.quote.document',
                  { quoteId: input.quoteId },
                  { actor, orgId },
                );
                logoFile = loaded.logoFile;
                document = loaded;
              } catch (error) {
                if (!(error instanceof DomainError)) {
                  throw error;
                }
                // Let runtime.execute('crm.quote.accept') return its authoritative domain/access refusal.
              }
              if (
                document &&
                document.quote.status === 'sent' &&
                !document.quote.expired &&
                document.quote.sentPdfSha256 &&
                logoFile
              ) {
                let file: { bytes: Uint8Array; contentType: string } | null;
                try {
                  file = await readLogoFile(store, logoFile);
                } catch (error) {
                  if (error instanceof BlobNotFoundError) {
                    file = null;
                    console.warn('[rpc] quote logo missing from store before eSign accept:', error.message);
                  } else if (error instanceof BlobIntegrityError) {
                    opsAlert('[rpc] ALERT evidence integrity: a stored file does not match its recorded sha256', error);
                    throw new DomainError(
                      'BLOB_INTEGRITY',
                      500,
                      'Tệp lưu trữ không khớp với bản đã ghi nhận; đã chặn tải về',
                    );
                  } else {
                    console.warn('[rpc] quote logo read failed before eSign accept:', error instanceof Error ? error.message : error);
                    throw new DomainError(
                      'QUOTE_LOGO_UNAVAILABLE',
                      503,
                      'Không thể đọc logo công ty để xác minh PDF báo giá; hãy thử lại',
                    );
                  }
                }
                const logo = file ? readLogoImage(file.bytes, file.contentType) : null;
                if (logo) {
                  const bytes = renderQuotePdf({ ...document, logo });
                  releaseLogoAttestation = attestSentQuoteLogoPdf({
                    orgId,
                    quoteId: document.quote.id,
                    logoFileId: logoFile.id,
                    logoFileSha256: logoFile.sha256,
                    pdfSha256: sha256Hex(bytes),
                  });
                }
              }
            }
            try {
              return await runtime.execute<QuoteDecided>('crm.quote.accept', input, { actor, orgId });
            } finally {
              releaseLogoAttestation?.();
            }
          }),
        ),
        decline: os.crm.quotes.decline.handler(crmCommand('crm.quote.decline')),
        setSetting: os.crm.quotes.setSetting.handler(crmCommand('crm.quote_setting.set')),
        setLogo: os.crm.quotes.setLogo.handler(crmCommand('crm.quote_setting.logo_set')),
        removeLogo: os.crm.quotes.removeLogo.handler(crmCommand('crm.quote_setting.logo_remove')),
        send: os.crm.quotes.send.handler(crmCommand('crm.quote.send')),
        createLink: os.crm.quotes.createLink.handler(crmCommand('crm.quote.create_link')),
        revokeLink: os.crm.quotes.revokeLink.handler(crmCommand('crm.quote.revoke_link')),
        liveLinks: os.crm.quotes.liveLinks.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.quote.live_links', {}, { actor, orgId }))),
        setting: os.crm.quotes.setting.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.quote_setting.get', {}, { actor, orgId }))),
      },
      salesOrders: {
        list: os.crm.salesOrders.list.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.sales_order.list', input, { actor, orgId }))),
        get: os.crm.salesOrders.get.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.sales_order.get', input, { actor, orgId }))),
        byDeal: os.crm.salesOrders.byDeal.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.deal.sales_orders', input, { actor, orgId }))),
        handoff: os.crm.salesOrders.handoff.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.sales_order.handoff', input, { actor, orgId }))),
        cancel: os.crm.salesOrders.cancel.handler(crmCommand('crm.sales_order.cancel')),
        deliver: os.crm.salesOrders.deliver.handler(crmCommand('crm.sales_order.deliver')),
        undeliver: os.crm.salesOrders.undeliver.handler(crmCommand('crm.sales_order.undeliver')),
        ghnConfig: os.crm.salesOrders.ghnConfig.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.shipping.ghn_config', {}, { actor, orgId }))),
        connectGhn: os.crm.salesOrders.connectGhn.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role !== 'owner') {
              throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới cấu hình được kết nối vận chuyển GHN');
            }
            if (!hasFreshMfa(actor)) {
              throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để cấu hình đơn vị vận chuyển GHN');
            }
            if (!channels || channels.broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            }
            let channelConnectionId: string | null = null;
            if (input.apiToken) {
              const sealed = channels.broker.seal(input.apiToken, { orgId, provider: 'shipping_ghn', externalAccountId: input.shopId });
              const connected = await runtime.execute<{ connectionId: string }>(
                'kernel.channel.connect',
                {
                  provider: 'shipping_ghn',
                  externalAccountId: input.shopId,
                  displayName: `GHN Shop ${input.shopId}`,
                  scopes: ['shipping'],
                  expiresAt: null,
                  credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
                },
                { actor, orgId },
              );
              channelConnectionId = connected.connectionId;
            } else {
              const existing = await runtime.query<{ channelConnectionId: string | null }>('crm.shipping.ghn_config', {}, { actor, orgId });
              channelConnectionId = existing.channelConnectionId;
            }
            if (!channelConnectionId) {
              throw new DomainError('VALIDATION', 422, 'Cần nhập API Token của shop GHN trong lần kết nối đầu tiên');
            }
            return runtime.execute<{ id: string; enabled: boolean }>(
              'crm.shipping.ghn_config_set',
              {
                channelConnectionId,
                shopId: input.shopId,
                enabled: input.enabled,
                ...(input.fromName !== undefined ? { fromName: input.fromName } : {}),
                ...(input.fromPhone !== undefined ? { fromPhone: input.fromPhone } : {}),
                ...(input.fromAddress !== undefined ? { fromAddress: input.fromAddress } : {}),
                ...(input.fromDistrictId !== undefined ? { fromDistrictId: input.fromDistrictId } : {}),
                ...(input.fromWardCode !== undefined ? { fromWardCode: input.fromWardCode } : {}),
                ...(input.defaultServiceTypeId !== undefined ? { defaultServiceTypeId: input.defaultServiceTypeId } : {}),
              },
              { actor, orgId },
            );
          }),
        ),
        disableGhn: os.crm.salesOrders.disableGhn.handler(crmCommand('crm.shipping.ghn_config_disable')),
        shipments: os.crm.salesOrders.shipments.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.order.shipments', input, { actor, orgId }))),
        requestShipmentQuote: os.crm.salesOrders.requestShipmentQuote.handler(crmCommand('crm.order.shipment_quote_request')),
        createShipment: os.crm.salesOrders.createShipment.handler(crmCommand('crm.order.shipment_create')),
        // Zalo ZNS order notices within the shared monthly VND cap (#8178, extends #6829).
        znsTemplates: os.crm.salesOrders.znsTemplates.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.order.zns_templates', {}, { actor, orgId }))),
        setZnsCap: os.crm.salesOrders.setZnsCap.handler(crmCommand('crm.zns.cap_set')),
        setZnsTemplate: os.crm.salesOrders.setZnsTemplate.handler(crmCommand('crm.order.zns_template_set')),
        disableZnsTemplate: os.crm.salesOrders.disableZnsTemplate.handler(crmCommand('crm.order.zns_template_disable')),
        znsPanel: os.crm.salesOrders.znsPanel.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.order.zns_panel', input, { actor, orgId }))),
        sendZnsNotice: os.crm.salesOrders.sendZnsNotice.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            try {
              return await runtime.execute('crm.order.zns_notify', input, { actor, orgId });
            } catch (error) {
              if (error instanceof DomainError && error.code === 'BOOKING_ZNS_CAP_REACHED') {
                await runtime.execute('crm.zns.cap_reached_report', {}, { actor, orgId }).catch(() => {});
              }
              throw error;
            }
          }),
        ),
        confirmPartyZnsConsent: os.crm.salesOrders.confirmPartyZnsConsent.handler(crmCommand('crm.party.confirm_zns_consent')),
        revokePartyZnsConsent: os.crm.salesOrders.revokePartyZnsConsent.handler(crmCommand('crm.party.revoke_zns_consent')),
      },
      whatsappTemplates: {
        config: os.crm.whatsappTemplates.config.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.whatsapp.config', {}, { actor, orgId }))),
        setConfig: os.crm.whatsappTemplates.setConfig.handler(crmCommand('crm.whatsapp.config_set')),
        setTemplate: os.crm.whatsappTemplates.setTemplate.handler(crmCommand('crm.whatsapp.template_set')),
        disableTemplate: os.crm.whatsappTemplates.disableTemplate.handler(crmCommand('crm.whatsapp.template_disable')),
        confirmConsent: os.crm.whatsappTemplates.confirmConsent.handler(crmCommand('crm.party.confirm_whatsapp_consent')),
        revokeConsent: os.crm.whatsappTemplates.revokeConsent.handler(crmCommand('crm.party.revoke_whatsapp_consent')),
        send: os.crm.whatsappTemplates.send.handler(crmCommand('crm.whatsapp.template_send')),
      },
      eventTypes: {
        list: os.crm.eventTypes.list.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.event_type.list', {}, { actor, orgId }))),
        create: os.crm.eventTypes.create.handler(crmCommand('crm.event_type.create')),
        update: os.crm.eventTypes.update.handler(crmCommand('crm.event_type.update')),
        setActive: os.crm.eventTypes.setActive.handler(crmCommand('crm.event_type.set_active')),
      },
      contacts: {
        list: os.crm.contacts.list.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.contact.list', input, { actor, orgId }))),
        get: os.crm.contacts.get.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.contact.get', input, { actor, orgId }))),
        conversations: os.crm.contacts.conversations.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.party.conversations', input, { actor, orgId }))),
        meetingFacts: os.crm.contacts.meetingFacts.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.contact.meeting_facts', input, { actor, orgId }))),
        meetingResearch: os.crm.contacts.meetingResearch.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            prepareMeetingResearch(meetingResearchCoworker, orgId, actor.userId, input, {
              readSource: (srcInput) => runtime.query<MeetingResearchSourceOutput>('crm.contact.meeting_research_source', srcInput, { actor, orgId }),
              recordAudit: (auditInput) => runtime.execute('crm.contact.meeting_research.audit', auditInput, { actor, orgId }).then(() => undefined),
            }),
          ),
        ),
        attention: os.crm.contacts.attention.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.party.attention', input, { actor, orgId }))),
        markAttentionSeen: os.crm.contacts.markAttentionSeen.handler(crmCommand('crm.party.attention_seen')),
        hygiene: os.crm.contacts.hygiene.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => {
            const provider = getPartyTaxLookupAdapter(runtime)?.provider;
            return runContactHygiene({
              runtime,
              mxChecker: contactMxChecker,
              orgId,
              actor,
              input,
              taxProviderActive: provider !== undefined && provider.id !== 'off',
            });
          }),
        ),
        hygieneBatch: os.crm.contacts.hygieneBatch.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.contact.hygiene_batch', input, { actor, orgId })),
        ),
        getProfile: os.crm.contacts.getProfile.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.party_profile.get', input, { actor, orgId })),
        ),
        setProfile: os.crm.contacts.setProfile.handler(crmCommand('crm.party_profile.set')),
        // The company a person may work at (#2438): the three rules read in the member's own transaction, then the model orders the names outside it, through the
        // AI meter. Nothing is stored or linked. The org's switch for AI on its customers' messages covers it too (the names of its contacts reach the model):
        // with it off the companies come in their own order and the answer says `off`.
        companySuggestions: os.crm.contacts.companySuggestions.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            const found = await runtime.query<CompanyCandidates>('crm.contact.company_candidates', input, { actor, orgId });
            const { autoDraft } = await runtime.query<ConversationAutoDraft>('kernel.conversation.auto_draft', {}, { actor, orgId });
            return suggestCompanies(autoDraft ? companyAi : { ...companyAi, reader: null }, orgId, actor.userId, found);
          }),
        ),
        profileSuggestions: os.crm.contacts.profileSuggestions.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.contact.profile_suggestions', input, { actor, orgId }))),
        profileExtract: os.crm.contacts.profileExtract.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            extractContactProfileWithDy(contactProfileCoworker, orgId, actor.userId, input, {
              readSource: (srcInput) => runtime.query<ContactProfileExtractSourceOutput>('crm.contact.profile_extract_source', srcInput, { actor, orgId }),
              recordAudit: (auditInput) => runtime.execute('crm.contact.profile_extract.audit', auditInput, { actor, orgId }).then(() => undefined),
            }),
          ),
        ),
      },
      enrichment: {
        coverage: os.crm.enrichment.coverage.handler(({ context }) =>
          inCrm(context, async (orgId, actor) => {
            const cov = await runtime.query<CrmEnrichmentCoverageOutput>('crm.enrichment.coverage', {}, { actor, orgId });
            const provider = getPartyTaxLookupAdapter(runtime)?.provider;
            return { ...cov, taxLookupEnabled: cov.taxLookupEnabled && provider !== undefined && provider.id !== 'off' };
          }),
        ),
        preview: os.crm.enrichment.preview.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runCrmEnrichmentPreview({
              runtime,
              adapter: getPartyTaxLookupAdapter(runtime),
              defaultLimiter: defaultTaxLookupLimiter,
              signatureAi: crmEnrichmentSignatureCoworker,
              orgId,
              actor,
              input,
            }),
          ),
        ),
        signatureRefine: os.crm.enrichment.signatureRefine.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runCrmEnrichmentSignatureRefinement({
              ai: crmEnrichmentSignatureCoworker,
              runtime,
              orgId,
              actor,
              input,
            }),
          ),
        ),
        hygiene: os.crm.enrichment.hygiene.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runCrmHygieneSummary({
              runtime,
              adapter: getPartyTaxLookupAdapter(runtime),
              defaultLimiter: defaultTaxLookupLimiter,
              orgId,
              actor,
              input,
            }),
          ),
        ),
        websiteProbe: os.crm.enrichment.websiteProbe.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            await runtime.query('crm.enrichment.probe_access', input.partyId ? { partyId: input.partyId } : {}, { actor, orgId });
            return companyWebsiteProbe.probe({ url: input.url, orgId, userId: actor.userId });
          }),
        ),
        apply: os.crm.enrichment.apply.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runtime.execute<CrmEnrichmentApplyOutput>('crm.enrichment.apply', { items: input.items }, { actor, orgId, idempotencyKey: input.idempotencyKey }),
          ),
        ),
        dyHint: os.crm.enrichment.dyHint.handler(({ context }) =>
          inCrm(context, (orgId, actor) =>
            prioritizeCrmEnrichmentWithDy(crmEnrichmentCoworker, orgId, actor.userId, {
              readSource: () => runtime.query<EnrichmentAiSourceOutput>('crm.enrichment.ai_source', {}, { actor, orgId }),
            }),
          ),
        ),
        connectors: {
          list: os.crm.enrichment.connectors.list.handler(({ context }) =>
            inCrm(context, async (orgId, actor): Promise<CrmEnrichmentConnectorListOutput> => {
              const res = await runtime.query<{ items: EnrichmentConnectorSummary[] }>(
                'crm.enrichment.connectors.list',
                {},
                { actor, orgId },
              );
              const sealingAvailable = Boolean(channels?.broker) && channels?.broker.id !== 'none';
              return { sealingAvailable, items: res.items };
            }),
          ),
          upsert: os.crm.enrichment.connectors.upsert.handler(({ context, input }) =>
            inCrm(context, (orgId, actor) =>
              enrichmentConnectors.upsert(
                { runtime, broker: channels?.broker ?? noCredentialBroker, orgId, actor },
                input,
              ),
            ),
          ),
          remove: os.crm.enrichment.connectors.remove.handler(({ context, input }) =>
            inCrm(context, (orgId, actor) =>
              runtime.execute<CrmEnrichmentConnectorRemoveOutput>(
                'crm.enrichment.connector.remove',
                { connectorId: input.connectorId },
                { actor, orgId },
              ),
            ),
          ),
          test: os.crm.enrichment.connectors.test.handler(({ context, input }) =>
            inCrm(context, (orgId, actor) =>
              enrichmentConnectors.test(
                { runtime, broker: channels?.broker ?? noCredentialBroker, orgId, actor },
                input.connectorId,
              ),
            ),
          ),
          lookup: os.crm.enrichment.connectors.lookup.handler(({ context, input }) =>
            inCrm(context, (orgId, actor) =>
              enrichmentConnectors.lookup(
                { runtime, broker: channels?.broker ?? noCredentialBroker, orgId, actor },
                input,
              ),
            ),
          ),
        },
        externalProposals: {
          list: os.crm.enrichment.externalProposals.list.handler(({ context, input }) =>
            inCrm(context, (orgId, actor) =>
              runtime.query<CrmEnrichmentExternalProposalListOutput>(
                'crm.enrichment.external_proposal.list',
                input,
                { actor, orgId },
              ),
            ),
          ),
          decide: os.crm.enrichment.externalProposals.decide.handler(({ context, input }) =>
            inCrm(context, (orgId, actor) =>
              runtime.execute<CrmEnrichmentExternalProposalDecideOutput>(
                'crm.enrichment.external_proposal.decide',
                {
                  proposalId: input.proposalId,
                  decision: input.decision,
                  ...(input.expectedPartyVersion !== undefined
                    ? { expectedPartyVersion: input.expectedPartyVersion }
                    : {}),
                  ...(input.confirmOverwriteVerified !== undefined
                    ? { confirmOverwriteVerified: input.confirmOverwriteVerified }
                    : {}),
                },
                {
                  actor,
                  orgId,
                  ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
                },
              ),
            ),
          ),
        },
        batchScheduleGet: os.crm.enrichment.batchScheduleGet.handler(({ context }) =>
          inCrm(context, (orgId, actor) =>
            runtime.query<EnrichmentBatchScheduleOutput>('crm.enrichment.batch_schedule.get', {}, { actor, orgId }),
          ),
        ),
        batchScheduleSet: os.crm.enrichment.batchScheduleSet.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runtime.execute<EnrichmentBatchScheduleOutput>(
              'crm.enrichment.batch_schedule.set',
              { cadence: input.cadence },
              { actor, orgId, idempotencyKey: input.idempotencyKey },
            ),
          ),
        ),
        batchRuns: os.crm.enrichment.batchRuns.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            const out = await runtime.query<EnrichmentBatchRunsListOutput>('crm.enrichment.batch_runs.list', input, { actor, orgId });
            const provider = getPartyTaxLookupAdapter(runtime)?.provider;
            return { ...out, taxLookupEnabled: out.taxLookupEnabled && provider !== undefined && provider.id !== 'off' };
          }),
        ),
        batchRunGet: os.crm.enrichment.batchRunGet.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            const out = await runtime.query<EnrichmentBatchRunGetOutput>('crm.enrichment.batch_run.get', input, { actor, orgId });
            const provider = getPartyTaxLookupAdapter(runtime)?.provider;
            return { ...out, taxLookupEnabled: out.taxLookupEnabled && provider !== undefined && provider.id !== 'off' };
          }),
        ),
        batchStart: os.crm.enrichment.batchStart.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runtime.execute<EnrichmentBatchRunSummary>(
              'crm.enrichment.batch_scan.start',
              {
                limit: input.limit,
                includeMst: input.includeMst,
                includeWebsite: input.includeWebsite,
                triggerKind: 'manual',
              },
              { actor, orgId, idempotencyKey: input.idempotencyKey },
            ),
          ),
        ),
      },
      dossier: {
        analyze: os.crm.dossier.analyze.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            analyzeCompanyDossierFromBase64({
              runtime,
              orgId,
              actor,
              input,
              taxLookupAdapter: getPartyTaxLookupAdapter(runtime),
              defaultTaxLookupLimiter,
              websiteProbe: companyWebsiteProbe,
              ai: companyDossierAi,
            }),
          ),
        ),
        list: os.crm.dossier.list.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.dossier.list', input, { actor, orgId })),
        ),
        get: os.crm.dossier.get.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) => runtime.query('crm.dossier.get', input, { actor, orgId })),
        ),
        requestResearch: os.crm.dossier.requestResearch.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runtime.execute(
              'crm.dossier.request_research',
              { dossierId: input.dossierId },
              { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
            ),
          ),
        ),
        applyToCompany: os.crm.dossier.applyToCompany.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runtime.execute(
              'crm.dossier.apply_to_company',
              {
                dossierId: input.dossierId,
                partyId: input.partyId,
                fields: input.fields,
                confirmOverwriteVerified: input.confirmOverwriteVerified,
              },
              { actor, orgId, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) },
            ),
          ),
        ),
      },
      contactImport: {
        stage: os.crm.contactImport.stage.handler(crmCommand('crm.import.stage')),
        preview: os.crm.contactImport.preview.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.import.preview', input, { actor, orgId }))),
        taxLookup: os.crm.contactImport.taxLookup.handler(({ context, input }) =>
          inCrm(context, (orgId, actor) =>
            runContactImportTaxLookup({
              runtime,
              adapter: getPartyTaxLookupAdapter(runtime),
              defaultLimiter: defaultTaxLookupLimiter,
              orgId,
              actor,
              batchId: input.batchId,
            }),
          ),
        ),
        fillTaxSuggestions: os.crm.contactImport.fillTaxSuggestions.handler(crmCommand('crm.import.fill_tax_suggestions')),
        commit: os.crm.contactImport.commit.handler(crmCommand('crm.import.commit')),
        cancel: os.crm.contactImport.cancel.handler(crmCommand('crm.import.cancel')),
      },
      bookings: {
        list: os.crm.bookings.list.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.booking.list', input, { actor, orgId }))),
        create: os.crm.bookings.create.handler(crmCommand('crm.booking.create')),
        cancel: os.crm.bookings.cancel.handler(crmCommand('crm.booking.cancel')),
        move: os.crm.bookings.move.handler(crmCommand('crm.booking.move')),
        // A booking and a deal (#3103): a person links one, or takes the link off; neither mails anyone.
        linkDeal: os.crm.bookings.linkDeal.handler(crmCommand('crm.booking.link_deal')),
        unlinkDeal: os.crm.bookings.unlinkDeal.handler(crmCommand('crm.booking.unlink_deal')),
        // Dy's brief before a booking linked to a deal (#3115): the facts in the member's own transaction (a booking and a conversation they may not read give nothing), then the model outside it.
        meetingBrief: os.crm.bookings.meetingBrief.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            const source = await runtime.query<MeetingBriefSource>('crm.booking.meeting_brief_source', { bookingId: input.bookingId }, { actor, orgId });
            return prepareMeetingBrief(meetingBriefCoworker, orgId, actor.userId, source);
          }),
        ),
        // Dy's prepared brief before a booking with a known contact (#6512): the facts in the member's own transaction (the booking, past bookings and conversations they may not read give nothing), Dy's stored
        // words with them; nothing is sent. The switch is the org's, set by an owner or an admin.
        prep: os.crm.bookings.prep.handler(({ context, input }) => inCrm(context, (orgId, actor) => runtime.query('crm.booking.prep', input, { actor, orgId }))),
        prepSettings: os.crm.bookings.prepSettings.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.booking_prep.settings', {}, { actor, orgId }))),
        setPrepSettings: os.crm.bookings.setPrepSettings.handler(crmCommand('crm.booking_prep.set_enabled')),
        // Zalo ZNS booking reminders within a monthly VND cap (#6829).
        znsConfig: os.crm.bookings.znsConfig.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.booking.zns_config', {}, { actor, orgId }))),
        setZnsConfig: os.crm.bookings.setZnsConfig.handler(crmCommand('crm.booking.zns_config_set')),
        disableZnsConfig: os.crm.bookings.disableZnsConfig.handler(crmCommand('crm.booking.zns_config_disable')),
        znsRemind: os.crm.bookings.znsRemind.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            try {
              return await runtime.execute('crm.booking.zns_remind', input, { actor, orgId });
            } catch (error) {
              if (error instanceof DomainError && error.code === 'BOOKING_ZNS_CAP_REACHED') {
                await runtime.execute('crm.zns.cap_reached_report', {}, { actor, orgId }).catch(() => {});
              }
              throw error;
            }
          }),
        ),
        confirmContact: os.crm.bookings.confirmContact.handler(crmCommand('crm.booking.confirm_contact')),
        confirmZnsConsent: os.crm.bookings.confirmZnsConsent.handler(crmCommand('crm.booking.confirm_zns_consent')),
        markNoShow: os.crm.bookings.markNoShow.handler(crmCommand('crm.booking.mark_no_show')),
        rebookInvite: os.crm.bookings.rebookInvite.handler(crmCommand('crm.booking.rebook_invite')),
        // Times to offer a client (#1440): the type's free slots, inside the days and times the client's message asks
        // for when the deployment's model can read it (a paid call, on the drafts' budget), else the next free ones.
        // Read-only: the member sends the reply. A model that fails or is off leaves the next free slots and says so.
        suggest: os.crm.bookings.suggest.handler(({ context, input }) =>
          inCrm(context, async (orgId, actor) => {
            const pick = async (windows: readonly ScheduleWindow[], includeDeal = false) => {
              const s = await runtime.query<SuggestedSlots>(
                'crm.booking.suggest_slots',
                { eventTypeId: input.eventTypeId, windows, ...(includeDeal && input.dealId ? { dealId: input.dealId } : {}) },
                { actor, orgId },
              );
              return { eventType: s.eventType, timeZone: s.timeZone, inWindows: s.inWindows, slots: s.slots, today: s.today, days: s.days, deal: s.deal };
            };
            const { today, days, deal, ...next } = await pick([], true);
            const broker = dealBookingBroker ?? channels?.broker;
            const dealTokenField = input.dealId
              ? {
                  dealToken: deal
                    ? signDealBookingToken(broker, {
                        orgId,
                        eventTypeId: next.eventType.id,
                        dealId: deal.id,
                        partyId: deal.partyId,
                      })
                    : null,
                }
              : {};
            if (!input.message) return { ai: 'skipped' as const, asksForMeeting: null, windows: [], ...next, ...dealTokenField };
            if (!bookingReader) return { ai: 'off' as const, asksForMeeting: null, windows: [], ...next, ...dealTokenField };
            const ticket = drafts.take(orgId, actor.userId);
            if (!ticket.allowed) {
              throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
                retryAfterSeconds: ticket.retryAfterSeconds,
              });
            }
            let reading: ScheduleReading;
            try {
              reading = await bookingReader.read({ message: input.message, today, days, timeZone: next.timeZone });
            } catch (error: unknown) {
              // The budget is spent (#2382): the next free slots still come, and the member is told why Vy did not read the message.
              if (error instanceof AiBudgetExhaustedError) return { ai: 'budget' as const, asksForMeeting: null, windows: [], ...next, ...dealTokenField };
              // Neither the message nor the answer is logged.
              console.error('[crm-ai] suggest failed', error instanceof Error ? error.name : typeof error);
              return { ai: 'failed' as const, asksForMeeting: null, windows: [], ...next, ...dealTokenField };
            } finally {
              ticket.release();
            }
            if (reading.windows.length === 0) return { ai: 'used' as const, asksForMeeting: reading.asksForMeeting, windows: [], ...next, ...dealTokenField };
            const { today: _t, days: _d, deal: _deal, ...picked } = await pick(reading.windows);
            return { ai: 'used' as const, asksForMeeting: reading.asksForMeeting, windows: reading.windows, ...picked, ...dealTokenField };
          }),
        ),
      },
      bookingFeed: {
        get: os.crm.bookingFeed.get.handler(({ context }) => inCrm(context, (orgId, actor) => runtime.query('crm.booking_feed.get', {}, { actor, orgId }))),
        create: os.crm.bookingFeed.create.handler(crmCommand('crm.booking_feed.create')),
        revoke: os.crm.bookingFeed.revoke.handler(crmCommand('crm.booking_feed.revoke')),
      },
    },
    social: {
      posts: {
        list: os.social.posts.list.handler(socialQuery('social.post.list')),
        get: os.social.posts.get.handler(socialQuery('social.post.get')),
        reviewDiff: os.social.posts.reviewDiff.handler(socialQuery('social.post.review_diff')),
        preReview: os.social.posts.preReview.handler(socialQuery('social.post.pre_review')),
        versions: os.social.posts.versions.handler(socialQuery('social.post.versions')),
        restoreVersion: os.social.posts.restoreVersion.handler(socialCommand('social.post.restore_version')),
        assign: os.social.posts.assign.handler(socialCommand('social.post.assign')),
        create: os.social.posts.create.handler(({ context, input }) =>
          inSocial(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('social.post.create', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        update: os.social.posts.update.handler(socialCommand('social.post.update')),
        addChannels: os.social.posts.addChannels.handler(socialCommand('social.post.add_channels')),
        submit: os.social.posts.submit.handler(socialCommand('social.post.submit')),
        repost: os.social.posts.repost.handler(socialCommand('social.post.repost')),
        // A retry with the same idempotencyKey returns the first import instead of a second set of posts.
        import: os.social.posts.import.handler(({ context, input }) =>
          inSocial(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('social.post.import', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        duplicate: os.social.posts.duplicate.handler(socialCommand('social.post.duplicate')),
        setLabels: os.social.posts.setLabels.handler(socialCommand('social.post.set_labels')),
        bulkLabels: os.social.posts.bulkLabels.handler(socialCommand('social.post.bulk_labels')),
        bulkAssign: os.social.posts.bulkAssign.handler(socialCommand('social.post.bulk_assign')),
        bulkReplacePreview: os.social.posts.bulkReplacePreview.handler(socialQuery('social.post.bulk_replace_preview')),
        bulkReplace: os.social.posts.bulkReplace.handler(socialCommand('social.post.bulk_replace')),
        bulkAddChannel: os.social.posts.bulkAddChannel.handler(socialCommand('social.post.bulk_add_channel')),
        archive: os.social.posts.archive.handler(socialCommand('social.post.archive')),
        restore: os.social.posts.restore.handler(socialCommand('social.post.restore')),
        bulkArchive: os.social.posts.bulkArchive.handler(socialCommand('social.post.bulk_archive')),
        bulkRestore: os.social.posts.bulkRestore.handler(socialCommand('social.post.bulk_restore')),
        createFromMedia: os.social.posts.createFromMedia.handler(({ context, input }) =>
          inSocial(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('social.post.create_from_media', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        comment: os.social.posts.comment.handler(socialCommand('social.post_comment.add')),
        editComment: os.social.posts.editComment.handler(socialCommand('social.post_comment.edit')),
        resolveComment: os.social.posts.resolveComment.handler(socialCommand('social.post_comment.resolve')),
        reopenComment: os.social.posts.reopenComment.handler(socialCommand('social.post_comment.reopen')),
        suggest: os.social.posts.suggest.handler(socialCommand('social.post_comment.suggest')),
        acceptSuggestion: os.social.posts.acceptSuggestion.handler(socialCommand('social.post_comment.accept')),
        skipSuggestion: os.social.posts.skipSuggestion.handler(socialCommand('social.post_comment.skip')),
        activity: os.social.posts.activity.handler(socialQuery('social.post.activity')),
        setEvergreen: os.social.posts.setEvergreen.handler(socialCommand('social.post.set_evergreen')),
        setRecurrence: os.social.posts.setRecurrence.handler(socialCommand('social.post.recurrence_set')),
        clearRecurrence: os.social.posts.clearRecurrence.handler(socialCommand('social.post.recurrence_clear')),
        setTextVariations: os.social.posts.setTextVariations.handler(socialCommand('social.post.set_text_variations')),
        aiPhotos: os.social.posts.aiPhotos.handler(({ context }) => inSocial(context, async () => ({ enabled: Boolean(socialWriter?.draftStored) }))),
        draftWithAi: os.social.posts.draftWithAi.handler(({ context, input }) =>
          inSocial(context, async (orgId, actor) => {
            // The model costs money: only those who may write posts get to call it, checked before anything else (the
            // create command checks the role again).
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role !== 'owner' && role !== 'admin' && role !== 'member') throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không soạn được bài');
            if (!socialWriter) throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
            // Photos (#1191) need a model that takes images, said before anything is read.
            const fileIds = input.fileIds ?? [];
            const draftStored = socialWriter.draftStored;
            if (fileIds.length > 0 && !draftStored) throw new DomainError('AI_VISION_OFF', 422, 'Mô hình AI của máy chủ chưa đọc được ảnh (AI_VISION)');
            if (new Set(input.connectionIds).size !== input.connectionIds.length) throw new DomainError('CHANNEL_ALREADY_IN_POST', 409, 'Mỗi kênh chỉ có một bản trong bài đăng');
            await refuseChannelsOutside(runtime, actor, orgId, input.connectionIds);
            const connections = await runtime.query<{ id: string; provider: string; displayName: string; status: string }[]>('kernel.channel.list', {}, { actor, orgId });
            const chosen = input.connectionIds.map((id) => connections.find((c) => c.id === id && c.status === 'active'));
            if (chosen.some((c) => !c)) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Có kênh không tồn tại hoặc đã ngắt kết nối');
            const channels = (chosen as { id: string; provider: string; displayName: string }[]).map((c) => writerChannel(c));
            // Each photo: an image of the org's Social library the member may use (for a limited member, not another
            // channel's own media, #1081), of a type and size the model is sent (as for alt text), checked before the
            // source page and the budget.
            const photos =
              fileIds.length > 0
                ? await runtime.query<{ fileId: string; storageKey: string; generation: string | null; sha256: string; contentType: string; sizeBytes: number }[]>('social.media.draft_images', { fileIds }, { actor, orgId })
                : [];
            for (const photo of photos) {
              if (!ALT_TEXT_IMAGE_TYPES.includes(photo.contentType)) throw new DomainError('AI_DRAFT_IMAGE_ONLY', 422, `${COWORKERS.marketing} chỉ soạn bài từ ảnh JPG, PNG hoặc WEBP, không từ video hay tệp PDF`, { fileId: photo.fileId });
              if (photo.sizeBytes > ALT_TEXT_IMAGE_MAX_BYTES) throw new DomainError('AI_DRAFT_IMAGE_TOO_LARGE', 413, `Có ảnh lớn hơn 10 MB nên ${COWORKERS.marketing} không đọc được`, { fileId: photo.fileId });
            }
            // The source page (#769) as its link preview read it (fetched by the worker through the egress guard, parsed in
            // the extract container): asked for if new, and waited for a few seconds. Before the budget: waiting for a page
            // costs no model call, and a page that cannot be read takes no slot.
            const source = input.sourceUrl ? await sourcePage(runtime, actor, orgId, input.sourceUrl) : undefined;
            // A forwarded mail (#779): its subject and text as kept with the inbound message, read in the caller's org
            // only (a mail of another org is not found). Like the page, tainted data the writer takes facts from.
            const mail = input.inboundMessageId ? await runtime.query<{ subject: string | null; text: string | null }>('kernel.inbound.text', { id: input.inboundMessageId }, { actor, orgId }) : undefined;
            if (mail && !mail.text && !mail.subject?.trim()) throw new DomainError('MAIL_EMPTY', 422, 'Thư này không có nội dung để soạn bài; hãy mô tả bài bằng lời');
            // The model call is paid: a member gets a few a minute and one at a time, an org a few more (#386).
            const ticket = drafts.take(orgId, actor.userId);
            if (!ticket.allowed) {
              throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang soạn một bài bằng AI, hãy đợi xong rồi soạn tiếp' : 'Đã soạn bằng AI nhiều bài trong phút này, hãy thử lại sau ít phút', {
                retryAfterSeconds: ticket.retryAfterSeconds,
              });
            }
            let draft: Awaited<ReturnType<SocialDrafter['draft']>>;
            try {
              const voices = input.tone ? null : await savedVoices(runtime, actor, orgId);
              const request: Omit<DraftRequest, 'images'> = {
                brief: input.brief,
                channels,
                language: input.language ?? 'vi',
                ...(input.tone ? { tone: input.tone } : {}),
                ...(voices?.org ? { voice: voices.org } : {}),
                ...(source ? { source } : {}),
                ...(mail ? { mail } : {}),
                ...(voices ? { channelVoices: Object.fromEntries(input.connectionIds.flatMap((id) => (voices.byChannel.has(id) ? [[id, voices.byChannel.get(id) as string]] : []))) } : {}),
              };
              draft =
                photos.length > 0 && draftStored
                  ? await draftStored(
                      request,
                      photos.map((p) => ({ file: { key: p.storageKey, generation: p.generation, sha256: p.sha256, sizeBytes: p.sizeBytes }, mime: p.contentType })),
                    )
                  : await socialWriter.draft(request);
            } catch (error: unknown) {
              refuseBudget(error);
              console.error('[social-ai] draft failed', error instanceof Error ? error.name : typeof error);
              // A photo that could not be read as recorded, or a failed vision call, has its own words (#1126).
              if (photos.length > 0) throw new DomainError('AI_DRAFT_VISION_FAILED', 503, `${COWORKERS.marketing} chưa đọc được ảnh để soạn bài lúc này, hãy thử lại sau`);
              throw new DomainError('AI_DRAFT_FAILED', 503, `${COWORKERS.marketing} không soạn được bài lúc này, hãy thử lại sau`);
            } finally {
              ticket.release();
            }
            if (!draft && photos.length > 0) throw new DomainError('AI_DRAFT_PHOTOS_EMPTY', 422, `${COWORKERS.marketing} không soạn được bài từ những ảnh này, hãy thêm vài dòng mô tả`);
            if (!draft) throw new DomainError('AI_DRAFT_EMPTY', 422, `${COWORKERS.marketing} không soạn được bài từ mô tả này, hãy viết rõ hơn`);
            const own = new Map(draft.variants.map((v) => [v.key, v]));
            const created = await runtime.execute<{ postId: string }>(
              'social.post.create',
              {
                body: draft.body,
                title: draft.title,
                origin: 'ai',
                ...(input.sourceUrl ? { linkUrl: input.sourceUrl } : {}),
                // The photos it was written from, in the order picked, as the post's images.
                ...(photos.length > 0 ? { media: photos.map((p) => ({ fileId: p.fileId })) } : {}),
                channels: input.connectionIds.map((connectionId) => {
                  const v = own.get(connectionId);
                  return { connectionId, ...(v?.body ? { body: v.body } : {}), ...(v?.title ? { title: v.title } : {}) };
                }),
              },
              { actor, orgId },
            );
            return { postId: created.postId };
          }),
        ),
        rewriteWithAi: os.social.posts.rewriteWithAi.handler(({ context, input }) =>
          inSocial(context, async (orgId, actor) => {
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role !== 'owner' && role !== 'admin' && role !== 'member') throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không soạn được bài');
            if (!socialWriter) throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
            let channel: WriterChannel | undefined;
            if (input.connectionId) {
              await refuseChannelsOutside(runtime, actor, orgId, [input.connectionId]);
              const connections = await runtime.query<{ id: string; provider: string; displayName: string; status: string }[]>('kernel.channel.list', {}, { actor, orgId });
              const found = connections.find((c) => c.id === input.connectionId && c.status !== 'revoked');
              if (!found) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Có kênh không tồn tại hoặc đã ngắt kết nối');
              channel = writerChannel(found);
            }
            const proofread = input.action === 'proofread';
            // The same budget as drafts: each rewrite is a paid model call (#386).
            const ticket = drafts.take(orgId, actor.userId);
            if (!ticket.allowed) {
              throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
                retryAfterSeconds: ticket.retryAfterSeconds,
              });
            }
            let result: Awaited<ReturnType<SocialDrafter['rewrite']>>;
            try {
              // A proofread keeps the member's style: no brand voice is read for it.
              const voices = proofread ? null : await savedVoices(runtime, actor, orgId);
              const voice = voices ? ((input.connectionId ? voices.byChannel.get(input.connectionId) : undefined) ?? voices.org) : null;
              result = await socialWriter.rewrite({ text: input.text, title: input.title ?? null, action: input.action, ...(channel ? { channel } : {}), ...(voice ? { voice } : {}) });
            } catch (error: unknown) {
              refuseBudget(error);
              // The check after a proofread (#1167) found a changed link, hashtag, mention, number or price, or emoji.
              if (error instanceof ProofreadChangedError) {
                throw new DomainError('AI_PROOFREAD_CHANGED', 422, `${COWORKERS.marketing} đã sửa cả liên kết, hashtag, tài khoản được nhắc (@), con số, giá hoặc emoji nên bản sửa bị bỏ; nội dung của bạn vẫn giữ nguyên`, { changed: [...error.kinds] });
              }
              console.error('[social-ai] rewrite failed', error instanceof Error ? error.name : typeof error);
              if (proofread) throw new DomainError('AI_PROOFREAD_FAILED', 503, `${COWORKERS.marketing} chưa soát được chính tả lúc này, hãy thử lại sau`);
              throw new DomainError('AI_DRAFT_FAILED', 503, `${COWORKERS.marketing} không soạn được bài lúc này, hãy thử lại sau`);
            } finally {
              ticket.release();
            }
            if (!result && proofread) throw new DomainError('AI_PROOFREAD_FAILED', 503, `${COWORKERS.marketing} chưa soát được chính tả lúc này, hãy thử lại sau`);
            if (!result) throw new DomainError('AI_REWRITE_EMPTY', 422, `${COWORKERS.marketing} không viết lại được đoạn này, hãy thử cách khác`);
            return result;
          }),
        ),
        // An alt text suggestion for one image (#817, #1121): a proposal the member keeps or edits, never saved here.
        // The image is read only when it is the org's own Social upload, a JPG, PNG or WEBP of at most 10 MB, and goes
        // only to the configured model; neither it nor the prompt is logged.
        describeImage: os.social.posts.describeImage.handler(({ context, input }) =>
          inSocial(context, async (orgId, actor) => {
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role !== 'owner' && role !== 'admin' && role !== 'member') throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không soạn được bài');
            if (!socialWriter) throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
            if (!socialWriter.describeStored) throw new DomainError('AI_VISION_OFF', 422, 'Mô hình AI của máy chủ chưa đọc được ảnh (AI_VISION)');
            const file = await runtime.query<{ storageKey: string; generation: string | null; sha256: string; contentType: string; sizeBytes: number }>('social.media.stored', { fileId: input.fileId }, { actor, orgId });
            if (!ALT_TEXT_IMAGE_TYPES.includes(file.contentType)) throw new DomainError('ALT_TEXT_IMAGE_ONLY', 422, 'Chỉ gợi ý mô tả cho ảnh');
            if (file.sizeBytes > ALT_TEXT_IMAGE_MAX_BYTES) throw new DomainError('ALT_TEXT_IMAGE_TOO_LARGE', 413, `Ảnh lớn hơn 10 MB nên ${COWORKERS.marketing} không đọc được`);
            // The post's channels, the org's own (a disconnected one of a saved post included): the suggestion keeps
            // within their strictest alt-text limit. A member limited to some channels (#1081) names only theirs (#1175),
            // checked before the budget and the model call.
            let maxChars: number | null = null;
            if (input.connectionIds && input.connectionIds.length > 0) {
              await refuseChannelsOutside(runtime, actor, orgId, input.connectionIds);
              const connections = await runtime.query<{ id: string; provider: string }[]>('kernel.channel.list', { includeRevoked: true }, { actor, orgId });
              const own = new Map(connections.map((c) => [c.id, c.provider]));
              const providers: string[] = [];
              for (const id of input.connectionIds) {
                const provider = own.get(id);
                if (provider === undefined) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Có kênh không tồn tại');
                providers.push(provider);
              }
              maxChars = strictestAltTextLimit(providers);
            }
            // The same budget as drafts: each ask is a paid model call (#386).
            const ticket = drafts.take(orgId, actor.userId);
            if (!ticket.allowed) {
              throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
                retryAfterSeconds: ticket.retryAfterSeconds,
              });
            }
            let altText: string | null;
            try {
              altText = await socialWriter.describeStored({ key: file.storageKey, generation: file.generation, sha256: file.sha256, sizeBytes: file.sizeBytes }, file.contentType, input.language, maxChars);
            } catch (error: unknown) {
              refuseBudget(error);
              console.error('[social-ai] describe failed', error instanceof Error ? error.name : typeof error);
              throw new DomainError('AI_ALT_TEXT_FAILED', 503, `${COWORKERS.marketing} chưa gợi ý được mô tả ảnh lúc này, hãy thử lại sau`);
            } finally {
              ticket.release();
            }
            if (!altText) throw new DomainError('AI_ALT_TEXT_EMPTY', 422, `${COWORKERS.marketing} không mô tả được ảnh này, bạn hãy tự viết mô tả`);
            return { altText };
          }),
        ),
        suggestHashtags: os.social.posts.suggestHashtags.handler(({ context, input }) =>
          inSocial(context, async (orgId, actor) => {
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role !== 'owner' && role !== 'admin' && role !== 'member') throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không soạn được bài');
            if (!socialWriter?.hashtags) throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
            let channel: WriterChannel | undefined;
            if (input.connectionId) {
              // A member limited to some channels (#1081) may not have another channel's name and limits go into the
              // prompt (#1175): refused before the budget and the model call.
              await refuseChannelsOutside(runtime, actor, orgId, [input.connectionId]);
              const connections = await runtime.query<{ id: string; provider: string; displayName: string; status: string }[]>('kernel.channel.list', {}, { actor, orgId });
              const found = connections.find((c) => c.id === input.connectionId && c.status !== 'revoked');
              if (!found) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Có kênh không tồn tại hoặc đã ngắt kết nối');
              channel = writerChannel(found);
            }
            // The same budget as drafts and rewrites: each ask is a paid model call (#386).
            const ticket = drafts.take(orgId, actor.userId);
            if (!ticket.allowed) {
              throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
                retryAfterSeconds: ticket.retryAfterSeconds,
              });
            }
            try {
              return { hashtags: await socialWriter.hashtags({ text: input.text, language: input.language, ...(channel ? { channel } : {}), exclude: input.exclude }) };
            } catch (error: unknown) {
              refuseBudget(error);
              console.error('[social-ai] hashtags failed', error instanceof Error ? error.name : typeof error);
              throw new DomainError('AI_DRAFT_FAILED', 503, `${COWORKERS.marketing} không soạn được bài lúc này, hãy thử lại sau`);
            } finally {
              ticket.release();
            }
          }),
        ),
        // Metered Uy label suggestions (#10318): suggests up to 3 matching existing org labels for explicit user
        // acceptance. Enforces role, kill-switch, org/channel isolation, DraftBudget, and server-side ID intersection.
        suggestLabels: os.social.posts.suggestLabels.handler(({ context, input }) =>
          inSocial(context, async (orgId, actor) => {
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role !== 'owner' && role !== 'admin' && role !== 'member') {
              throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không dùng được gợi ý nhãn AI');
            }
            if (!socialWriter?.suggestLabels) {
              throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
            }
            const loaded = await runtime.query<LabelSuggestContext>(
              'social.label.suggest_context',
              input.postId ? { postId: input.postId } : {},
              { actor, orgId },
            );
            if (loaded.aiStopped) {
              throw new DomainError('AI_STOPPED', 422, 'Tính năng AI đang tạm dừng bởi quản trị viên');
            }
            const excluded = new Set<string>([...(input.excludeIds ?? []), ...(loaded.post?.labelIds ?? [])]);
            const candidates = loaded.labels
              .filter((l) => !excluded.has(l.id))
              .map((l) => ({
                id: l.id,
                name: l.name,
                isCampaign: Boolean(l.startsOn || l.endsOn || l.utmCampaign || l.utmMedium),
                startsOn: l.startsOn,
                endsOn: l.endsOn,
                utmCampaign: l.utmCampaign,
              }));
            const resolvedTitle = loaded.post ? (loaded.post.title ?? '').trim() : (input.title ?? '').trim();
            const resolvedText = loaded.post ? loaded.post.body.trim() : (input.text ?? '').trim();
            if (candidates.length === 0 || (!resolvedTitle && !resolvedText)) {
              return { suggestions: [] };
            }
            const ticket = drafts.take(orgId, actor.userId);
            if (!ticket.allowed) {
              throw new DomainError(
                'RATE_LIMITED',
                429,
                ticket.reason === 'busy'
                  ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp'
                  : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút',
                { retryAfterSeconds: ticket.retryAfterSeconds },
              );
            }
            const allowedIds = new Set(candidates.map((c) => c.id));
            try {
              const result = await socialWriter.suggestLabels({
                title: resolvedTitle || null,
                text: resolvedText,
                candidates,
                language: input.language ?? 'vi',
              });
              const seen = new Set<string>();
              const suggestions: { labelId: string; reason: string | null }[] = [];
              for (const item of result.suggestions) {
                if (!allowedIds.has(item.labelId) || seen.has(item.labelId)) continue;
                seen.add(item.labelId);
                suggestions.push({ labelId: item.labelId, reason: item.reason ?? null });
                if (suggestions.length === 3) break;
              }
              return { suggestions };
            } catch (error: unknown) {
              refuseBudget(error);
              console.error('[social-ai] suggestLabels failed', error instanceof Error ? error.name : typeof error);
              throw new DomainError('AI_LABEL_SUGGEST_FAILED', 503, `${COWORKERS.marketing} chưa gợi ý được nhãn lúc này, hãy thử lại sau`);
            } finally {
              ticket.release();
            }
          }),
        ),
      },
      variants: {
        update: os.social.variants.update.handler(socialCommand('social.variant.update')),
        decide: os.social.variants.decide.handler(socialCommand('social.variant.decide')),
        schedule: os.social.variants.schedule.handler(socialCommand('social.variant.schedule')),
        unschedule: os.social.variants.unschedule.handler(socialCommand('social.variant.unschedule')),
        retryComment: os.social.variants.retryComment.handler(socialCommand('social.comment.retry')),
      retryThread: os.social.variants.retryThread.handler(socialCommand('social.thread.retry')),
        reschedule: os.social.variants.reschedule.handler(socialCommand('social.variant.reschedule')),
        cancel: os.social.variants.cancel.handler(socialCommand('social.variant.cancel')),
        retry: os.social.variants.retry.handler(socialCommand('social.variant.retry')),
        resolve: os.social.variants.resolve.handler(socialCommand('social.variant.resolve')),
        remove: os.social.variants.remove.handler(socialCommand('social.variant.remove')),
        editPublished: os.social.variants.editPublished.handler(socialCommand('social.variant.edit_published')),
      },
      metrics: {
        summary: os.social.metrics.summary.handler(socialQuery('social.metrics.summary')),
        forPosts: os.social.metrics.forPosts.handler(socialQuery('social.metrics.for_posts')),
        totals: os.social.metrics.totals.handler(socialQuery('social.metrics.totals')),
        external: os.social.metrics.external.handler(socialQuery('social.metrics.external')),
        insights: os.social.metrics.insights.handler(socialQuery('social.metrics.insights')),
        export: os.social.metrics.export.handler(socialCommand('social.metrics.export')),
        // An AI summary of a period (#1237): the role gate, AI configured, the channels the member may use (#1081) and
        // the budget (#386) before the one model call, in the org's voice (or the one chosen channel's). The figures are
        // the tab's own totals; a summary citing another number is refused. Nothing is saved.
        writeSummary: os.social.metrics.writeSummary.handler(({ context, input }) =>
          inSocial(context, async (orgId, actor) => {
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role !== 'owner' && role !== 'admin' && role !== 'member') throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không dùng được AI để viết tóm tắt');
            if (!socialWriter?.summary) throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
            const connectionIds = [...new Set(input.connectionIds ?? [])];
            await refuseChannelsOutside(runtime, actor, orgId, connectionIds);
            const { language, ...period } = input;
            // Reading the figures costs no model call: a period with nothing published takes no slot.
            const data = await runtime.query<PeriodSummaryData>('social.metrics.summary_figures', period, { actor, orgId });
            if (data.current.posts === 0 && data.previous.posts === 0) throw new DomainError('AI_SUMMARY_NO_DATA', 422, 'Kỳ này và kỳ trước chưa có bài nào đã đăng nên chưa có gì để tóm tắt');
            const summaryInput = periodSummaryInput(data);
            // The same budget as drafts: each summary is a paid model call (#386).
            const ticket = drafts.take(orgId, actor.userId);
            if (!ticket.allowed) {
              throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
                retryAfterSeconds: ticket.retryAfterSeconds,
              });
            }
            let text: string | null;
            try {
              const voices = await savedVoices(runtime, actor, orgId);
              const only = connectionIds.length === 1 ? connectionIds[0] : undefined;
              const voice = (only ? voices.byChannel.get(only) : undefined) ?? voices.org;
              text = await socialWriter.summary({ ...summaryInput, language: language ?? 'vi', ...(voice ? { voice } : {}) });
            } catch (error: unknown) {
              refuseBudget(error);
              // The check after the call found a number that is not one of the period's figures.
              if (error instanceof SummaryFigureError) {
                throw new DomainError('AI_SUMMARY_FIGURE_INVENTED', 422, `${COWORKERS.marketing} đã viết một con số không có trong số liệu của kỳ nên bản tóm tắt bị bỏ; hãy thử lại`, { numbers: error.numbers.length });
              }
              console.error('[social-ai] summary failed', error instanceof Error ? error.name : typeof error);
              throw new DomainError('AI_SUMMARY_FAILED', 503, `${COWORKERS.marketing} chưa viết được tóm tắt lúc này, hãy thử lại sau`);
            } finally {
              ticket.release();
            }
            if (!text) throw new DomainError('AI_SUMMARY_EMPTY', 422, `${COWORKERS.marketing} không viết được tóm tắt cho kỳ này, hãy thử lại`);
            return { text };
          }),
        ),
      },
      plan: {
        export: os.social.plan.export.handler(socialCommand('social.plan.export')),
      },
      team: {
        report: os.social.team.report.handler(socialQuery('social.team.report')),
      },
      labels: {
        list: os.social.labels.list.handler(socialQuery('social.label.list')),
        create: os.social.labels.create.handler(socialCommand('social.label.create')),
        update: os.social.labels.update.handler(socialCommand('social.label.update')),
        remove: os.social.labels.remove.handler(socialCommand('social.label.delete')),
      },
      calendarFeed: {
        get: os.social.calendarFeed.get.handler(socialQuery('social.calendar_feed.get')),
        create: os.social.calendarFeed.create.handler(socialCommand('social.calendar_feed.create')),
        revoke: os.social.calendarFeed.revoke.handler(socialCommand('social.calendar_feed.revoke')),
      },
      calendarNotes: {
        list: os.social.calendarNotes.list.handler(socialQuery('social.calendar_note.list')),
        save: os.social.calendarNotes.save.handler(socialCommand('social.calendar_note.save')),
        remove: os.social.calendarNotes.remove.handler(socialCommand('social.calendar_note.remove')),
      },
      occasionPack: {
        create: os.social.occasionPack.create.handler(socialCommand('social.occasion.pack_create')),
      },
      ideas: {
        list: os.social.ideas.list.handler(socialQuery('social.idea.list')),
        get: os.social.ideas.get.handler(socialQuery('social.idea.get')),
        create: os.social.ideas.create.handler(socialCommand('social.idea.create')),
        update: os.social.ideas.update.handler(socialCommand('social.idea.update')),
        move: os.social.ideas.move.handler(socialCommand('social.idea.move')),
        // Post ideas from a theme (#1181): the same role gate, budget and brand voice as AI drafting; nothing is saved.
        suggest: os.social.ideas.suggest.handler(({ context, input }) =>
          inSocial(context, async (orgId, actor) => {
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role !== 'owner' && role !== 'admin' && role !== 'member') throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không soạn được bài');
            if (!socialWriter?.ideas) throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
            // A channel's voice: only a channel the member may write for (#1081), and one of the org's.
            if (input.connectionId) {
              await refuseChannelsOutside(runtime, actor, orgId, [input.connectionId]);
              const connections = await runtime.query<{ id: string; status: string }[]>('kernel.channel.list', {}, { actor, orgId });
              if (!connections.some((c) => c.id === input.connectionId && c.status !== 'revoked')) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Có kênh không tồn tại hoặc đã ngắt kết nối');
            }
            // The same budget as drafts: each ask is a paid model call (#386).
            const ticket = drafts.take(orgId, actor.userId);
            if (!ticket.allowed) {
              throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
                retryAfterSeconds: ticket.retryAfterSeconds,
              });
            }
            let ideas: Awaited<ReturnType<NonNullable<SocialDrafter['ideas']>>>;
            try {
              const voices = await savedVoices(runtime, actor, orgId);
              const voice = (input.connectionId ? voices.byChannel.get(input.connectionId) : undefined) ?? voices.org;
              ideas = await socialWriter.ideas({ theme: input.theme, occasion: input.occasion ?? null, count: input.count, language: input.language ?? 'vi', ...(voice ? { voice } : {}) });
            } catch (error: unknown) {
              refuseBudget(error);
              console.error('[social-ai] ideas failed', error instanceof Error ? error.name : typeof error);
              throw new DomainError('AI_IDEAS_FAILED', 503, `${COWORKERS.marketing} chưa gợi ý được ý tưởng lúc này, hãy thử lại sau`);
            } finally {
              ticket.release();
            }
            if (ideas.length === 0) throw new DomainError('AI_IDEAS_EMPTY', 422, `${COWORKERS.marketing} không nghĩ ra ý tưởng nào từ chủ đề này, hãy viết rõ hơn`);
            return { ideas };
          }),
        ),
      },
      bio: {
        get: os.social.bio.get.handler(socialQuery('social.bio.get')),
        save: os.social.bio.save.handler(socialCommand('social.bio.save')),
      },
      feeds: {
        list: os.social.feeds.list.handler(socialQuery('social.feed.list')),
        add: os.social.feeds.add.handler(socialCommand('social.feed.add')),
        update: os.social.feeds.update.handler(socialCommand('social.feed.update')),
        remove: os.social.feeds.remove.handler(socialCommand('social.feed.remove')),
      },
      listening: {
        sources: {
          list: os.social.listening.sources.list.handler(socialQuery('social.listening.source.list')),
          create: os.social.listening.sources.create.handler(({ context, input }) =>
            inSocial(context, async (orgId, actor) => {
              const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
              if (role !== 'owner' && role !== 'admin') {
                throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới tạo được nguồn theo dõi');
              }
              if (input.kind === 'webhook') {
                const broker = channels?.broker;
                if (!broker || broker.id === 'none') {
                  throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
                }
                const sourceId = randomUUID();
                const hookKey = randomBytes(24).toString('base64url');
                const signingSecret = randomBytes(32).toString('hex');
                const sealed = broker.seal(signingSecret, {
                  orgId,
                  provider: SOCIAL_LISTENING_BINDING_PROVIDER,
                  externalAccountId: sourceId,
                });
                const created = await runtime.execute<{ source: SocialListeningSource }>(
                  'social.listening.source.create',
                  {
                    ...input,
                    id: sourceId,
                    hookKeyHash: listeningHookKeyHash(hookKey),
                    secretHint: maskSecretHint(signingSecret),
                    sealedSecret: {
                      keyId: sealed.keyId,
                      envelopeBase64: sealed.envelope.toString('base64'),
                    },
                  },
                  { actor, orgId },
                );
                return {
                  source: created.source,
                  webhookPath: `/api/social/listening/webhook/${hookKey}`,
                  signingSecret,
                };
              }
              const created = await runtime.execute<{ source: SocialListeningSource }>(
                'social.listening.source.create',
                input,
                { actor, orgId },
              );
              return {
                source: created.source,
                webhookPath: null,
                signingSecret: null,
              };
            }),
          ),
          update: os.social.listening.sources.update.handler(socialCommand('social.listening.source.update')),
          rotateSecret: os.social.listening.sources.rotateSecret.handler(({ context, input }) =>
            inSocial(context, async (orgId, actor) => {
              const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
              if (role !== 'owner' && role !== 'admin') {
                throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xoay được khóa ký');
              }
              const broker = channels?.broker;
              if (!broker || broker.id === 'none') {
                throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
              }
              const hookKey = randomBytes(24).toString('base64url');
              const signingSecret = randomBytes(32).toString('hex');
              const sealed = broker.seal(signingSecret, {
                orgId,
                provider: SOCIAL_LISTENING_BINDING_PROVIDER,
                externalAccountId: input.id,
              });
              const rotated = await runtime.execute<{ source: SocialListeningSource }>(
                'social.listening.source.rotate_secret',
                {
                  id: input.id,
                  hookKeyHash: listeningHookKeyHash(hookKey),
                  secretHint: maskSecretHint(signingSecret),
                  sealedSecret: {
                    keyId: sealed.keyId,
                    envelopeBase64: sealed.envelope.toString('base64'),
                  },
                },
                { actor, orgId },
              );
              return {
                source: rotated.source,
                webhookPath: `/api/social/listening/webhook/${hookKey}`,
                signingSecret,
              };
            }),
          ),
          remove: os.social.listening.sources.remove.handler(socialCommand('social.listening.source.remove')),
          testEvent: os.social.listening.sources.testEvent.handler(socialCommand('social.listening.source.test_event')),
          scanNow: os.social.listening.sources.scanNow.handler(socialCommand('social.listening.source.request_scan')),
        },
        items: {
          list: os.social.listening.items.list.handler(socialQuery('social.listening.item.list')),
          get: os.social.listening.items.get.handler(socialQuery('social.listening.item.get')),
          summary: os.social.listening.items.summary.handler(socialQuery('social.listening.item.summary')),
          trends: os.social.listening.items.trends.handler(socialQuery('social.listening.item.trends')),
          triage: os.social.listening.items.triage.handler(socialCommand('social.listening.item.triage')),
          triageAi: os.social.listening.items.triageAi.handler(({ context, input }) =>
            inSocial(context, async (orgId, actor) => {
              const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
              if (role !== 'owner' && role !== 'admin' && role !== 'member') {
                throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không thể chạy phân loại AI');
              }
              return runSocialListeningAiTriage({
                runtime,
                orgId,
                actor,
                itemId: input.id,
                triager: socialWriter?.triageListening ?? null,
                budget: drafts,
              });
            }),
          ),
          linkParty: os.social.listening.items.linkParty.handler(socialCommand('social.listening.item.link_party')),
          createFollowupTask: os.social.listening.items.createFollowupTask.handler(socialCommand('social.listening.item.create_followup_task')),
        },
        digest: {
          weekly: os.social.listening.digest.weekly.handler(socialQuery('social.listening.digest.weekly')),
        },
      },
      savedViews: {
        list: os.social.savedViews.list.handler(socialQuery('social.saved_view.list')),
        save: os.social.savedViews.save.handler(socialCommand('social.saved_view.save')),
        remove: os.social.savedViews.remove.handler(socialCommand('social.saved_view.delete')),
      },
      snippets: {
        list: os.social.snippets.list.handler(socialQuery('social.snippet.list')),
        create: os.social.snippets.create.handler(socialCommand('social.snippet.create')),
        update: os.social.snippets.update.handler(socialCommand('social.snippet.update')),
        remove: os.social.snippets.remove.handler(socialCommand('social.snippet.delete')),
      },
      bannedWords: {
        list: os.social.bannedWords.list.handler(socialQuery('social.banned_word.list')),
        add: os.social.bannedWords.add.handler(socialCommand('social.banned_word.add')),
        remove: os.social.bannedWords.remove.handler(socialCommand('social.banned_word.remove')),
      },
      reviewChecklist: {
        list: os.social.reviewChecklist.list.handler(socialQuery('social.review_check.list')),
        set: os.social.reviewChecklist.set.handler(socialCommand('social.review_check.set')),
      },
      channelAccess: {
        list: os.social.channelAccess.list.handler(socialQuery('social.channel_access.list')),
        mine: os.social.channelAccess.mine.handler(socialQuery('social.channel_access.mine')),
        set: os.social.channelAccess.set.handler(socialCommand('social.channel_access.set')),
      },
      goals: {
        progress: os.social.goals.progress.handler(socialQuery('social.goal.progress')),
        set: os.social.goals.set.handler(socialCommand('social.goal.set')),
        remove: os.social.goals.remove.handler(socialCommand('social.goal.remove')),
      },
      reportLinks: {
        list: os.social.reportLinks.list.handler(socialQuery('social.report_link.list')),
        live: os.social.reportLinks.live.handler(socialQuery('social.report_link.live')),
        create: os.social.reportLinks.create.handler(socialCommand('social.report_link.create')),
        revoke: os.social.reportLinks.revoke.handler(socialCommand('social.report_link.revoke')),
      },
      channelSets: {
        list: os.social.channelSets.list.handler(socialQuery('social.channel_set.list')),
        save: os.social.channelSets.save.handler(socialCommand('social.channel_set.save')),
        remove: os.social.channelSets.remove.handler(socialCommand('social.channel_set.remove')),
        setQueue: os.social.channelSets.setQueue.handler(socialCommand('social.channel_set.set_queue')),
      },
      brandVoices: {
        list: os.social.brandVoices.list.handler(socialQuery('social.brand_voice.list')),
        save: os.social.brandVoices.save.handler(socialCommand('social.brand_voice.save')),
        remove: os.social.brandVoices.remove.handler(socialCommand('social.brand_voice.remove')),
      },
      watermark: {
        get: os.social.watermark.get.handler(socialQuery('social.watermark.get')),
        save: os.social.watermark.save.handler(socialCommand('social.watermark.save')),
        remove: os.social.watermark.remove.handler(socialCommand('social.watermark.remove')),
      },
      reportBranding: {
        get: os.social.reportBranding.get.handler(socialQuery('social.report_branding.get')),
        save: os.social.reportBranding.save.handler(socialCommand('social.report_branding.save')),
        remove: os.social.reportBranding.remove.handler(socialCommand('social.report_branding.remove')),
      },
      publishing: {
        get: os.social.publishing.get.handler(socialQuery('social.publishing.hold_get')),
        hold: os.social.publishing.hold.handler(socialCommand('social.publishing.hold')),
        release: os.social.publishing.release.handler(socialCommand('social.publishing.release')),
      },
      chatAlert: {
        get: os.social.chatAlert.get.handler(socialQuery('social.chat_alert.get')),
        save: os.social.chatAlert.save.handler(({ context, input }) =>
          guard(async () => {
            const scope = await chatAlertScope(context);
            // The role first, as oauthConnector does: a member learns nothing about how the deployment is set up.
            if (scope.role !== 'owner' && scope.role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới đổi được nhóm nhận báo');
            if (!channels) throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            return saveChatAlert({ runtime, broker: channels.broker, saves: chatAlertSaves }, scope, input);
          }),
        ),
        remove: os.social.chatAlert.remove.handler(socialCommand('social.chat_alert.remove')),
        test: os.social.chatAlert.test.handler(({ context }) =>
          guard(async () => {
            return requestChatAlertTest(runtime, chatAlertTests, await chatAlertScope(context));
          }),
        ),
      },
      reportSchedules: {
        list: os.social.reportSchedules.list.handler(socialQuery('social.report_schedule.list')),
        save: os.social.reportSchedules.save.handler(socialCommand('social.report_schedule.save')),
        remove: os.social.reportSchedules.remove.handler(socialCommand('social.report_schedule.remove')),
        test: os.social.reportSchedules.test.handler(socialCommand('social.report_schedule.test')),
      },
      linkPreviews: {
        request: os.social.linkPreviews.request.handler(socialCommand('social.link_preview.request')),
        get: os.social.linkPreviews.get.handler(socialQuery('social.link_preview.get')),
      },
      channelOptions: {
        request: os.social.channelOptions.request.handler(socialCommand('social.channel_option.request')),
        get: os.social.channelOptions.get.handler(socialQuery('social.channel_option.get')),
      },
      notifications: {
        list: os.social.notifications.list.handler(socialQuery('social.notification.list')),
        read: os.social.notifications.read.handler(socialCommand('social.notification.read')),
        mute: os.social.notifications.mute.handler(socialCommand('social.notification.mute')),
        mail: os.social.notifications.mail.handler(socialCommand('social.notification.mail')),
      },
      occasions: {
        off: os.social.occasions.off.handler(socialQuery('social.occasion.off_list')),
        set: os.social.occasions.set.handler(socialCommand('social.occasion.set')),
      },
      accounts: {
        trends: os.social.accounts.trends.handler(socialQuery('social.account.trends')),
      },
      reviewInbox: os.social.reviewInbox.handler(socialQuery('social.review.inbox')),
      attentionInbox: os.social.attentionInbox.handler(socialQuery('social.attention.inbox')),
      reviewLinks: {
        list: os.social.reviewLinks.list.handler(socialQuery('social.review_link.list')),
        live: os.social.reviewLinks.live.handler(socialQuery('social.review_link.live')),
        create: os.social.reviewLinks.create.handler(socialCommand('social.review_link.create')),
        createPlan: os.social.reviewLinks.createPlan.handler(socialCommand('social.review_link.create_plan')),
        plans: os.social.reviewLinks.plans.handler(socialQuery('social.review_link.list_plans')),
        revoke: os.social.reviewLinks.revoke.handler(socialCommand('social.review_link.revoke')),
        reply: os.social.reviewLinks.reply.handler(socialCommand('social.review.reply')),
        resolve: os.social.reviewLinks.resolve.handler(socialCommand('social.review.resolve')),
        reopen: os.social.reviewLinks.reopen.handler(socialCommand('social.review.reopen')),
      },
      media: {
        list: os.social.media.list.handler(socialQuery('social.media.list')),
        usage: os.social.media.usage.handler(socialQuery('social.media.usage')),
        tags: os.social.media.tags.handler(socialQuery('social.media.tags')),
        tag: os.social.media.tag.handler(socialCommand('social.media.tag')),
        untag: os.social.media.untag.handler(socialCommand('social.media.untag')),
        archive: os.social.media.archive.handler(socialCommand('social.media.archive')),
        restore: os.social.media.restore.handler(socialCommand('social.media.restore')),
        resolve: os.social.media.resolve.handler(socialQuery('social.media.resolve')),
        fetchUrls: os.social.media.fetchUrls.handler(({ context, input }) => mediaUrlScope(context, (orgId, actor, urls) => urls.fetch(runtime, actor, orgId, input.urls))),
      },
      stockPhotos: {
        status: os.social.stockPhotos.status.handler(({ context }) => inSocial(context, async () => ({ enabled: Boolean(channels?.stockPhotos), provider: 'pexels' as const }))),
        search: os.social.stockPhotos.search.handler(({ context, input }) => stockScope(context, (_orgId, _actor, stock) => stock.search(input))),
        save: os.social.stockPhotos.save.handler(({ context, input }) => stockScope(context, (orgId, actor, stock) => stock.save(runtime, actor, orgId, input))),
      },
      policies: {
        list: os.social.policies.list.handler(socialQuery('social.channel.policies')),
        set: os.social.policies.set.handler(socialCommand('social.channel.set_policy')),
        setReminders: os.social.policies.setReminders.handler(socialCommand('social.channel.set_reminders')),
        setShortLinks: os.social.policies.setShortLinks.handler(socialCommand('social.channel.set_short_links')),
        setSignature: os.social.policies.setSignature.handler(socialCommand('social.channel.set_signature')),
        setFourEyes: os.social.policies.setFourEyes.handler(socialCommand('social.channel.set_four_eyes')),
        setClientApproval: os.social.policies.setClientApproval.handler(socialCommand('social.channel.set_client_approval')),
      },
      channels: {
        waiting: os.social.channels.waiting.handler(socialQuery('social.channel.waiting')),
        avatars: os.social.channels.avatars.handler(socialQuery('social.channel.avatars')),
        syncAvatars: os.social.channels.syncAvatars.handler(({ context, input }) =>
          inSocial(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới đồng bộ được ảnh đại diện kênh');
            const limit = avatarSyncsPerOrg.take(orgId);
            if (!limit.allowed) {
              throw new DomainError('RATE_LIMITED', 429, 'Đã đồng bộ ảnh đại diện nhiều lần trong phút này, hãy đợi một lát rồi thử lại', {
                retryAfterSeconds: limit.retryAfterSeconds,
              });
            }
            return runtime.execute('social.channel_avatars.sync_request', input, { actor, orgId });
          }),
        ),
      },
      queues: {
        get: os.social.queues.get.handler(socialQuery('social.queue.get')),
        openSlots: os.social.queues.openSlots.handler(socialQuery('social.queue.open_slots')),
        set: os.social.queues.set.handler(socialCommand('social.queue.set')),
        shuffle: os.social.queues.shuffle.handler(socialCommand('social.queue.shuffle')),
        moveToFront: os.social.queues.moveToFront.handler(socialCommand('social.queue.move_to_front')),
        followSet: os.social.queues.followSet.handler(socialCommand('social.queue.follow_set')),
      },
    },
    channels: {
      list: os.channels.list.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.channel.list', input, { actor, orgId }))),
      // The token is made and sealed here and only the envelope reaches the command. No idempotency key: every seal
      // differs, and connecting the same sandbox key again is already a reconnect of the same account.
      connectSandbox: os.channels.connectSandbox.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
          const actor = actorOf(context.user);
          // The command checks the role again; checking first keeps a member from learning how the deployment is set up.
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
          if (!channels?.sandbox) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh thử nghiệm (sandbox) chưa được bật');
          const account = sandbox.connect({ key: input.key, displayName: input.displayName });
          const sealed = channels.broker.seal(account.secret, { orgId, provider: account.provider, externalAccountId: account.externalAccountId });
          const command: ChannelConnectInput = {
            provider: account.provider,
            externalAccountId: account.externalAccountId,
            displayName: account.displayName,
            scopes: account.scopes,
            expiresAt: account.expiresAt?.toISOString() ?? null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          return runtime.execute('kernel.channel.connect', command, { actor, orgId });
        }),
      ),
      disconnect: os.channels.disconnect.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          const done = await runtime.execute<{ connectionId: string; status: 'revoked' }>('kernel.channel.disconnect', rest, { actor, orgId, idempotencyKey });
          await pruneBankFeedListedBestEffort(runtime, { actor, orgId }, done.connectionId);
          return done;
        }),
      ),
      // Telegram bot chats on or off (#3132): the connection holds the bot token already; the webhook call is a job's.
      setTelegramChats: os.channels.setTelegramChats.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          if (!channels?.telegram) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh này chưa được bật trên máy chủ');
          if (input.on && channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          return runtime.execute<{ chatState: 'off' | 'enabling' | 'on' | 'disabling' }>('kernel.channel.telegram_chat_set', input, { actor, orgId });
        }),
      ),
      // Allows a Telegram Business account's chats in, or stops them (#3191): the org's owner or admin chooses, nothing of an account is stored before.
      setTelegramBusiness: os.channels.setTelegramBusiness.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute<{ approved: boolean }>('kernel.channel.telegram_business_allow', input, { actor, orgId }))),
      // An app password is checked once by opening a session, then sealed with the account's DID and dropped; it never
      // reaches a log, an audit row or an answer.
      connectBluesky: os.channels.connectBluesky.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
          if (!channels?.bluesky) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh này chưa được bật trên máy chủ');
          if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          const failure = (error: unknown): DomainError => {
            if (error instanceof BlueskyError) {
              if (error.code === 'NotAnAppPassword') return new DomainError('BLUESKY_APP_PASSWORD', 422, 'Hãy dùng mật khẩu ứng dụng (app password) của Bluesky, không dùng mật khẩu tài khoản');
              if (error.code === 'PrivilegedAppPassword') {
                return new DomainError('BLUESKY_APP_PASSWORD_PRIVILEGED', 422, 'Mật khẩu ứng dụng này được đọc cả tin nhắn riêng; hãy tạo mật khẩu ứng dụng mới không bật quyền tin nhắn');
              }
              if (error.code === 'UnsupportedPds') return new DomainError('BLUESKY_PDS_UNSUPPORTED', 422, 'Không gọi được máy chủ lưu tài khoản Bluesky này (PDS phải là tên miền công khai, qua https)');
              if (error.status === 401 || error.status === 400) return new DomainError('BLUESKY_LOGIN_FAILED', 422, 'Bluesky không chấp nhận tên tài khoản hoặc mật khẩu ứng dụng này');
            }
            return new DomainError('OAUTH_PROVIDER_FAILED', 503, 'Nền tảng không phản hồi đúng, hãy thử lại sau');
          };
          // The format is checked first, so a typo costs no try; each try is a login on Bluesky, which limits them
          // per account (#399).
          const login = (() => {
            try {
              return blueskyLogin(input);
            } catch (error) {
              throw failure(error);
            }
          })();
          const ticket = blueskyLogins.take(orgId, context.user.userId, login.handle);
          if (!ticket.allowed) {
            throw new DomainError('RATE_LIMITED', 429, 'Đã thử kết nối Bluesky nhiều lần trong phút này, hãy đợi một lát rồi thử lại', { retryAfterSeconds: ticket.retryAfterSeconds });
          }
          const account = await connectBluesky(login, undefined, egressFetch({ timeoutMs: 15_000, maxBytes: 200_000, overLimit: 'fail' })).catch((error: unknown) => {
            throw failure(error);
          });
          const sealed = channels.broker.seal(account.secret, { orgId, provider: account.provider, externalAccountId: account.externalAccountId });
          const command: ChannelConnectInput = {
            provider: account.provider,
            externalAccountId: account.externalAccountId,
            displayName: account.displayName,
            scopes: account.scopes,
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          return runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, { actor: actorOf(context.user), orgId });
        }),
      ),
      // A bot token is checked once (the bot, the channel, the bot's right to post), then sealed with the channel's id
      // and dropped; it never reaches a log, an audit row or an answer.
      // An access token is checked once with the instance, through the egress guard (public addresses only, no
      // redirects), then sealed with the account id and dropped; it never reaches a log, an audit row or an answer.
      connectMastodon: os.channels.connectMastodon.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
          if (!channels?.mastodon) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh này chưa được bật trên máy chủ');
          if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          const failure = (error: unknown) => mastodonFailure(error instanceof ConnectorError ? error.code : undefined);
          const login = (() => {
            try {
              return mastodonLogin(input);
            } catch (error) {
              throw failure(error);
            }
          })();
          const account = await connectMastodon(login, egressFetch({ timeoutMs: 15_000, maxBytes: 200_000, overLimit: 'fail' })).catch((error: unknown) => {
            throw failure(error);
          });
          const sealed = channels.broker.seal(account.secret, { orgId, provider: account.provider, externalAccountId: account.externalAccountId });
          const command: ChannelConnectInput = {
            provider: account.provider,
            externalAccountId: account.externalAccountId,
            displayName: account.displayName,
            scopes: account.scopes,
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          return runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, { actor: actorOf(context.user), orgId });
        }),
      ),
      // An application password is checked once with the site, through the egress guard (public addresses only, no
      // redirects), then sealed with the site's id and dropped; it never reaches a log, an audit row or an answer.
      connectWordPress: os.channels.connectWordPress.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
          if (!channels?.wordpress) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh này chưa được bật trên máy chủ');
          if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          const failure = (error: unknown) => wordpressFailure(error instanceof ConnectorError ? error.code : undefined);
          const login = (() => {
            try {
              return wordpressLogin(input);
            } catch (error) {
              throw failure(error);
            }
          })();
          const account = await connectWordPress(login, egressFetch({ timeoutMs: 15_000, maxBytes: 200_000, overLimit: 'fail' })).catch((error: unknown) => {
            throw failure(error);
          });
          const sealed = channels.broker.seal(account.secret, { orgId, provider: account.provider, externalAccountId: account.externalAccountId });
          const command: ChannelConnectInput = {
            provider: account.provider,
            externalAccountId: account.externalAccountId,
            displayName: account.displayName,
            scopes: account.scopes,
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          return runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, { actor: actorOf(context.user), orgId });
        }),
      ),
      connectTelegram: os.channels.connectTelegram.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
          if (!channels?.telegram) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh này chưa được bật trên máy chủ');
          if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          const failure = (error: unknown): DomainError => {
            const known = error instanceof ConnectorError ? telegramFailure(error.code) : null;
            return known ?? new DomainError('OAUTH_PROVIDER_FAILED', 503, 'Nền tảng không phản hồi đúng, hãy thử lại sau');
          };
          const login = (() => {
            try {
              return telegramLogin(input);
            } catch (error) {
              throw failure(error);
            }
          })();
          const account = await connectTelegram(login).catch((error: unknown) => {
            throw failure(error);
          });
          const sealed = channels.broker.seal(account.secret, { orgId, provider: account.provider, externalAccountId: account.externalAccountId });
          const command: ChannelConnectInput = {
            provider: account.provider,
            externalAccountId: account.externalAccountId,
            displayName: account.displayName,
            scopes: account.scopes,
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          return runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, { actor: actorOf(context.user), orgId });
        }),
      ),
      // A WhatsApp number (#3131): the system user token is checked once against the phone number (the call is made with the token in a header, never in a URL),
      // then sealed with the phone number id and dropped; it never reaches a log, an audit row or an answer. The connection is the number, so a customer's
      // notice finds the org by the phone number id it names.
      connectWhatsApp: os.channels.connectWhatsApp.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
          if (!channels?.whatsapp) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh này chưa được bật trên máy chủ');
          if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          const failure = (error: unknown): DomainError => {
            const known = error instanceof ConnectorError ? whatsappFailure(error.code) : null;
            return known ?? new DomainError('OAUTH_PROVIDER_FAILED', 503, 'Nền tảng không phản hồi đúng, hãy thử lại sau');
          };
          const login = (() => {
            try {
              return whatsappLogin(input);
            } catch (error) {
              throw failure(error);
            }
          })();
          const account = await connectWhatsApp(login, channels.whatsapp).catch((error: unknown) => {
            throw failure(error);
          });
          const sealed = channels.broker.seal(account.secret, { orgId, provider: account.provider, externalAccountId: account.externalAccountId });
          const command: ChannelConnectInput = {
            provider: account.provider,
            externalAccountId: account.externalAccountId,
            displayName: account.displayName,
            scopes: account.scopes,
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          return runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, { actor: actorOf(context.user), orgId });
        }),
      ),
      // A webhook is checked once with Discord (an incoming webhook of a server's channel), then its token is sealed with
      // the webhook's id and dropped; it never reaches a log, an audit row or an answer.
      connectDiscord: os.channels.connectDiscord.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
          if (!channels?.discord) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh này chưa được bật trên máy chủ');
          if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          const failure = (error: unknown): DomainError => {
            const known = error instanceof ConnectorError ? discordFailure(error.code) : null;
            return known ?? new DomainError('OAUTH_PROVIDER_FAILED', 503, 'Nền tảng không phản hồi đúng, hãy thử lại sau');
          };
          const login = (() => {
            try {
              return discordLogin(input);
            } catch (error) {
              throw failure(error);
            }
          })();
          const account = await connectDiscord(login).catch((error: unknown) => {
            throw failure(error);
          });
          const sealed = channels.broker.seal(account.secret, { orgId, provider: account.provider, externalAccountId: account.externalAccountId });
          const command: ChannelConnectInput = {
            provider: account.provider,
            externalAccountId: account.externalAccountId,
            displayName: account.displayName,
            scopes: account.scopes,
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          return runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, { actor: actorOf(context.user), orgId });
        }),
      ),
      // The state and the PKCE verifier are made here; only the state's hash and the verifier reach the database.
      oauthStart: os.channels.oauthStart.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, actor, connector } = await oauthConnector(context, input.provider);
          const attempt = newOAuthAttempt(connector.pkce, input.comments ? { comments: true } : {});
          const begun = await runtime.execute<{ attemptId: string; expiresAt: string }>(
            'kernel.channel.oauth_begin',
            { provider: input.provider, stateHash: attempt.stateHash, codeVerifier: attempt.codeVerifier },
            { actor, orgId },
          );
          const authorizeUrl = connector.authorizeUrl({
            state: attempt.state,
            redirectUri: oauthRedirectUri(input.provider),
            codeChallenge: attempt.codeChallenge,
            ...(input.comments ? { comments: true } : {}),
          });
          return { authorizeUrl, state: attempt.state, expiresAt: begun.expiresAt };
        }),
      ),
      // The attempt is consumed before the code is exchanged, so a code and state work once even if the exchange
      // fails. The tokens the provider returns are sealed here and dropped; only envelopes reach the command.
      // For multi-account Social providers returning > 1 account (#9012), accounts are sealed and held server-side
      // so the user selects which ones to connect & subscribe via channels.oauthSelect.
      oauthFinish: os.channels.oauthFinish.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, actor, connector, broker } = await oauthConnector(context, input.provider);
          const { codeVerifier } = await runtime.execute<{ codeVerifier: string | null }>(
            'kernel.channel.oauth_consume',
            { provider: input.provider, stateHash: oauthStateHash(input.state) },
            { actor, orgId },
          );
          if (connector.pkce && !codeVerifier) throw new DomainError('OAUTH_STATE_INVALID', 400, 'Lượt kết nối này không hợp lệ hoặc không phải của bạn, hãy bắt đầu lại');
          // A reading connection of an ad account whose token also holds a permission to change campaigns is accepted only while the org's
          // switch for running ads is on, and only from an owner (ADR-0043, #2294): with the one Meta app that serves reading and writing,
          // the owner's own read login returns every permission they granted it, and refusing it then would stop reading for good; an admin
          // who edits the dialog to ask for more must not seal a token that can spend. The link checks the switch again.
          let spendScopesAllowed = false;
          if (isAdProviderId(input.provider) && !isAdWriteProviderId(input.provider)) {
            const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
            if (role === 'owner') spendScopesAllowed = (await runtime.query<{ writeEnabled: boolean }>('ads.write.state', {}, { actor, orgId })).writeEnabled;
          }
          const multiAccount = isOAuthMultiAccountProvider(input.provider);
          const accounts = await connector
            .exchange({
              code: input.code,
              redirectUri: oauthRedirectUri(input.provider),
              codeVerifier,
              ...(spendScopesAllowed ? { spendScopesAllowed } : {}),
              ...(oauthStateComments(input.state) ? { comments: true } : {}),
              ...(multiAccount ? { deferSubscribe: true } : {}),
            })
            .catch((error: unknown) => {
              throw connectorFailure(error);
            });
          if (accounts.length === 0) {
            throw new DomainError(
              'CHANNEL_NO_ACCOUNTS',
              422,
              isAdWriteProviderId(input.provider)
                ? 'Tài khoản đăng nhập này không có tài khoản quảng cáo nào để chạy quảng cáo'
                : isAdProviderId(input.provider)
                  ? 'Tài khoản đăng nhập này không có tài khoản quảng cáo nào để đọc báo cáo'
                  : 'Không có tài khoản nào bạn được quyền đăng bài trong lần cấp quyền này',
            );
          }
          const uniqueAccounts = multiAccount ? [...new Map(accounts.map((a) => [a.externalAccountId, a])).values()] : accounts;
          // Each account connects in its own command, so one that fails leaves the others connected: the answer says
          // which did and which did not (#375), and only a grant where none connected is an error. A grant covering
          // more accounts than a request should connect one by one is cut, and the answer says how many were left.
          const taken = uniqueAccounts.slice(0, OAUTH_MAX_ACCOUNTS_PER_GRANT);
          const skipped = uniqueAccounts.length - taken.length;
          // A write connection is made only for an account linked for reading with a read connection that is not closed:
          // nothing is sealed for accounts that are not read-ready (an account an owner or admin disconnected stays closed).
          let pickerPool = taken;
          const skippedNotReadReady: { displayName: string; code: string }[] = [];
          if (isAdWriteProviderId(input.provider)) {
            const ready = await runtime.query<string[]>(
              'ads.account.write_ready',
              { provider: input.provider, externalAccountIds: taken.map((a) => a.externalAccountId) },
              { actor, orgId },
            );
            const writeReady = new Set(ready);
            if (writeReady.size === 0) {
              throw new DomainError('ADS_WRITE_NEEDS_READ', 409, 'Hãy kết nối tài khoản quảng cáo này để đọc số liệu trước, rồi mới kết nối để chạy quảng cáo');
            }
            pickerPool = [];
            for (const account of taken) {
              if (writeReady.has(account.externalAccountId)) pickerPool.push(account);
              else skippedNotReadReady.push({ displayName: account.displayName, code: 'ADS_WRITE_NEEDS_READ' });
            }
          }
          const shouldSelect =
            multiAccount &&
            (pickerPool.length > 1 ||
              (isAdProviderId(input.provider) &&
                pickerPool.some((a) => a.hasPaymentMethod === false || a.billingWarning !== undefined)));
          if (shouldSelect) {
            let existingIds: Set<string>;
            if (isAdProviderId(input.provider)) {
              const existing = await runtime.query<string[]>(
                'ads.account.connected_ids',
                { provider: input.provider, externalAccountIds: pickerPool.map((a) => a.externalAccountId) },
                { actor, orgId },
              );
              existingIds = new Set(existing);
            } else {
              const existing = await runtime.query<ChannelConnectionView[]>('kernel.channel.list', { provider: input.provider }, { actor, orgId });
              existingIds = new Set(existing.map((c) => c.externalAccountId));
            }
            const sealedAccounts = pickerPool.map((account) => sealPendingAccount(broker, orgId, account));
            const { selectionId, expiresAt } = oauthPendingSelections.create({
              orgId,
              userId: actor.userId,
              provider: input.provider,
              accounts: sealedAccounts,
            });
            return {
              status: 'select' as const,
              selectionId,
              expiresAt,
              candidates: sealedAccounts.map((a) => ({
                externalAccountId: a.externalAccountId,
                displayName: a.displayName,
                alreadyConnected: existingIds.has(a.externalAccountId),
                ...(a.hasPaymentMethod !== undefined ? { hasPaymentMethod: a.hasPaymentMethod } : {}),
                ...(a.billingWarning ? { billingWarning: a.billingWarning } : {}),
              })),
              connections: [],
              failed: skippedNotReadReady,
              skipped,
            };
          }
          if (!isAdProviderId(input.provider)) {
            const entries = pickerPool.map((account) => ({
              command: pendingChannelConnectInput(sealPendingAccount(broker, orgId, account)),
              accountForSubscribe: () => account,
              ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
            }));
            const { connections, failed } = await connectSocialEntries(runtime, connector, orgId, actor, entries, {
              enabled: social,
              fetch: channels?.fetchChannelAvatar ?? fetchChannelAvatarDataUrl,
            });
            return { status: 'connected' as const, connections, failed, skipped };
          }
          const sealedEntries = pickerPool.map((account) => sealPendingAccount(broker, orgId, account));
          const { connections, failed } = await connectAdEntries(runtime, input.provider, orgId, actor, sealedEntries, oauthStateHash(input.state));
          return { status: 'connected' as const, connections, failed: [...skippedNotReadReady, ...failed], skipped };
        }),
      ),
      oauthSelect: os.channels.oauthSelect.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, actor, connector, broker } = await oauthConnector(context, input.provider);
          if (!isOAuthMultiAccountProvider(input.provider)) {
            throw new DomainError('OAUTH_SELECTION_INVALID', 400, 'Nhà cung cấp này không hỗ trợ chọn từng tài khoản');
          }
          const chosen = oauthPendingSelections.consume({
            selectionId: input.selectionId,
            orgId,
            userId: actor.userId,
            provider: input.provider,
            externalAccountIds: input.externalAccountIds,
          });
          if (isAdProviderId(input.provider)) {
            const { connections, failed } = await connectAdEntries(runtime, input.provider, orgId, actor, chosen, input.selectionId);
            return { connections, failed, skipped: 0 };
          }
          const entries = chosen.map((pending) => ({
            command: pendingChannelConnectInput(pending),
            accountForSubscribe: () => ({
              provider: pending.provider as ConnectorProviderId,
              externalAccountId: pending.externalAccountId,
              displayName: pending.displayName,
              scopes: pending.scopes,
              expiresAt: pending.expiresAt ? new Date(pending.expiresAt) : null,
              secret: broker.open(
                { keyId: pending.credential.keyId, envelope: Buffer.from(pending.credential.envelope, 'base64') },
                { orgId, provider: pending.provider, externalAccountId: pending.externalAccountId },
              ),
              ...(pending.grantedByHash ? { grantedByHash: pending.grantedByHash } : {}),
              ...(pending.placeId ? { placeId: pending.placeId } : {}),
            }),
            ...(pending.avatarUrl ? { avatarUrl: pending.avatarUrl } : {}),
          }));
          const { connections, failed } = await connectSocialEntries(runtime, connector, orgId, actor, entries, {
            enabled: social,
            fetch: channels?.fetchChannelAvatar ?? fetchChannelAvatarDataUrl,
          });
          return { connections, failed, skipped: 0 };
        }),
      ),
    },
    // The org's legal entities (#1278): owners and admins.
    legalEntities: {
      list: os.legalEntities.list.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.legal_entity.list', {}, { actor, orgId }))),
      create: os.legalEntities.create.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.legal_entity.create', input, { actor, orgId }))),
      update: os.legalEntities.update.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.legal_entity.update', input, { actor, orgId }))),
    },
    // The member's own calendar (#1313).
    calendar: {
      get: os.calendar.get.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.calendar.get', input, { actor, orgId }))),
      slots: os.calendar.slots.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.calendar.slots', input, { actor, orgId }))),
      saveHours: os.calendar.saveHours.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.calendar.hours.save', input, { actor, orgId }))),
      addEvent: os.calendar.addEvent.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.calendar.event.add', input, { actor, orgId }))),
      cancelEvent: os.calendar.cancelEvent.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.calendar.event.cancel', input, { actor, orgId }))),
      // Outside calendars (#2123). Providers: only those with app credentials and a credential key, so the screen shows
      // no connect button the server could not finish.
      providers: os.calendar.providers.handler(({ context }) =>
        guard(async () => {
          await resolveMembership(runtime, context.user, context.orgSlug);
          if (!channels || channels.broker.id === 'none') return [];
          return CALENDAR_OAUTH_PROVIDERS.filter((p) => channels.calendars?.[p] !== undefined);
        }),
      ),
      connections: os.calendar.connections.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.calendar.connections', {}, { actor, orgId }))),
      // The state and the PKCE verifier are made here; only the state's hash and the verifier reach the database.
      connectStart: os.calendar.connectStart.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, actor, adapter } = await calendarAdapter(context, input.provider);
          const attempt = newOAuthAttempt(adapter.pkce);
          const begun = await runtime.execute<{ attemptId: string; expiresAt: string }>(
            'kernel.calendar.oauth_begin',
            { provider: input.provider, stateHash: attempt.stateHash, codeVerifier: attempt.codeVerifier },
            { actor, orgId },
          );
          const authorizeUrl = adapter.authorizeUrl({ state: attempt.state, redirectUri: calendarRedirectUri(input.provider), codeChallenge: attempt.codeChallenge, ...(input.writeBack ? { writeBack: true } : {}), ...(input.readEvents ? { readEvents: true } : {}) });
          return { authorizeUrl, state: attempt.state, expiresAt: begun.expiresAt };
        }),
      ),
      // The attempt is consumed before the code is exchanged, so a code and state work once even if the exchange
      // fails. The tokens the provider returns are sealed here and dropped; only the envelope reaches the command.
      connectFinish: os.calendar.connectFinish.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, actor, adapter, broker } = await calendarAdapter(context, input.provider);
          const { codeVerifier } = await runtime.execute<{ codeVerifier: string | null }>(
            'kernel.calendar.oauth_consume',
            { provider: input.provider, stateHash: oauthStateHash(input.state) },
            { actor, orgId },
          );
          if (adapter.pkce && !codeVerifier) throw new DomainError('OAUTH_STATE_INVALID', 400, 'Lượt kết nối này không hợp lệ hoặc không phải của bạn, hãy bắt đầu lại');
          const account = await adapter.exchange({ code: input.code, redirectUri: calendarRedirectUri(input.provider), codeVerifier }).catch((error: unknown) => {
            throw connectorFailure(error);
          });
          const sealed = broker.seal(account.secret, calendarBinding(orgId, adapter.provider, account.externalAccount));
          const done = await runtime.execute<{ connectionId: string; reconnected: boolean }>(
            'kernel.calendar.connect',
            {
              provider: adapter.provider,
              externalAccount: account.externalAccount,
              displayName: account.displayName,
              scopes: account.scopes,
              expiresAt: account.expiresAt?.toISOString() ?? null,
              credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
            },
            { actor, orgId },
          );
          // A grant without the events-read scope (the member connected again for another permission, or refused it on Google's screen) turns the read of their meetings off in the connect
          // command; the meetings it already cached are deleted now, best effort (a deployment without the meetings module has nothing to delete, and the list hides them meanwhile).
          if (!canReadEventsWith(adapter.provider, account.scopes)) await clearAgenda(runtime, { actor, orgId }, done.connectionId);
          return { ...done, displayName: account.displayName };
        }),
      ),
      // CalDAV has no OAuth app: it is offered whenever the server can seal a credential (a key is set).
      caldavAvailable: os.calendar.caldavAvailable.handler(({ context }) =>
        guard(async () => {
          await resolveMembership(runtime, context.user, context.orgSlug);
          return Boolean(channels && channels.broker.id !== 'none' && channels.calendars?.caldav instanceof CalDavAdapter);
        }),
      ),
      // The address, the user name and the app password come in here: the adapter checks them against the server (through the egress guard) and finds the calendar, the password is sealed at once and
      // dropped, and only the envelope reaches the command. The password is in no log, error or audit row.
      connectCaldav: os.calendar.connectCaldav.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, actor, adapter, broker } = await calendarAdapter(context, 'caldav');
          if (!(adapter instanceof CalDavAdapter)) throw new DomainError('CALENDAR_PROVIDER_DISABLED', 404, 'Loại lịch này chưa được cấu hình trên máy chủ');
          // The member's ticket first: a refused member must not spend the deployment's budget. Both limits are per process.
          const own = caldavConnectsPerMember.take(actor.userId);
          const ticket = own.allowed ? [caldavConnectsAll.take('all')].find((t) => !t.allowed) : own;
          if (ticket) throw new DomainError('CALDAV_CONNECT_LIMIT', 429, 'Bạn vừa thử kết nối nhiều lần; hãy đợi một phút rồi thử lại', { retryAfterSeconds: ticket.retryAfterSeconds });
          const account = await adapter.connect(input).catch((error: unknown) => {
            throw caldavFailure(error);
          });
          const parsedSecret = calDavSecretOf(account.secret);
          const urlHashes = parsedSecret ? caldavUrlHashes(broker, orgId, parsedSecret.url) : undefined;
          const sealed = broker.seal(account.secret, calendarBinding(orgId, adapter.provider, account.externalAccount));
          const done = await runtime.execute<{ connectionId: string; reconnected: boolean }>(
            'kernel.calendar.connect',
            {
              provider: adapter.provider,
              externalAccount: account.externalAccount,
              displayName: account.displayName,
              scopes: account.scopes,
              expiresAt: account.expiresAt.toISOString(),
              credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
              ...(urlHashes ? { urlHash: urlHashes.current, urlHashMatches: urlHashes.matchSet } : {}),
            },
            { actor, orgId },
          );
          return { ...done, displayName: account.displayName };
        }),
      ),
      setWriteBack: os.calendar.setWriteBack.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.calendar.write_back.set', input, { actor, orgId }))),
      setWriteBackTodos: os.calendar.setWriteBackTodos.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.calendar.write_back_todos.set', input, { actor, orgId }))),
      // The cached meetings of the connection go at once, not when the worker finishes the revoke (the list hides them meanwhile, as the connection is no longer active).
      disconnect: os.calendar.disconnect.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const done = await runtime.execute<{ connectionId: string; disconnected: true }>('kernel.calendar.disconnect', input, { actor, orgId });
          await clearAgenda(runtime, { actor, orgId }, input.connectionId);
          return done;
        }),
      ),
    },
    // Meeting platforms a member connects (meetings integrations C1, #3173): the member's own connections and recordings. Only the offline sandbox connects here; the real providers' OAuth
    // steps are C2 to C4. The commands check the role and the owner again.
    meetingPlatform: {
      connections: os.meetingPlatform.connections.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.meeting_platform.connections', {}, { actor, orgId }))),
      recordings: os.meetingPlatform.recordings.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.meeting_platform.recordings', {}, { actor, orgId }))),
      refresh: os.meetingPlatform.refresh.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.meeting_platform.refresh', input, { actor, orgId }))),
      dismiss: os.meetingPlatform.dismiss.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.meeting_platform.recording.dismiss', input, { actor, orgId }))),
      pick: os.meetingPlatform.pick.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.meeting_platform.recording.pick', input, { actor, orgId }))),
      disconnect: os.meetingPlatform.disconnect.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.meeting_platform.disconnect', input, { actor, orgId }))),
      // A throwaway token is sealed for the sandbox account and dropped: the sandbox platform opens nothing, so the credential only has to exist. Connecting again is a reconnect of the same account.
      connectSandbox: os.meetingPlatform.connectSandbox.handler(({ context }) =>
        guard(async () => {
          const { orgId, role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role === 'viewer') throw new DomainError('FORBIDDEN', 403, 'Người xem không kết nối được nền tảng họp');
          if (!channels?.sandbox) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh thử nghiệm (sandbox) chưa được bật');
          // The token is sealed in the shape the job and the sweep open: JSON with an accessToken (the sandbox platform checks nothing, but the shape is the real one).
          const sealed = channels.broker.seal(JSON.stringify({ accessToken: randomBytes(24).toString('hex') }), meetingPlatformBinding(orgId, 'sandbox', 'sandbox@local'));
          return runtime.execute<{ connectionId: string; reconnected: boolean }>(
            'kernel.meeting_platform.connect',
            {
              provider: 'sandbox',
              externalAccount: 'sandbox@local',
              displayName: 'Nền tảng họp thử nghiệm',
              scopes: [],
              expiresAt: null,
              credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
            },
            { actor: actorOf(context.user), orgId },
          );
        }),
      ),
      // The platforms a member may connect through the platform's own dialog (Zoom, C3): only those with an adapter that has one and a credential key, so the screen shows no button the server could not finish.
      providers: os.meetingPlatform.providers.handler(({ context }) =>
        guard(async () => {
          await resolveMembership(runtime, context.user, context.orgSlug);
          if (!channels || channels.broker.id === 'none') return [];
          return MEETING_PLATFORM_CONNECT_PROVIDERS.filter((p) => hasOAuth(channels.meetingPlatforms?.[p]));
        }),
      ),
      // The state and the PKCE verifier are made here; only the state's hash and the verifier reach the database. Nothing is fetched and no token exists yet.
      connectStart: os.meetingPlatform.connectStart.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, actor, adapter } = await meetingPlatformConnector(context, input.provider);
          const attempt = newOAuthAttempt(adapter.pkce);
          const begun = await runtime.execute<{ attemptId: string; expiresAt: string }>(
            'kernel.meeting_platform.oauth_begin',
            { provider: input.provider, stateHash: attempt.stateHash, codeVerifier: attempt.codeVerifier },
            { actor, orgId },
          );
          const authorizeUrl = adapter.authorizeUrl({ state: attempt.state, redirectUri: meetingPlatformRedirectUri(input.provider), codeChallenge: attempt.codeChallenge });
          return { authorizeUrl, state: attempt.state, expiresAt: begun.expiresAt };
        }),
      ),
      // The attempt is consumed before the code is exchanged, so a code and state work once even if the exchange fails. The tokens the platform returns are sealed here and dropped: only the envelope
      // reaches the command, and no query ever returns one.
      connectFinish: os.meetingPlatform.connectFinish.handler(({ context, input }) =>
        guard(async () => {
          const { orgId, actor, adapter, broker } = await meetingPlatformConnector(context, input.provider);
          const { codeVerifier } = await runtime.execute<{ codeVerifier: string | null }>(
            'kernel.meeting_platform.oauth_consume',
            { provider: input.provider, stateHash: oauthStateHash(input.state) },
            { actor, orgId },
          );
          if (adapter.pkce && !codeVerifier) throw new DomainError('OAUTH_STATE_INVALID', 400, 'Lượt kết nối này không hợp lệ hoặc không phải của bạn, hãy bắt đầu lại');
          const account = await adapter.exchange({ code: input.code, redirectUri: meetingPlatformRedirectUri(input.provider), codeVerifier }).catch((error: unknown) => {
            throw meetingPlatformConnectFailure(error);
          });
          const sealed = broker.seal(account.secret, meetingPlatformBinding(orgId, adapter.provider, account.externalAccount));
          const done = await runtime.execute<{ connectionId: string; reconnected: boolean }>(
            'kernel.meeting_platform.connect',
            {
              provider: adapter.provider,
              externalAccount: account.externalAccount,
              displayName: account.displayName,
              scopes: account.scopes,
              expiresAt: account.expiresAt?.toISOString() ?? null,
              credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
            },
            { actor, orgId },
          );
          return { ...done, displayName: account.displayName };
        }),
      ),
    },
    // Org-less: any signed-in user may look up a tax code before the org exists. Nothing is written, so no command.
    taxRegistry: {
      lookup: os.taxRegistry.lookup.handler(({ context, input }) =>
        guard(async () => {
          if (!taxLookup) throw new DomainError('TAX_LOOKUP_DISABLED', 404, 'Máy chủ chưa bật tra cứu mã số thuế; hãy nhập tên và địa chỉ');
          return taxLookup.lookup(input.taxCode, context.user.userId);
        }),
      ),
    },
    // Org-less: the invite names the org, so the x-ludy-org header is ignored here.
    invites: {
      peek: os.invites.peek.handler(({ context, input }) =>
        guard(() =>
          runtime.forUser(actorOf(context.user), (db) =>
            previewInvite(db, context.user.userId, input.token, { upstream: upstreamAuth(runtime.sessionMode) }),
          ),
        ),
      ),
      accept: os.invites.accept.handler(({ context, input }) =>
        guard(() =>
          runtime.executeOrgless<AcceptedInvite>('kernel.member.invite.accept', { token: input.token }, { actor: actorOf(context.user) }),
        ),
      ),
    },
    sessions: {
      list: os.sessions.list.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.query('kernel.sessions.list', input, { actor, orgId })),
      ),
      revoke: os.sessions.revoke.handler(({ context, input }) =>
        // A user's own revoke needs no org (issue #184: sign-out on the onboarding and invite pages); anyone else's
        // is org-scoped and still answers ORG_REQUIRED without one.
        !context.orgSlug && input.userId === context.user.userId
          ? guard(() => revokeOwnSessionsWithoutOrg(runtime, actorOf(context.user), input))
          : inOrg(context, (orgId, actor) => runtime.execute('kernel.session.revoke', input, { actor, orgId })),
      ),
    },
    mcp: {
      memberGrants: {
        get: os.mcp.memberGrants.get.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.mcp.member_grants.get', {}, { actor, orgId }))),
        set: os.mcp.memberGrants.set.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.mcp.member_grants.set', input, { actor, orgId }))),
      },
      grant: {
        list: os.mcp.grant.list.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.mcp.grant.list', {}, { actor, orgId }))),
        revoke: os.mcp.grant.revoke.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.mcp.grant.revoke', input, { actor, orgId }))),
        setCoworker: os.mcp.grant.setCoworker.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.mcp.grant.set_coworker', input, { actor, orgId }))),
      },
      // The pairing code (#4591): made here so that only its hash reaches the command, the database and the audit log; it goes back once, to the person who asked.
      pairing: {
        issue: os.mcp.pairing.issue.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            const made = makePairingCode();
            const done = await runtime.execute<{ expiresAt: string }>(
              'kernel.mcp.pairing.issue',
              { label: input.label, codeHash: made.hashHex, ...(input.coworker !== undefined ? { coworker: input.coworker } : {}) },
              { actor, orgId },
            );
            return { code: made.code, expiresAt: done.expiresAt };
          }),
        ),
      },
      // The wake-up webhook of a grant (ADR-0051 decision 4, #3024): the secret is made and sealed here, and only the person who asked sees it, once.
      wake: {
        get: os.mcp.wake.get.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.mcp.wake.get', input, { actor, orgId }))),
        set: os.mcp.wake.set.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            const broker = channels?.broker;
            if (!broker || broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            // The command checks the role again; checking first keeps a member from learning how the deployment resolves names.
            await assertWakeHostPublic(input.url, channels?.wakeResolve);
            const made = makeWakeSecret(broker, orgId, input.grantId);
            const done = await runtime.execute<{ created: boolean }>('kernel.mcp.wake.set', { ...input, credential: made.credential }, { actor, orgId });
            const [view] = await runtime.query<McpWakeView[]>('kernel.mcp.wake.get', { grantId: input.grantId }, { actor, orgId });
            if (!view) throw new DomainError('MCP_WAKE_NOT_FOUND', 404, 'Quyền kết nối này chưa có địa chỉ nhận');
            // The secret goes back only when this call made the wake-up; a change to an existing one leaves its secret alone and the one made here is dropped.
            return { ...view, secret: done.created ? made.secret : null };
          }),
        ),
        rotateSecret: os.mcp.wake.rotateSecret.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            const broker = channels?.broker;
            if (!broker || broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            const made = makeWakeSecret(broker, orgId, input.grantId);
            await runtime.execute('kernel.mcp.wake.rotate_secret', { grantId: input.grantId, credential: made.credential }, { actor, orgId });
            const [view] = await runtime.query<McpWakeView[]>('kernel.mcp.wake.get', { grantId: input.grantId }, { actor, orgId });
            if (!view) throw new DomainError('MCP_WAKE_NOT_FOUND', 404, 'Quyền kết nối này chưa có địa chỉ nhận');
            return { ...view, secret: made.secret };
          }),
        ),
        clear: os.mcp.wake.clear.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.mcp.wake.clear', input, { actor, orgId }))),
        test: os.mcp.wake.test.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.mcp.wake.test', input, { actor, orgId }))),
      },
    },
    extension: {
      tokens: {
        list: os.extension.tokens.list.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.extension.token.list', {}, { actor, orgId }))),
        revoke: os.extension.tokens.revoke.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.extension.token.revoke', input, { actor, orgId }))),
        listOrg: os.extension.tokens.listOrg.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.extension.token.list_org', {}, { actor, orgId }))),
        revokeMember: os.extension.tokens.revokeMember.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.extension.token.revoke_member', input, { actor, orgId }))),
      },
    },
    inbox: {
      list: os.inbox.list.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.query('kernel.inbox.list', input, { actor, orgId })),
      ),
      hidden: os.inbox.hidden.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.inbox.hidden', {}, { actor, orgId }))),
      get: os.inbox.get.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.query('kernel.inbox.get', input, { actor, orgId })),
      ),
      timeline: os.inbox.timeline.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.proposal.timeline', input, { actor, orgId }))),
      raised: os.inbox.raised.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.inbox.raised', {}, { actor, orgId }))),
      dismiss: os.inbox.dismiss.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.inbox.dismiss', input, { actor, orgId }))),
      originals: os.inbox.originals.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.inbox.originals', {}, { actor, orgId }))),
      dismissOriginal: os.inbox.dismissOriginal.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.inbox.original_dismiss', input, { actor, orgId }))),
      approve: os.inbox.approve.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          try {
            return await runtime.execute('kernel.proposal.approve', rest, { actor, orgId, idempotencyKey });
          } catch (error) {
            if (error instanceof DomainError && error.code === 'BOOKING_ZNS_CAP_REACHED' && runtime.installed('crm')) {
              await runtime.execute('crm.zns.cap_reached_report', {}, { actor, orgId }).catch(() => {});
            }
            throw error;
          }
        }),
      ),
      approveMany: os.inbox.approveMany.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          const { results } = await runtime.execute<{ results: BulkApproveResult[] }>('kernel.proposal.approve_many', rest, { actor, orgId, idempotencyKey });
          return {
            results: results.map((r) => {
              if (r.outcome === 'refused') return r;
              const ids = r.result as { journalEntryId?: string; documentId?: string; reversedEntryId?: string; voidedDocumentId?: string; voucherId?: string };
              return {
                id: r.id,
                outcome: r.outcome,
                ...(ids.journalEntryId ? { journalEntryId: ids.journalEntryId } : {}),
                ...(ids.documentId ? { documentId: ids.documentId } : {}),
                ...(ids.reversedEntryId ? { reversedEntryId: ids.reversedEntryId } : {}),
                ...(ids.voidedDocumentId ? { voidedDocumentId: ids.voidedDocumentId } : {}),
                ...(ids.voucherId ? { voucherId: ids.voucherId } : {}),
              };
            }),
          };
        }),
      ),
      edit: os.inbox.edit.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.proposal.edit', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      reject: os.inbox.reject.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.proposal.reject', input, { actor, orgId })),
      ),
      // Asking again for an expired proposal: a finance one (the books' module is on wherever one exists) or an Ads one (#2294;
      // Ads depends on the kernel alone, so it can run without Finance).
      resubmit: os.inbox.resubmit.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.proposal.resubmit', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // A journal reversal or a cash or bank voucher (#327), both finance commands.
      request: os.inbox.request.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.proposal.request', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    inbound: {
      recent: os.inbound.recent.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.inbound.recent', {}, { actor, orgId }))),
    },
    files: {
      staged: os.files.staged.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.query('kernel.files.staged', input ?? {}, { actor, orgId })),
      ),
      recent: os.files.recent.handler(({ context }) =>
        inOrg(context, (orgId, actor) => runtime.query('kernel.files.recent', {}, { actor, orgId })),
      ),
      batch: os.files.batch.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.query('kernel.files.batch', input, { actor, orgId })),
      ),
      reextract: os.files.reextract.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('kernel.file.reextract', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    parties: {
      list: os.parties.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.vendors.list', input, { actor, orgId })),
      ),
      vendors: os.parties.vendors.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.vendors.page', input, { actor, orgId })),
      ),
      pick: os.parties.pick.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.parties.pick', input, { actor, orgId })),
      ),
      setDefaultAccount: os.parties.setDefaultAccount.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.vendor.set_default_account', input, { actor, orgId })),
      ),
      customers: os.parties.customers.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.customers.list', input, { actor, orgId })),
      ),
      balanceConfirmation: os.parties.balanceConfirmation.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.party.balance_confirmation', input, { actor, orgId })),
      ),
      timeline: os.parties.timeline.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.party.timeline', input, { actor, orgId }))),
      create: os.parties.create.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.party.create', input, { actor, orgId }))),
      update: os.parties.update.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.party.update', input, { actor, orgId }))),
      markDuplicate: os.parties.markDuplicate.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.party.mark_duplicate', input, { actor, orgId })),
      ),
      unmarkDuplicate: os.parties.unmarkDuplicate.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.party.unmark_duplicate', input, { actor, orgId })),
      ),
      setCompany: os.parties.setCompany.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.party.set_company', input, { actor, orgId }))),
      duplicateHints: os.parties.duplicateHints.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.party.duplicate_hints', {}, { actor, orgId }))),
      taxLookup: os.parties.taxLookup.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const adapter = getPartyTaxLookupAdapter(runtime);
          const provider = adapter?.provider ?? offTaxLookupProvider;
          const limiter = adapter?.limiter ?? defaultTaxLookupLimiter;

          // 1. Short read tx (closes before any outbound HTTP): enforces role/actor, code rules,
          // deployment/org toggles, and reads fresh org-scoped cache.
          const prepared = await runtime.query<PartyTaxLookupPrepareResult>(
            'kernel.party.tax_lookup_prepare',
            { taxCode: input.taxCode, deploymentEnabled: provider.id !== 'off' },
            { actor, orgId },
          );

          if (prepared.status === 'hit') {
            return runtime.execute<PartyTaxLookupResult>(
              'kernel.party.tax_lookup',
              { mode: 'hit', taxCode: prepared.normalized, provider: provider.id },
              { actor, orgId },
            );
          }

          // 2. External HTTPS lookup outside any PostgreSQL transaction.
          const backoff = limiter.isBackedOff();
          if (backoff.backedOff) {
            throw new DomainError(
              'TAX_LOOKUP_UNAVAILABLE',
              503,
              'Tạm thời không tra được mã số thuế, hãy nhập thủ công hoặc thử lại sau',
              { retryAfterSeconds: backoff.retryAfterSeconds },
            );
          }

          const acquired = limiter.tryAcquire(orgId, actor.userId);
          if (!acquired.ok) {
            if (acquired.scope === 'backoff') {
              throw new DomainError(
                'TAX_LOOKUP_UNAVAILABLE',
                503,
                'Tạm thời không tra được mã số thuế, hãy nhập thủ công hoặc thử lại sau',
                { retryAfterSeconds: acquired.retryAfterSeconds },
              );
            }
            const message =
              acquired.scope === 'member'
                ? 'Bạn tra cứu mã số thuế quá nhanh, hãy thử lại sau ít phút'
                : 'Tổ chức đã đạt giới hạn tra cứu mã số thuế (tối đa 30 lượt/giờ và 200 lượt/ngày); kết quả lưu tạm không tính lượt';
            throw new DomainError('TAX_LOOKUP_RATE_LIMIT', 429, message, {
              scope: acquired.scope,
              retryAfterSeconds: acquired.retryAfterSeconds,
            });
          }

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), TAX_LOOKUP_TIMEOUT_MS);
          let answer: TaxLookupResult;
          try {
            answer = await provider.lookup(prepared.normalized, controller.signal);
          } catch (error) {
            if (error instanceof DomainError) throw error;
            if (error instanceof TaxLookupUpstreamError && error.kind === 'rate_limited') {
              limiter.triggerBackoff(error.retryAfterSeconds !== undefined ? error.retryAfterSeconds * 1000 : undefined);
            }
            throw new DomainError(
              'TAX_LOOKUP_UNAVAILABLE',
              503,
              'Tạm thời không tra được mã số thuế, hãy nhập thủ công hoặc thử lại sau',
            );
          } finally {
            clearTimeout(timer);
          }

          const household = isHouseholdTaxLookupResult(answer);
          const orgPercent = Math.round((acquired.orgDailyCount / acquired.orgDailyLimit) * 100);
          const effectivePercent = Math.max(orgPercent, answer.quotaUsedPercent ?? 0);
          const quotaWarning = effectivePercent >= TAX_LOOKUP_QUOTA_WARN_PERCENT;
          if (quotaWarning && limiter.shouldEmitQuotaWarning(orgId)) {
            adapter?.onQuotaWarning?.({ orgId, provider: provider.id, usedPercent: effectivePercent });
          }

          // 3. Short write + metadata-only audit tx after external call completes.
          return runtime.execute<PartyTaxLookupResult>(
            'kernel.party.tax_lookup',
            {
              mode: 'miss',
              taxCode: prepared.normalized,
              provider: provider.id,
              found: answer.found,
              name: answer.name,
              address: answer.address,
              statusText: answer.statusText,
              source: answer.source,
              household,
              quotaWarning,
            },
            { actor, orgId },
          );
        }),
      ),
      taxLookupSwitch: {
        get: os.parties.taxLookupSwitch.get.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.party.tax_lookup_switch.get', {}, { actor, orgId }))),
        set: os.parties.taxLookupSwitch.set.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.party.tax_lookup_switch.set', input, { actor, orgId }))),
      },
    },
    documents: {
      list: os.documents.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.documents.list', input, { actor, orgId })),
      ),
      listPage: os.documents.listPage.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.documents.list', { ...input, paginated: true }, { actor, orgId })),
      ),
      exports: os.documents.exports.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.document.exports', input, { actor, orgId }))),
    },
    notifications: {
      list: os.notifications.list.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.notification.list', {}, { actor, orgId }))),
      desktopFeed: os.notifications.desktopFeed.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.notification.desktop_feed', {}, { actor, orgId }))),
      read: os.notifications.read.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.notification.read', input, { actor, orgId }))),
      mute: os.notifications.mute.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.notification.mute', input, { actor, orgId }))),
      // Browser push (#1238, #3736): one subscription per browser serves every app's notices; each member reaches only their own devices.
      push: {
        status: os.notifications.push.status.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            const push = channels?.push;
            const own = await runtime.query<{ devices: { id: string; label: string | null; createdAt: string; lastUsedAt: string | null; current: boolean }[]; subscribed: boolean }>('kernel.push.devices', input, { actor, orgId });
            return { enabled: Boolean(push), publicKey: push?.publicKey ?? null, ...own };
          }),
        ),
        // Without VAPID keys nothing could ever be sent: refused before a row is written.
        subscribe: os.notifications.push.subscribe.handler(({ context, input }) =>
          inOrg(context, (orgId, actor) => {
            if (!channels?.push) throw new DomainError('PUSH_DISABLED', 404, 'Máy chủ này chưa bật thông báo đẩy');
            return runtime.execute<{ id: string }>('kernel.push.subscribe', input, { actor, orgId });
          }),
        ),
        // Turning a device off works whatever the keys, so a member can always clean up.
        unsubscribe: os.notifications.push.unsubscribe.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.push.unsubscribe', input, { actor, orgId }))),
      },
      // Mobile native push (#4883): scoped APNs/FCM token registration bound to the signed-in session.
      nativePush: {
        status: os.notifications.nativePush.status.handler(({ context }) =>
          inOrg(context, async (orgId, actor) => {
            // Query kernel first so org-scoped session revocation (401 SESSION_REVOKED_IN_ORG) still fires when push is disabled.
            const own = await runtime.query<{
              registered: boolean;
              devices: { id: string; platform: 'apns' | 'fcm'; label: string | null; createdAt: string; lastUsedAt: string | null; current: boolean }[];
            }>('kernel.native_push.devices', {}, { actor, orgId });
            if (!channels?.nativePush) {
              return { enabled: false, registered: false, devices: [] };
            }
            return { enabled: true, ...own };
          }),
        ),
        register: os.notifications.nativePush.register.handler(({ context, input }) =>
          inOrg(context, async (orgId, actor) => {
            if (!channels?.nativePush) {
              // Run a kernel query first so org-scoped session_check, membership, and extension-scope refusals fire before 404 NATIVE_PUSH_DISABLED.
              await runtime.query('kernel.native_push.devices', {}, { actor, orgId });
              throw new DomainError('NATIVE_PUSH_DISABLED', 404, 'Máy chủ này chưa bật thông báo đẩy cho ứng dụng di động');
            }
            return runtime.execute<{ id: string }>('kernel.native_push.register', input, { actor, orgId });
          }),
        ),
        unregister: os.notifications.nativePush.unregister.handler(({ context, input }) =>
          inOrg(context, (orgId, actor) => runtime.execute('kernel.native_push.unregister', input, { actor, orgId })),
        ),
      },
    },
    conversations: {
      list: os.conversations.list.handler(({ context, input }) => inOrg(context, async (orgId, actor) => markableListed((await runtime.query('kernel.conversation.list', input, { actor, orgId })) as ConversationListed, channels?.emailSenderCheck === true))),
      counts: os.conversations.counts.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.counts', input, { actor, orgId }))),
      postCounts: os.conversations.postCounts.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.post_counts', input, { actor, orgId }))),
      get: os.conversations.get.handler(({ context, input }) => inOrg(context, async (orgId, actor) => markableDetail((await runtime.query('kernel.conversation.get', input, { actor, orgId })) as ConversationDetail, channels?.emailSenderCheck === true))),
      reply: os.conversations.reply.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.reply', input, { actor, orgId }))),
      replyPrivately: os.conversations.replyPrivately.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.reply_privately', input, { actor, orgId })),
      ),
      settle: os.conversations.settle.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.reply_settle', input, { actor, orgId }))),
      hide: os.conversations.hide.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.hide', input, { actor, orgId }))),
      assign: os.conversations.assign.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.assign', input, { actor, orgId }))),
      resolve: os.conversations.resolve.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.resolve', input, { actor, orgId }))),
      reopen: os.conversations.reopen.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.reopen', input, { actor, orgId }))),
      bulkResolve: os.conversations.bulkResolve.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.bulk_resolve', input, { actor, orgId }))),
      bulkAssign: os.conversations.bulkAssign.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.bulk_assign', input, { actor, orgId }))),
      note: os.conversations.note.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.note', input, { actor, orgId }))),
      linkContact: os.conversations.linkContact.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.link_contact', input, { actor, orgId }))),
      followUp: os.conversations.followUp.handler(({ context, input }) => keyed(context, 'kernel.conversation.follow_up', input)),
      tasks: os.conversations.tasks.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.tasks', input, { actor, orgId }))),
      suggestTaskTitle: os.conversations.suggestTaskTitle.handler(({ context, input }) =>
        inOrg(context, (orgId, actor) =>
          suggestConversationTaskTitleWithDy(conversationTaskTitleCoworker, orgId, actor.userId, input, {
            readSource: (srcInput) => runtime.query<ConversationTaskTitleSourceOutput>('kernel.conversation.task_title_source', srcInput, { actor, orgId }),
            recordAudit: (auditInput) => runtime.execute('kernel.conversation.task_title_audit', auditInput, { actor, orgId }).then(() => undefined),
          }),
        ),
      ),
      setIntent: os.conversations.setIntent.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.set_intent', input, { actor, orgId }))),
      // The Inbox's suggestions (CV3, #2306): the thread's text is read in the member's own transaction, then the model is called outside it, through the
      // AI meter. Nothing is stored; a model that is off, refused or failing leaves no suggestion and no error.
      // The org's switch for AI on its customers' messages (conversation_setting.auto_draft, ADR-0041 section 8) covers these too: with it off no word of a
      // customer or name of a contact reaches the model, and the answer is `off`.
      suggestIntents: os.conversations.suggestIntents.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const { autoDraft } = await runtime.query<ConversationAutoDraft>('kernel.conversation.auto_draft', {}, { actor, orgId });
          if (!autoDraft) return { ai: 'off' as const, suggestions: [] };
          return suggestIntents(conversationAi, orgId, actor.userId, await runtime.query<IntentSource[]>('kernel.conversation.intent_source', input, { actor, orgId }));
        }),
      ),
      // The contacts by phone come first whatever the switch says (no model reads anything); only the ranking of name matches needs it.
      contactMatches: os.conversations.contactMatches.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const found = await runtime.query<ContactCandidates>('kernel.conversation.contact_candidates', input, { actor, orgId });
          const { autoDraft } = await runtime.query<ConversationAutoDraft>('kernel.conversation.auto_draft', {}, { actor, orgId });
          return matchContacts(autoDraft ? conversationAi : { ...conversationAi, reader: null }, orgId, actor.userId, found);
        }),
      ),
      markRead: os.conversations.markRead.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.mark_read', input, { actor, orgId }))),
      // The inbox (CV3, #2306): the "you are replying" marker and the availability switch.
      composing: os.conversations.composing.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.composing', input, { actor, orgId }))),
      availability: os.conversations.availability.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.availability', {}, { actor, orgId }))),
      setAvailability: os.conversations.setAvailability.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.set_availability', input, { actor, orgId }))),
      // The command checks the connection and the role and returns the event; the body then takes the intake's own way, parked
      // for the worker with no tenant context, as a platform's notice does.
      retention: os.conversations.retention.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.retention', {}, { actor, orgId }))),
      setRetention: os.conversations.setRetention.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.retention_set', input, { actor, orgId }))),
      // Engage's wake rules (#3862): the org's N, read by every member and set by owners and admins in Settings.
      wakeRules: os.conversations.wakeRules.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.wake_rules', {}, { actor, orgId }))),
      setWakeRules: os.conversations.setWakeRules.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.wake_rules_set', input, { actor, orgId }))),
      personalDataFind: os.conversations.personalDataFind.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.personal_data_find', input, { actor, orgId }))),
      eraseContact: os.conversations.eraseContact.handler(({ context, input }) => keyed(context, 'kernel.conversation.erase_contact', input)),
      channelCounts: os.conversations.channelCounts.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.channel_counts', input, { actor, orgId }))),
      eraseChannel: os.conversations.eraseChannel.handler(({ context, input }) => keyed(context, 'kernel.conversation.erase_channel', input)),
      // The sales coworker's "soạn" button: asking is rationed by the same per-member and per-org budget as the other AI drafts (ai-draft-limit.ts, #386), since each ask leads to a
      // paid model call in the worker; no counter of its own.
      draftRequest: os.conversations.draftRequest.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const ticket = drafts.take(orgId, actor.type === 'user' ? actor.userId : 'system');
          if (!ticket.allowed) {
            throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
              retryAfterSeconds: ticket.retryAfterSeconds,
            });
          }
          try {
            return await runtime.execute('kernel.conversation.draft_request', input, { actor, orgId });
          } finally {
            ticket.release();
          }
        }),
      ),
      draftDiscard: os.conversations.draftDiscard.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.draft_discard', input, { actor, orgId }))),
      draftOutcomes: os.conversations.draftOutcomes.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.draft_outcomes', input, { actor, orgId }))),
      autoDraft: os.conversations.autoDraft.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.auto_draft', {}, { actor, orgId }))),
      setAutoDraft: os.conversations.setAutoDraft.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.auto_draft_set', input, { actor, orgId }))),
      attachmentAiRequest: os.conversations.attachmentAiRequest.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          const ticket = drafts.take(orgId, actor.type === 'user' ? actor.userId : 'system');
          if (!ticket.allowed) {
            throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
              retryAfterSeconds: ticket.retryAfterSeconds,
            });
          }
          try {
            return await runtime.execute('kernel.conversation.attachment_ai_request', input, { actor, orgId });
          } finally {
            ticket.release();
          }
        }),
      ),
      autoAttachmentAi: os.conversations.autoAttachmentAi.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.auto_attachment_ai', {}, { actor, orgId }))),
      setAutoAttachmentAi: os.conversations.setAutoAttachmentAi.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.auto_attachment_ai_set', input, { actor, orgId }))),
      awayReply: os.conversations.awayReply.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.away_reply', {}, { actor, orgId }))),
      setAwayReply: os.conversations.setAwayReply.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.away_reply_set', input, { actor, orgId }))),
      approveAwayReply: os.conversations.approveAwayReply.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.away_reply_approve', input, { actor, orgId }))),
      youtubeComments: os.conversations.youtubeComments.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.youtube_comments', {}, { actor, orgId }))),
      setYoutubeComments: os.conversations.setYoutubeComments.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.youtube_comments_set', input, { actor, orgId }))),
      savedReplies: os.conversations.savedReplies.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.saved_reply_list', input, { actor, orgId }))),
      createSavedReply: os.conversations.createSavedReply.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.saved_reply_create', input, { actor, orgId }))),
      updateSavedReply: os.conversations.updateSavedReply.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.saved_reply_update', input, { actor, orgId }))),
      deleteSavedReply: os.conversations.deleteSavedReply.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.saved_reply_delete', input, { actor, orgId }))),
      requestInfo: os.conversations.requestInfo.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.request_info', input, { actor, orgId }))),
      zaloShareInfoSetting: os.conversations.zaloShareInfoSetting.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.conversation.zalo_share_info_setting', {}, { actor, orgId }))),
      setZaloShareInfoSetting: os.conversations.setZaloShareInfoSetting.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.zalo_share_info_setting_set', input, { actor, orgId }))),
      resolveSharePhone: os.conversations.resolveSharePhone.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.conversation.share_phone_resolve', input, { actor, orgId }))),
      zaloBroadcastOverview: os.conversations.zaloBroadcastOverview.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.zalo.broadcast_overview', input, { actor, orgId }))),
      zaloBroadcastConfigSet: os.conversations.zaloBroadcastConfigSet.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.zalo.broadcast_config_set', input, { actor, orgId }))),
      zaloBroadcastDraftSave: os.conversations.zaloBroadcastDraftSave.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.zalo.broadcast_draft_save', input, { actor, orgId }))),
      zaloBroadcastSend: os.conversations.zaloBroadcastSend.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.zalo.broadcast_send', input, { actor, orgId }))),
      zaloBroadcastOptOutAdd: os.conversations.zaloBroadcastOptOutAdd.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.zalo.broadcast_opt_out_add', input, { actor, orgId }))),
      sandboxComment: os.conversations.sandboxComment.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => {
          if (!channels?.sandbox) throw new DomainError('CHANNEL_PROVIDER_DISABLED', 404, 'Kênh thử nghiệm (sandbox) chưa được bật');
          // The intake is shared by every org, so a demo comment is limited per org: thirty a minute.
          const stamp = (channels.connectClock ?? Date.now)();
          if (!takeSandboxStamp(sandboxStamps, orgId, stamp)) {
            throw new ORPCError('TOO_MANY_REQUESTS', { status: 429, message: 'Tạo bình luận thử quá nhanh, hãy thử lại sau một phút' });
          }
          const made = await runtime.execute<{ accountId: string; events: ConversationEvent[] }>('kernel.conversation.sandbox_comment', input, { actor, orgId });
          const body = sandboxNoticeBody({ ...made, connectionId: input.connectionId });
          await runtime.orgless(async (db) => {
            await sql`SELECT ludy_kernel.conversation_inbound_enqueue('sandbox', ${body})`.execute(db);
          });
          return { queued: true as const };
        }),
      ),
    },
    savedViews: {
      list: os.savedViews.list.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.saved_view.list', input, { actor, orgId }))),
      save: os.savedViews.save.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.saved_view.save', input, { actor, orgId }))),
      rename: os.savedViews.rename.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.saved_view.rename', input, { actor, orgId }))),
      setShared: os.savedViews.setShared.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.saved_view.set_shared', input, { actor, orgId }))),
      remove: os.savedViews.remove.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.execute('kernel.saved_view.delete', input, { actor, orgId }))),
    },
    search: {
      query: os.search.query.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.search', input, { actor, orgId })),
      ),
    },
    adInvoicePosting: {
      postingStatus: os.adInvoicePosting.postingStatus.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.ad_invoice.posting_status', input, { actor, orgId })),
      ),
    },
    financeDocumentRequests: {
      create: os.financeDocumentRequests.create.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.document_request.create', input, { actor, orgId })),
      ),
      cancel: os.financeDocumentRequests.cancel.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.document_request.cancel', input, { actor, orgId })),
      ),
      remind: os.financeDocumentRequests.remind.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.document_request.remind', input, { actor, orgId })),
      ),
      linkRotate: os.financeDocumentRequests.linkRotate.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.document_request.link_rotate', input, { actor, orgId })),
      ),
      linkRevoke: os.financeDocumentRequests.linkRevoke.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.document_request.link_revoke', input, { actor, orgId })),
      ),
      list: os.financeDocumentRequests.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.document_request.list', input, { actor, orgId })),
      ),
      byBankLines: os.financeDocumentRequests.byBankLines.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.document_request.by_bank_lines', input, { actor, orgId })),
      ),
      matchCandidates: os.financeDocumentRequests.matchCandidates.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const result = await runtime.query<DocumentRequestMatchCandidatesResult>(
            'finance.document_request.match_candidates',
            input,
            { actor, orgId },
          );
          const assistAi = await withKillSwitchOff(runtime, { actor, orgId }, financeDocumentRequestAssistAi);
          const lyAssist = await explainDocumentRequestAssist(assistAi, orgId, actor.userId, result, input.language ?? 'vi');
          return { ...result, lyAssist };
        }),
      ),
      approveMatch: os.financeDocumentRequests.approveMatch.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.document_request.approve_match', input, { actor, orgId })),
      ),
    },
    financeBalanceConfirmations: {
      create: os.financeBalanceConfirmations.create.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.balance_confirmation.create', input, { actor, orgId })),
      ),
      linkRotate: os.financeBalanceConfirmations.linkRotate.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.balance_confirmation.link_rotate', input, { actor, orgId })),
      ),
      linkRevoke: os.financeBalanceConfirmations.linkRevoke.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.balance_confirmation.link_revoke', input, { actor, orgId })),
      ),
      cancel: os.financeBalanceConfirmations.cancel.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.balance_confirmation.cancel', input, { actor, orgId })),
      ),
      markSent: os.financeBalanceConfirmations.markSent.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.balance_confirmation.mark_sent', input, { actor, orgId })),
      ),
      triageDispute: os.financeBalanceConfirmations.triageDispute.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.balance_confirmation.triage_dispute', input, { actor, orgId })),
      ),
      list: os.financeBalanceConfirmations.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.balance_confirmation.list', input, { actor, orgId })),
      ),
      get: os.financeBalanceConfirmations.get.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.balance_confirmation.get', input, { actor, orgId })),
      ),
    },
    journalVoucher: {
      prepare: os.journalVoucher.prepare.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.journal_voucher.prepare', input, { actor, orgId })),
      ),
    },
    journal: {
      list: os.journal.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.journal.list', input, { actor, orgId })),
      ),
      count: os.journal.count.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.journal.count', input, { actor, orgId })),
      ),
      get: os.journal.get.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.journal.get', input, { actor, orgId })),
      ),
    },
    vouchers: {
      list: os.vouchers.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.vouchers.list', input, { actor, orgId })),
      ),
      // One posted voucher for its print view (#6814).
      get: os.vouchers.get.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.voucher.get', input, { actor, orgId })),
      ),
      printPayload: os.vouchers.printPayload.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.voucher.print_payload', input, { actor, orgId })),
      ),
      openForeignInvoices: os.vouchers.openForeignInvoices.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.vouchers.open_foreign_invoices', input, { actor, orgId })),
      ),
      // What would be sent to MISA AMIS Kế toán (#3901): a read over the same vouchers as the MISA SME export, in the caller's own context. It sends nothing and calls no one.
      misaAmisPreview: os.vouchers.misaAmisPreview.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => misaAmisPreview((name, query) => runtime.query(name, query, { actor, orgId }), input)),
      ),
      // F4 (security review of #4013): with the push switched off the command is not reached at all, so a confirmation made while it is off can never be sent within its seven days once it is turned on.
      // The switch is read before anything else (membership included): with it off the answer is the same 404 for everyone.
      misaAmisPush: os.vouchers.misaAmisPush.handler(({ context, input }) =>
        // `guard` turns the DomainError into its own status (404), as inside inFinance, but nothing of the org is read before the switch is.
        guard(async () => {
          const disabled = () => new DomainError('MISA_AMIS_PUSH_DISABLED', 404, 'Việc gửi chứng từ sang MISA chưa được bật trên hệ thống này');
          const amisOn = channels?.misaAmis === true && channels.misaAmisPush === true;
          const aspOn = channels?.misaAsp === true && channels.misaAspPush === true;
          // With both switches off nothing is read at all (F4): the same 404 for everyone.
          if (!amisOn && !aspOn) throw disabled();
          return inFinance(context, async (orgId, actor) => {
            // Where only one product's push is on, a connection of the other product answers the same 404 as a deployment with that push off (the product is the connection's own, read in the caller's context).
            if (!amisOn || !aspOn) {
              const rows = await runtime.query<MisaAmisConnection[]>('finance.misa_amis_connection.list', {}, { actor, orgId });
              // `zId` accepts a capital letter in a UUID, the database answers lower case: compare without the case, or a connection of the off product would pass the gate.
              const wanted = input.connectionId.toLowerCase();
              const product = rows.find((r) => r.id.toLowerCase() === wanted)?.product;
              if (product !== undefined && !(product === 'asp' ? aspOn : amisOn)) throw disabled();
            }
            return runtime.execute('finance.misa_amis.push', input, { actor, orgId });
          });
        }),
      ),
      // The preview is run again here, so what the model is told comes from the books, never from the caller; the notes are a read and change no voucher, blocker or push.
      misaAmisBlockerNotes: os.vouchers.misaAmisBlockerNotes.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          const [preview, connections] = await Promise.all([
            misaAmisPreview((name, query) => runtime.query(name, query, { actor, orgId }), ask),
            ask.legalEntityId === undefined ? Promise.resolve([] as MisaAmisConnection[]) : runtime.query<MisaAmisConnection[]>('finance.misa_amis_connection.list', {}, { actor, orgId }),
          ]);
          // The wording follows the product of the connection of the entity the ask names (MISA ASP's catalogue cannot be changed from Ludy, so the fix reads differently, #4114); an ask that names none reads as AMIS.
          const product = connections.find((c) => c.legalEntityId.toLowerCase() === ask.legalEntityId?.toLowerCase())?.product ?? 'amis';
          const blockerAi = await withKillSwitchOff(runtime, { actor, orgId }, financeMisaAmisBlockerNotesAi);
          return explainMisaAmisBlockers(blockerAi, orgId, actor.userId, preview, lang ?? 'vi', product);
        }),
      ),
      // What MISA's import will refuse or cut in one of the seven exports (#3848): a read over the rows the file is built from, in the caller's own context. The export is unchanged and never waits for it.
      misaCheck: os.vouchers.misaCheck.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => misaCheck((name, query) => runtime.query(name, query, { actor, orgId }), input)),
      ),
      // The check is run again here, so what the model is told comes from the books, never from the caller; the sentence is a read and changes no voucher.
      misaCheckLine: os.vouchers.misaCheckLine.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          const check = await misaCheck((name, query) => runtime.query(name, query, { actor, orgId }), ask);
          const checkLineAi = await withKillSwitchOff(runtime, { actor, orgId }, financeMisaCheckLineAi);
          return explainMisaCheckLine(checkLineAi, orgId, actor.userId, check, lang ?? 'vi');
        }),
      ),
    },
    openingBalance: {
      preview: os.openingBalance.preview.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.opening_balance.preview', input, { actor, orgId })),
      ),
      post: os.openingBalance.post.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.opening_balance.post', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    openingInvoice: {
      list: os.openingInvoice.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.opening_invoice.list', input, { actor, orgId }))),
      replace: os.openingInvoice.replace.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.opening_invoice.replace', input, { actor, orgId }))),
      // Runs the read-only source query first so the DB transaction closes before the metered LLM call starts.
      draftFromStatement: os.openingInvoice.draftFromStatement.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const source = await runtime.query<OpeningInvoiceDraftSource>(
            'finance.opening_invoice.draft_source',
            { ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}), partyId: input.partyId, accountCode: input.accountCode },
            { actor, orgId },
          );
          const openingInvoiceAi = await withKillSwitchOff(runtime, { actor, orgId }, financeOpeningInvoiceDraftAi);
          return draftOpeningInvoices(openingInvoiceAi, orgId, actor.userId, source, input.statementText);
        }),
      ),
      carryOverPreview: os.openingInvoice.carryOverPreview.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.opening_invoice.carry_over_preview', input, { actor, orgId })),
      ),
      carryOver: os.openingInvoice.carryOver.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.opening_invoice.carry_over', input, { actor, orgId })),
      ),
    },
    accounts: {
      list: os.accounts.list.handler(({ context }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.accounts.list', {}, { actor, orgId })),
      ),
      create: os.accounts.create.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.account.create', input, { actor, orgId })),
      ),
      update: os.accounts.update.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.account.update', input, { actor, orgId })),
      ),
    },
    misaGoodsCodes: {
      list: os.misaGoodsCodes.list.handler(({ context }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.misa_goods_codes.list', {}, { actor, orgId })),
      ),
      set: os.misaGoodsCodes.set.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.misa_goods_code.set', input, { actor, orgId })),
      ),
      remove: os.misaGoodsCodes.remove.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.misa_goods_code.remove', input, { actor, orgId })),
      ),
    },
    bankPartyRules: {
      list: os.bankPartyRules.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank_party_rules.list', input ?? {}, { actor, orgId })),
      ),
      remove: os.bankPartyRules.remove.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.bank_party_rule.remove', input, { actor, orgId })),
      ),
    },
    bankAccountRules: {
      list: os.bankAccountRules.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank_account_rules.list', input ?? {}, { actor, orgId })),
      ),
      remove: os.bankAccountRules.remove.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.bank_account_rule.remove', input, { actor, orgId })),
      ),
    },
    cashCount: {
      worksheet: os.cashCount.worksheet.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.cash_count.worksheet', input, { actor, orgId }))),
    },
    financeCashForecast: {
      get: os.financeCashForecast.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<CashForecast>('finance.cash_forecast', input, { actor, orgId }))),
      // The note is asked of the model outside any transaction, from the forecast read in the member's own one (their legal entities only).
      explain: os.financeCashForecast.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeCashForecastAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, text: null },
            read: () => runtime.query<CashForecast>('finance.cash_forecast', ask, { actor, orgId }),
            explain: (forecast) => explainCashForecast(financeCashForecastAi, orgId, actor.userId, forecast, lang ?? 'vi'),
          });
        }),
      ),
      // The items an owner enters into the forecast (#5326): a read for every role, and two audited R1 commands for owners and admins (a user only).
      items: os.financeCashForecast.items.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.cash_forecast_items', input, { actor, orgId }))),
      setItem: os.financeCashForecast.setItem.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.cash_forecast_item_set', input, { actor, orgId }))),
      removeItem: os.financeCashForecast.removeItem.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.cash_forecast_item_remove', input, { actor, orgId }))),
    },
    // The three money tiles on Home (#4785): finance.home_money answers `available: false` for a member who may not see the org's money totals.
    financeHomeMoney: {
      get: os.financeHomeMoney.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FinanceHomeMoney>('finance.home_money', input, { actor, orgId }))),
    },
    financeBooksHealth: {
      summary: os.financeBooksHealth.summary.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FinanceBooksHealthResult>('finance.books_health.summary', input, { actor, orgId }))),
    },
    financeOverview: {
      get: os.financeOverview.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FinanceOverview>('finance.overview', input, { actor, orgId }))),
      // The sentence is asked of the model outside any transaction, from the figures the overview read in the member's own one (their legal entities only).
      explain: os.financeOverview.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeOverviewAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, text: null },
            read: () => runtime.query<FinanceOverview>('finance.overview', ask, { actor, orgId }),
            explain: (overview) => explainOverview(financeOverviewAi, orgId, actor.userId, overview, lang ?? 'vi'),
          });
        }),
      ),
    },
    financeWorkbench: {
      summary: os.financeWorkbench.summary.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<FinanceWorkbenchSummary>('finance.workbench.summary', input ?? {}, { actor, orgId }),
        ),
      ),
    },
    financeRiskControl: {
      summary: os.financeRiskControl.summary.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<FinanceRiskControlSummary>('finance.risk_control.summary', input, { actor, orgId }),
        ),
      ),
    },
    financeRecovery: {
      voidedList: os.financeRecovery.voidedList.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<FinanceRecoveryVoidedListResult>('finance.recovery.voided_list', input ?? {}, { actor, orgId }),
        ),
      ),
    },
    advanceRequests: {
      create: os.advanceRequests.create.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.advance_request.create', input, { actor, orgId })),
      ),
      cancel: os.advanceRequests.cancel.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.advance_request.cancel', input, { actor, orgId })),
      ),
      list: os.advanceRequests.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.advance_request.list', input ?? {}, { actor, orgId })),
      ),
      get: os.advanceRequests.get.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.advance_request.get', input, { actor, orgId })),
      ),
    },
    expenseClaims: {
      create: os.expenseClaims.create.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.expense_claim.create', input, { actor, orgId })),
      ),
      cancel: os.expenseClaims.cancel.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.expense_claim.cancel', input, { actor, orgId })),
      ),
      list: os.expenseClaims.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.expense_claim.list', input ?? {}, { actor, orgId })),
      ),
      get: os.expenseClaims.get.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.expense_claim.get', input, { actor, orgId })),
      ),
    },
    financeMonthClose: {
      get: os.financeMonthClose.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<MonthClose>('finance.month_close', input, { actor, orgId }))),
      // The note is asked of the model outside any transaction, from which items the checklist found open in the member's own one (their legal entities only).
      explain: os.financeMonthClose.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeMonthCloseAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, text: null, order: [] },
            read: () => runtime.query<MonthClose>('finance.month_close', ask, { actor, orgId }),
            explain: (checklist) => explainMonthClose(financeMonthCloseAi, orgId, actor.userId, checklist, lang ?? 'vi'),
          });
        }),
      ),
    },
    financePeriodic: {
      checklist: os.financePeriodic.checklist.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query<FinancePeriodicChecklist>('finance.periodic.checklist', input, { actor, orgId })),
      ),
    },
    financeCosting: {
      profitability: os.financeCosting.profitability.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<CostingProfitabilityReportOut>('finance.costing.profitability', input, { actor, orgId }),
        ),
      ),
    },
    financeMonthEnd: {
      crossAudit: os.financeMonthEnd.crossAudit.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          monthEndReportCache.getOrCompute(
            { kind: 'tax_risk_audit', orgId, userId: actor.userId, legalEntityId: input.legalEntityId, month: input.month },
            () => runtime.query<TaxRiskAuditReport>('finance.tax_risk_audit.period', input, { actor, orgId }),
            () => runtime.query('finance.explain.access', input.legalEntityId === undefined ? {} : { legalEntityId: input.legalEntityId }, { actor, orgId }),
          ),
        ),
      ),
      supplierRisk: os.financeMonthEnd.supplierRisk.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<SupplierRiskScanResult>('finance.supplier_risk.scan', input, { actor, orgId }),
        ),
      ),
      supplierRiskSummary: os.financeMonthEnd.supplierRiskSummary.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { month, legalEntityId, lang } = input;
          const scan = await runtime.query<SupplierRiskScanResult>(
            'finance.supplier_risk.scan',
            { month, ...(legalEntityId ? { legalEntityId } : {}) },
            { actor, orgId },
          );
          const ai = await withKillSwitchOff(runtime, { actor, orgId }, financeSupplierRiskSummaryAi);
          return explainSupplierRiskSummary(ai, orgId, actor.userId, month, scan, lang ?? 'vi');
        }),
      ),
      managerialPnl: os.financeMonthEnd.managerialPnl.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          monthEndReportCache.getOrCompute(
            { kind: 'managerial_pnl', orgId, userId: actor.userId, legalEntityId: input.legalEntityId, month: input.month, topLimit: input.topLimit },
            () => runtime.query<ManagerialPnlReport>('finance.managerial_pnl.period', input, { actor, orgId }),
            () => runtime.query('finance.explain.access', input.legalEntityId === undefined ? {} : { legalEntityId: input.legalEntityId }, { actor, orgId }),
          ),
        ),
      ),
      summary: os.financeMonthEnd.summary.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, month, legalEntityId } = input;
          const verifyAccess = () =>
            runtime.query('finance.explain.access', legalEntityId === undefined ? {} : { legalEntityId }, { actor, orgId });
          const [audit, pnl, receipts] = await Promise.all([
            monthEndReportCache.getOrCompute(
              { kind: 'tax_risk_audit', orgId, userId: actor.userId, legalEntityId, month },
              () => runtime.query<TaxRiskAuditReport>('finance.tax_risk_audit.period', { month, legalEntityId }, { actor, orgId }),
              verifyAccess,
            ),
            monthEndReportCache.getOrCompute(
              { kind: 'managerial_pnl', orgId, userId: actor.userId, legalEntityId, month },
              () => runtime.query<ManagerialPnlReport>('finance.managerial_pnl.period', { month, legalEntityId }, { actor, orgId }),
              verifyAccess,
            ),
            runtime.query<TaxFilingReceiptListResult>('finance.tax_filing_receipt.list', { period: month, legalEntityId }, { actor, orgId }),
          ]);
          const summaryAi = await withKillSwitchOff(runtime, { actor, orgId }, financeMonthEndSummaryAi);
          return explainMonthEndSummary(
            summaryAi,
            orgId,
            actor.userId,
            audit,
            pnl,
            receipts.filingStatus ?? 'not_filed',
            lang ?? 'vi',
          );
        }),
      ),
      recordTaxRiskExplanation: os.financeMonthEnd.recordTaxRiskExplanation.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const result = await runtime.execute<TaxRiskExplanationRecordResult>(
            'finance.tax_risk_explanation.record',
            input,
            { actor, orgId },
          );
          monthEndReportCache.invalidate(orgId, input.period);
          return result;
        }),
      ),
      taxRiskExplanationHistory: os.financeMonthEnd.taxRiskExplanationHistory.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<TaxRiskExplanationHistoryResult>(
            'finance.tax_risk_explanation.history',
            input,
            { actor, orgId },
          ),
        ),
      ),
      draftExplanation: os.financeMonthEnd.draftExplanation.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { period, legalEntityId, findingKey, lang } = input;
          const verifyAccess = () =>
            runtime.query('finance.explain.access', legalEntityId === undefined ? {} : { legalEntityId }, { actor, orgId });
          const audit = await monthEndReportCache.getOrCompute(
            { kind: 'tax_risk_audit', orgId, userId: actor.userId, legalEntityId, month: period },
            () => runtime.query<TaxRiskAuditReport>('finance.tax_risk_audit.period', { month: period, legalEntityId }, { actor, orgId }),
            verifyAccess,
          );
          const finding = audit.findings.find((f) => (f.findingKey ?? `${f.pair}:${f.code}`) === findingKey);
          if (!finding) {
            throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy phát hiện rủi ro thuế tương ứng trong kỳ');
          }
          const draftAi = await withKillSwitchOff(runtime, { actor, orgId }, financeTaxRiskExplanationDraftAi);
          return draftTaxRiskExplanation(draftAi, orgId, actor.userId, audit, finding, lang ?? 'vi');
        }),
      ),
      taxBrief: os.financeMonthEnd.taxBrief.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<OwnerTaxBriefPeriodResult>('finance.tax_brief.period', input, { actor, orgId }),
        ),
      ),
      taxBriefNote: os.financeMonthEnd.taxBriefNote.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { period, legalEntityId, lang } = input;
          const brief = await runtime.query<OwnerTaxBriefPeriodResult>(
            'finance.tax_brief.period',
            { period, ...(legalEntityId ? { legalEntityId } : {}) },
            { actor, orgId },
          );
          const noteAi = await withKillSwitchOff(runtime, { actor, orgId }, financeOwnerTaxBriefAi);
          return draftOwnerTaxBriefNote(noteAi, orgId, actor.userId, brief, lang ?? 'vi');
        }),
      ),
      confirmTaxBrief: os.financeMonthEnd.confirmTaxBrief.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const result = await runtime.execute<OwnerTaxBriefConfirmResult>('finance.tax_brief.confirm', input, { actor, orgId });
          monthEndReportCache.invalidate(orgId, input.period);
          return result;
        }),
      ),
      carryForwardList: os.financeMonthEnd.carryForwardList.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<CarryForwardListResult>('finance.carry_forward.list', input, { actor, orgId }),
        ),
      ),
      resolveCarryForward: os.financeMonthEnd.resolveCarryForward.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.execute<CarryForwardResolveResult>('finance.carry_forward.resolve', input, { actor, orgId }),
        ),
      ),
      taxFilingReceipts: {
        record: os.financeMonthEnd.taxFilingReceipts.record.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const result = await runtime.execute<TaxFilingReceiptRecordResult>('finance.tax_filing_receipt.record', input, { actor, orgId });
            monthEndReportCache.invalidate(orgId, input.period, input.legalEntityId);
            return result;
          }),
        ),
        list: os.financeMonthEnd.taxFilingReceipts.list.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) =>
            runtime.query<TaxFilingReceiptListResult>('finance.tax_filing_receipt.list', input, { actor, orgId }),
          ),
        ),
        download: os.financeMonthEnd.taxFilingReceipts.download.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const meta = await runtime.query<TaxFilingReceiptMeta>('finance.tax_filing_receipt.meta', input, { actor, orgId });
            // Defense-in-depth (#8257): enforce kernel.file.get (can_read_sign_file + original_deleted_at) and
            // exact file ID + SHA-256 + storage binding at the RPC edge before reading bytes.
            const file = await runtime.query<{
              id: string;
              sha256: string;
              storage_key: string;
              generation: string | null;
              size_bytes: string;
              source: string;
            }>('kernel.file.get', { id: meta.fileId }, { actor, orgId });
            if (
              file.id.toLowerCase() !== meta.fileId.toLowerCase() ||
              !isAllowedReceiptFileSource(file.source) ||
              file.sha256.toLowerCase() !== meta.sha256.toLowerCase() ||
              file.storage_key !== meta.storageKey ||
              file.generation !== meta.generation ||
              Number(file.size_bytes) !== meta.sizeBytes
            ) {
              throw new DomainError('FORBIDDEN', 403, 'Tệp biên nhận nộp thuế không khớp với bản lưu trữ hợp lệ');
            }
            if (!store) {
              throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Kho lưu trữ tệp chưa sẵn sàng');
            }
            const bytes = await readVerifiedTaxFilingReceipt(store, {
              ...meta,
              sha256: file.sha256.toLowerCase(),
              storageKey: file.storage_key,
              generation: file.generation,
            });
            return {
              receiptId: meta.receiptId,
              fileName: meta.fileName,
              contentType: meta.contentType,
              sizeBytes: meta.sizeBytes,
              sha256: file.sha256.toLowerCase(),
              contentBase64: Buffer.from(bytes).toString('base64'),
            };
          }),
        ),
        parse: os.financeMonthEnd.taxFilingReceipts.parse.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const target = await runtime.query<TaxFilingReceiptParseTarget>('finance.tax_filing_receipt.parse', input, { actor, orgId });
            const limit = receiptParsesPerOrg.take(orgId);
            if (!limit.allowed) {
              throw new DomainError('RATE_LIMITED', 429, 'Đã đọc quá nhiều biên nhận trong phút này; hãy đợi một lát rồi thử lại', {
                retryAfterSeconds: limit.retryAfterSeconds,
              });
            }
            // Defense-in-depth (#8257, #10904): enforce kernel.file.get and exact file ID + SHA-256 + storage binding at the RPC edge.
            const file = await runtime.query<{
              id: string;
              sha256: string;
              storage_key: string;
              generation: string | null;
              size_bytes: string;
              source: string;
            }>('kernel.file.get', { id: target.fileId }, { actor, orgId });
            if (
              file.id.toLowerCase() !== target.fileId.toLowerCase() ||
              !isAllowedReceiptFileSource(file.source) ||
              file.sha256.toLowerCase() !== target.sha256.toLowerCase() ||
              file.storage_key !== target.storageKey ||
              file.generation !== target.generation ||
              Number(file.size_bytes) !== target.sizeBytes
            ) {
              throw new DomainError('FORBIDDEN', 403, 'Tệp biên nhận nộp thuế không khớp với bản lưu trữ hợp lệ');
            }
            if (!store) {
              throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Kho lưu trữ tệp chưa sẵn sàng');
            }
            const extractClient = extract ?? getRuntimeExtractClient(runtime);
            return parseUploadedTaxFilingReceipt(
              { store, ...(extractClient ? { extract: extractClient } : {}) },
              {
                ...target,
                sha256: file.sha256.toLowerCase(),
                storageKey: file.storage_key,
                generation: file.generation,
              },
            );
          }),
        ),
      },
    },
    financeBadDebtProvision: {
      get: os.financeBadDebtProvision.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.bad_debt.provision', input, { actor, orgId }))),
    },
    financeFxRevaluation: {
      get: os.financeFxRevaluation.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FxRevaluation>('finance.fx.revaluation', input, { actor, orgId }))),
    },
    financeFxRates: {
      reference: os.financeFxRates.reference.handler(({ context, input }) =>
        guard(async () => {
          if (!finance) throw new ORPCError('NOT_FOUND', { status: 404, message: 'Mô-đun tài chính chưa được bật' });
          // Resolve membership and role in a short DB read; outbound HTTP fetch runs strictly outside any DB transaction.
          const membership = await resolveMembership(runtime, context.user, context.orgSlug);
          return lookupFxRates({
            source: input.source,
            ...(input.currencies ? { currencies: input.currencies } : {}),
            ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {}),
            actorRole: membership.role,
          });
        }),
      ),
    },
    financeYearEnd: {
      get: os.financeYearEnd.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<YearEnd>('finance.year_end', input, { actor, orgId }))),
      // The note is asked of the model outside any transaction, from which items the checklist found open and ready in the member's own one (their legal entities only).
      explain: os.financeYearEnd.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeYearEndAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, text: null, order: [] },
            read: () => runtime.query<YearEnd>('finance.year_end', ask, { actor, orgId }),
            explain: (checklist) => explainYearEnd(financeYearEndAi, orgId, actor.userId, checklist, lang ?? 'vi'),
          });
        }),
      ),
    },
    // "Ask the books in plain words" (#5181): the coworker only chooses a report and a kind of period; the report is then read as the asking member, in their own transaction, so the read's own role list, scope and refusal apply unchanged.
    financeAskBooks: {
      ask: os.financeAskBooks.ask.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const askQuery: AskBooksQuery = <T>(name: string, ask: Record<string, unknown>) => runtime.query<T>(name, ask, { actor, orgId });
          const askAi = input.pick ? financeAskBooksAi : await withKillSwitchOff(runtime, { actor, orgId }, financeAskBooksAi);
          return askBooks(
            askAi,
            askQuery,
            orgId,
            actor.userId,
            input,
            undefined,
            undefined,
            () => askBooksFiscalYearEndMonth(askQuery, input.legalEntityId),
          );
        }),
      ),
    },
    financeExpenseVariance: {
      get: os.financeExpenseVariance.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FinanceExpenseVariance>('finance.expense_variance', input, { actor, orgId }))),
      // The notes are asked of the model outside any transaction, from the flagged lines the variance read in the member's own one (their legal entities only).
      explain: os.financeExpenseVariance.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeExpenseVarianceAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, notes: [] },
            read: () => runtime.query<FinanceExpenseVariance>('finance.expense_variance', ask, { actor, orgId }),
            explain: (variance) => explainExpenseVariance(financeExpenseVarianceAi, orgId, actor.userId, variance, lang ?? 'vi'),
          });
        }),
      ),
    },
    financeExpenseBudgets: {
      get: os.financeExpenseBudgets.get.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query<FinanceExpenseBudgets>('finance.expense_budgets.get', input, { actor, orgId })),
      ),
      explain: os.financeExpenseBudgets.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          const budgets = await runtime.query<FinanceExpenseBudgets>('finance.expense_budgets.get', ask, { actor, orgId });
          const budgetAi = await withKillSwitchOff(runtime, { actor, orgId }, financeBudgetAlertAi);
          return explainBudgetAlert(budgetAi, orgId, actor.userId, budgets, lang ?? 'vi');
        }),
      ),
      set: os.financeExpenseBudgets.set.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute<FinanceExpenseBudgetSaved>('finance.expense_budget.set', input, { actor, orgId })),
      ),
      resetDefaults: os.financeExpenseBudgets.resetDefaults.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute<FinanceExpenseBudgetResetDefaultsResult>('finance.expense_budget.reset_defaults', input, { actor, orgId })),
      ),
      templatesList: os.financeExpenseBudgets.templatesList.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query<FinanceRecurringExpenseTemplatesList>('finance.recurring_expense_templates.list', input, { actor, orgId })),
      ),
      templateSet: os.financeExpenseBudgets.templateSet.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute<FinanceRecurringExpenseTemplateSaved>('finance.recurring_expense_template.set', input, { actor, orgId })),
      ),
      templateRemove: os.financeExpenseBudgets.templateRemove.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute<FinanceRecurringExpenseTemplateRemoved>('finance.recurring_expense_template.remove', input, { actor, orgId })),
      ),
      generateDrafts: os.financeExpenseBudgets.generateDrafts.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute<FinanceRecurringExpenseGenerateDraftsResult>('finance.recurring_expense.generate_drafts', input, { actor, orgId })),
      ),
    },
    financeUnusualEntries: {
      get: os.financeUnusualEntries.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FinanceUnusualEntries>('finance.unusual_entries.list', input, { actor, orgId }))),
      // The notes are asked of the model outside any transaction, from the hits the review read in the member's own one (their legal entities only).
      explain: os.financeUnusualEntries.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeUnusualEntriesAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, notes: [] },
            read: () => runtime.query<FinanceUnusualEntries>('finance.unusual_entries.list', ask, { actor, orgId }),
            explain: (review) => explainUnusualEntries(financeUnusualEntriesAi, orgId, actor.userId, review, lang ?? 'vi'),
          });
        }),
      ),
      // A person marks one hit as reviewed: an audited, idempotent command that touches no ledger table.
      review: os.financeUnusualEntries.review.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.unusual_entries.review', input, { actor, orgId }))),
    },
    financeQuarterSummary: {
      get: os.financeQuarterSummary.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FinanceQuarterSummary>('finance.quarter_summary', input, { actor, orgId }))),
      // The sentences are asked of the model outside any transaction, from the figures the summary read in the member's own one (their legal entities only); code picks the rows and the model is told labels only.
      explain: os.financeQuarterSummary.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeQuarterSummaryAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, notes: [] },
            read: () => runtime.query<FinanceQuarterSummary>('finance.quarter_summary', ask, { actor, orgId }),
            explain: (summary) => explainQuarterSummary(financeQuarterSummaryAi, orgId, actor.userId, summary, lang ?? 'vi'),
          });
        }),
      ),
    },
    financeStaffAdvances: {
      get: os.financeStaffAdvances.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.advance.list', input, { actor, orgId }))),
      settleCandidates: os.financeStaffAdvances.settleCandidates.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.advance.settle_candidates', input, { actor, orgId })),
      ),
      // Runs the read-only candidate query first so the DB transaction closes before the metered LLM call starts.
      prepareSettle: os.financeStaffAdvances.prepareSettle.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query("finance.advance.prepare_settlement", input, { actor, orgId }))
      ),
      proposeSettle: os.financeStaffAdvances.proposeSettle.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const source = await runtime.query<AdvanceSettleCandidates>(
            'finance.advance.settle_candidates',
            {
              partyId: input.partyId,
              ...(input.asOf !== undefined ? { asOf: input.asOf } : {}),
              ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
            },
            { actor, orgId },
          );
          const advanceSettle = await withKillSwitchOff(runtime, { actor, orgId }, financeAdvanceSettleAi);
          return proposeAdvanceSettle(advanceSettle, orgId, actor.userId, source, input.language);
        }),
      ),
    },
    financeDebtOffset: {
      candidates: os.financeDebtOffset.candidates.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query("finance.debt_offset.candidates", input, { actor, orgId }))),
      propose: os.financeDebtOffset.propose.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query("finance.debt_offset.propose", input, { actor, orgId }))),
    },
    financeIntake: {
      batchCreate: os.financeIntake.batchCreate.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.intake.batch_create', input, { actor, orgId })),
      ),
      batchList: os.financeIntake.batchList.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.intake.batch_list', input, { actor, orgId })),
      ),
      batchGet: os.financeIntake.batchGet.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.intake.batch_get', input, { actor, orgId })),
      ),
      itemAdd: os.financeIntake.itemAdd.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { language, ...cmdInput } = input;
          const added = await runtime.execute<{
            item: IntakeItemContract;
            needsAiTier2: boolean;
            ownTaxCodes: string[];
          }>('finance.intake.item_add', cmdInput, { actor, orgId });
          if (!added.needsAiTier2) {
            return { item: added.item, aiStatus: 'not_needed' as const };
          }
          const killCheck = await runtime.query<{ stopped: boolean }>('finance.ly_ops.kill_switch.check', {}, { actor, orgId });
          if (killCheck.stopped) {
            return { item: added.item, aiStatus: 'off' as const };
          }
          // Tier 2 Ly AI fallback runs strictly outside any DB transaction.
          const aiRes = await runIntakeTier2Ai(financeIntakeAi, orgId, actor.userId, {
            filename: added.item.filename,
            contentType: added.item.contentType,
            ...(input.extractedHeaders ? { extractedHeaders: input.extractedHeaders } : {}),
            ...(input.extractedSnippet ? { extractedSnippet: input.extractedSnippet } : {}),
            ownTaxCodes: added.ownTaxCodes,
            language: language ?? 'vi',
          });
          if (aiRes.aiStatus === 'ok' && aiRes.targetKind && aiRes.reason) {
            const applyPayload = {
              itemId: added.item.id,
              targetKind: aiRes.targetKind,
              direction: aiRes.direction,
              confidenceTier: aiRes.confidenceTier,
              reason: aiRes.reason,
            };
            try {
              const updated = await withIntakeAiApplyAuth(
                { orgId, userId: actor.userId, ...applyPayload },
                () => runtime.execute<IntakeItemContract>('finance.intake.item_apply_ai', applyPayload, { actor, orgId }),
              );
              return { item: updated, aiStatus: 'ok' as const };
            } catch (err) {
              if (err instanceof DomainError && err.code === 'FORBIDDEN' && err.details?.reason === 'kill_switch') {
                return { item: added.item, aiStatus: 'off' as const };
              }
              if (err instanceof DomainError && err.code === 'INVALID') {
                return { item: added.item, aiStatus: 'failed' as const };
              }
              throw err;
            }
          }
          return { item: added.item, aiStatus: aiRes.aiStatus };
        }),
      ),
      reclassify: os.financeIntake.reclassify.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.intake.reclassify', input, { actor, orgId })),
      ),
      approveBatch: os.financeIntake.approveBatch.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.intake.approve_batch', input, { actor, orgId })),
      ),
      ruleList: os.financeIntake.ruleList.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.intake.rule_list', input, { actor, orgId })),
      ),
      ruleDelete: os.financeIntake.ruleDelete.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.intake.rule_delete', input, { actor, orgId })),
      ),
      matchInvoiceAdjustment: os.financeIntake.matchInvoiceAdjustment.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.invoice.adjustment_match', input, { actor, orgId })),
      ),
      efficiencySummary: os.financeIntake.efficiencySummary.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.ai_efficiency.summary', input, { actor, orgId })),
      ),
    },
    financeLy: {
      // Natural-language Ly action drafts (Wave 68a, #8065): strictly read-only + out-of-transaction metered AI fallback; ZERO Runtime.execute() writes.
      draftAction: os.financeLy.draftAction.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const todayIso = vietnamToday();
          const tier1 = parseLyActionDraftDeterministic(input.prompt, todayIso);
          let draft: LyActionDraft | null = tier1;
          let aiStatus: 'not_needed' | 'ok' | 'off' | 'budget_exceeded' | 'failed' = 'not_needed';

          if (!draft) {
            if (input.deterministicOnly) {
              return { draft: null, aiStatus: 'off' as const };
            }
            const killCheck = await runtime.query<{ stopped: boolean }>('finance.ly_ops.kill_switch.check', {}, { actor, orgId });
            if (killCheck.stopped) {
              return { draft: null, aiStatus: 'off' as const };
            }
            const aiRes = await runLyActionDraftTier2Ai(financeLyDraftAi, orgId, actor.userId, {
              prompt: input.prompt,
              todayIso,
              language: input.language ?? 'vi',
            });
            aiStatus = aiRes.aiStatus;
            draft = aiRes.draft;
          }

          if (draft && draft.prefill.partyQuery && !draft.prefill.partyId) {
            try {
              const matches = await runtime.query<Array<{ id: string; name: string }>>(
                'finance.vendors.list',
                { q: draft.prefill.partyQuery.slice(0, 100), all: true },
                { actor, orgId },
              );
              const first = Array.isArray(matches) && matches.length > 0 ? matches[0] : null;
              if (first && typeof first.id === 'string' && typeof first.name === 'string') {
                draft = {
                  ...draft,
                  prefill: {
                    ...draft.prefill,
                    partyId: first.id,
                    partyName: first.name.slice(0, 200),
                  },
                };
              }
            } catch {
              // Read-only counterparty enrichment is best-effort; never fail the draft if lookup is restricted.
            }
          }

          return { draft, aiStatus };
        }),
      ),
    },
    financeReceivableReview: {
      get: os.financeReceivableReview.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.receivable.review', input, { actor, orgId }))),
    },
    financeSalesOrders: {
      settlement: os.financeSalesOrders.settlement.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.sales_order.settlement', input, { actor, orgId }))),
    },
    financeCitEstimate: {
      get: os.financeCitEstimate.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FinanceCitEstimate>('finance.cit.estimate', input, { actor, orgId }))),
      // The text is asked of the model outside any transaction, from the figures the worksheet read in the member's own one (their legal entities only); the model is told the worksheet's own result and nothing else.
      setYearInput: os.financeCitEstimate.setYearInput.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.cit.year_input.set', input, { actor, orgId }))),
      explain: os.financeCitEstimate.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeCitEstimateAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, text: null },
            read: () => runtime.query<FinanceCitEstimate>('finance.cit.estimate', ask, { actor, orgId }),
            explain: (estimate) => explainCitEstimate(financeCitEstimateAi, orgId, actor.userId, estimate, lang ?? 'vi'),
          });
        }),
      ),
    },
    financeTax: {
      form01Tndn: os.financeTax.form01Tndn.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<Form01TndnContractReport>('finance.tax.form_01_tndn', input, { actor, orgId }),
        ),
      ),
      fctPeriod: os.financeTax.fctPeriod.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) =>
          runtime.query<FctPeriodReportContract>('finance.fct.period', input, { actor, orgId }),
        ),
      ),
      fctSuggest: os.financeTax.fctSuggest.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { language, ...periodAsk } = input;
          const report = await runtime.query<FctPeriodReportContract>('finance.fct.period', periodAsk, { actor, orgId });
          const classifyAi = await withKillSwitchOff(runtime, { actor, orgId }, financeFctClassifyAi);
          return suggestFctClassifications(
            classifyAi,
            orgId,
            actor.userId,
            report.legalEntityId,
            report.candidates,
            language ?? 'vi',
          );
        }),
      ),
      fctUpsert: os.financeTax.fctUpsert.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          const result = await runtime.execute<FctAssessmentViewContract>('finance.fct.upsert', rest, { actor, orgId, idempotencyKey });
          monthEndReportCache.invalidate(orgId, undefined, result.legalEntityId);
          return result;
        }),
      ),
      fctVoid: os.financeTax.fctVoid.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          const result = await runtime.execute<FctVoidResultContract>('finance.fct.void', rest, { actor, orgId, idempotencyKey });
          monthEndReportCache.invalidate(orgId, undefined, input.legalEntityId);
          return result;
        }),
      ),
      taxCalendarHub: os.financeTax.taxCalendarHub.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => loadEnrichedTaxCalendarHub(orgId, actor, input)),
      ),
      taxCalendarBrief: os.financeTax.taxCalendarBrief.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...hubInput } = input;
          const enriched = await loadEnrichedTaxCalendarHub(orgId, actor, hubInput as TaxCalendarHubInput);
          const briefAi = await withKillSwitchOff(runtime, { actor, orgId }, financeTaxCalendarBriefAi);
          return explainTaxCalendarBrief(briefAi, orgId, actor.userId, enriched, lang ?? 'vi');
        }),
      ),
    },
    supplierBank: {
      list: os.supplierBank.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.supplier_bank_account.list', input, { actor, orgId }))),
      add: os.supplierBank.add.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.supplier_bank_account.add', input, { actor, orgId }))),
      replace: os.supplierBank.replace.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.supplier_bank_account.replace', input, { actor, orgId }))),
      retire: os.supplierBank.retire.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.supplier_bank_account.retire', input, { actor, orgId }))),
      erase: os.supplierBank.erase.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.supplier_bank_account.erase', input, { actor, orgId }))),
    },
    supplierPayment: {
      payable: os.supplierPayment.payable.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.supplier_payment.payable', input, { actor, orgId }))),
      // The facts are summed here from the list read in the caller's own transaction, so what the model is told comes from the books, never from the caller; the sentence is a read and asks for nothing.
      payableLine: os.supplierPayment.payableLine.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const list = await runtime.query<SupplierPayableList>('finance.supplier_payment.payable', {}, { actor, orgId });
          const payableAi = await withKillSwitchOff(runtime, { actor, orgId }, financeSupplierPayableLineAi);
          return explainSupplierPayableLine(payableAi, orgId, actor.userId, list, input.lang ?? 'vi');
        }),
      ),
      list: os.supplierPayment.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.supplier_payment.list', input, { actor, orgId }))),
      confirmAccount: os.supplierPayment.confirmAccount.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.supplier_payment.confirm_account', input, { actor, orgId }))),
      cancel: os.supplierPayment.cancel.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.supplier_payment.cancel', input, { actor, orgId }))),
      vietqr: os.supplierPayment.vietqr.handler(({ context, input }) => {
        context.resHeaders?.set('cache-control', 'private, no-store');
        return inFinance(context, (orgId, actor) => runtime.query('finance.supplier_payment.vietqr.get', input, { actor, orgId }));
      }),
      confirmVietqrHandover: os.supplierPayment.confirmVietqrHandover.handler(({ context, input }) => {
        context.resHeaders?.set('cache-control', 'private, no-store');
        return inFinance(context, (orgId, actor) => runtime.execute('finance.supplier_payment.vietqr.confirm_handover', input, { actor, orgId }));
      }),
    },
    paymentCollection: {
      createIntent: os.paymentCollection.createIntent.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.payment_collection.create_intent', input, { actor, orgId })),
      ),
      cancelIntent: os.paymentCollection.cancelIntent.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.payment_collection.cancel_intent', input, { actor, orgId })),
      ),
      listIntents: os.paymentCollection.listIntents.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.payment_collection.list_intents', input ?? {}, { actor, orgId })),
      ),
      assignVa: os.paymentCollection.assignVa.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.payment_collection.assign_va', input, { actor, orgId })),
      ),
      closeVa: os.paymentCollection.closeVa.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.payment_collection.close_va', input, { actor, orgId })),
      ),
      listVas: os.paymentCollection.listVas.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.payment_collection.list_vas', input ?? {}, { actor, orgId })),
      ),
    },
    paymentReminders: {
      list: os.paymentReminders.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.payment_reminders.list', input ?? {}, { actor, orgId })),
      ),
      draft: os.paymentReminders.draft.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.payment_reminder.draft', input, { actor, orgId })),
      ),
      send: os.paymentReminders.send.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const sent = await runtime.execute<PaymentReminderSent>('finance.payment_reminder.send', input, { actor, orgId });
          if (input.channel === 'zalo_oa' && sent.status === 'queued' && sent.logId) {
            const systemActor = { type: 'system' as const, component: 'finance.payment_reminder.zalo' };
            const settleFailed = async (): Promise<PaymentReminderSent> => {
              await runtime
                .execute(
                  'finance.payment_reminder.zalo_settle',
                  { logId: sent.logId, status: 'failed', externalMessageId: null },
                  { actor: systemActor, orgId },
                )
                .catch(() => {});
              return { ...sent, status: 'failed', externalMessageId: null };
            };
            if (!channels?.broker || channels.broker.id === 'none') {
              return settleFailed();
            }
            try {
              const target = await runtime.query<{ connectionId: string; recipientId: string } | null>(
                'finance.payment_reminder.zalo_target',
                { partyId: input.partyId },
                { actor: systemActor, orgId },
              );
              if (!target) {
                return settleFailed();
              }
              const draft = await runtime.query<PaymentReminderDraft>(
                'finance.payment_reminder.draft',
                {
                  partyId: input.partyId,
                  ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
                  ...(input.stage ? { stage: input.stage } : {}),
                },
                { actor, orgId },
              );
              // Re-verify against the exact approved snapshot so books changes between send and delivery never alter figures.
              if (
                draft.invoiceKey !== input.invoiceKey ||
                draft.total !== input.total ||
                draft.level !== input.level ||
                (input.stage !== undefined && draft.stage !== input.stage)
              ) {
                return settleFailed();
              }
              const text = formatZaloReminderText({
                greeting: input.greeting,
                lead: input.lead,
                closing: input.closing,
                draft,
                payToId: input.payToId,
              });
              const delivered = await deliverZaloPaymentReminder(
                { runtime, broker: channels.broker, ...(channels.oauthHub ? { oauthHub: channels.oauthHub } : {}) },
                { orgId, logId: sent.logId, connectionId: target.connectionId, recipientId: target.recipientId, text },
              );
              return { ...sent, status: delivered.status, externalMessageId: delivered.externalMessageId };
            } catch {
              return settleFailed();
            }
          }
          return sent;
        }),
      ),
      // The wording is asked of the model outside any transaction, from the facts the draft read in the member's own one (their legal entities only).
      wording: os.paymentReminders.wording.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const draft = await runtime.query<PaymentReminderDraft>(
            'finance.payment_reminder.draft',
            {
              partyId: input.partyId,
              ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
              ...(input.stage ? { stage: input.stage } : {}),
            },
            { actor, orgId },
          );
          const wordingAi = await withKillSwitchOff(runtime, { actor, orgId }, reminderAi);
          return wordReminder(
            wordingAi,
            orgId,
            actor.userId,
            {
              level: draft.noticeLevel ?? draft.level,
              stage: draft.stage ?? 'overdue',
              channel: input.channel ?? 'email',
              lang: draft.lang,
              org: draft.org,
            },
            input.hint,
          );
        }),
      ),
      settings: {
        get: os.paymentReminders.settings.get.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.collection_setting.get', {}, { actor, orgId }))),
        set: os.paymentReminders.settings.set.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.collection_setting.set', input, { actor, orgId }))),
      },
      customer: {
        list: os.paymentReminders.customer.list.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.customer_collection.list', {}, { actor, orgId }))),
        get: os.paymentReminders.customer.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.customer_collection.get', input, { actor, orgId }))),
        set: os.paymentReminders.customer.set.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.customer_collection.set', input, { actor, orgId }))),
      },
    },
    household: {
      profile: os.household.profile.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.profile_get', input, { actor, orgId }))),
      profileSet: os.household.profileSet.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.household.profile_set', input, { actor, orgId }))),
      rules: os.household.rules.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.rules', input ?? {}, { actor, orgId }))),
      s1a: os.household.s1a.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.s1a', input, { actor, orgId }))),
      cnkd: os.household.cnkd.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.cnkd', input, { actor, orgId }))),
      taxCalendar: os.household.taxCalendar.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.tax_calendar', input, { actor, orgId }))),
      qtt: os.household.qtt.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.qtt', input, { actor, orgId }))),
      qttExpenseOverride: os.household.qttExpenseOverride.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.household.qtt_expense_override', input, { actor, orgId })),
      ),
      // The plain-words explanation is asked of the model outside any transaction, from the worksheet result read in the member's own transaction (zero PII).
      qttExplain: os.household.qttExplain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeHouseholdQttAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, text: null },
            read: () => runtime.query<HouseholdQtt>('finance.household.qtt', ask, { actor, orgId }),
            explain: (sheet) => explainHouseholdQtt(financeHouseholdQttAi, orgId, actor.userId, ask.legalEntityId, sheet, lang ?? 'vi'),
          });
        }),
      ),
      s2a: os.household.s2a.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.s2a', input, { actor, orgId }))),
      s2b: os.household.s2b.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.s2b', input, { actor, orgId }))),
      s2c: os.household.s2c.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.s2c', input, { actor, orgId }))),
      s2d: os.household.s2d.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.s2d', input, { actor, orgId }))),
      s2e: os.household.s2e.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.household.s2e', input, { actor, orgId }))),
    },
    einvoice: {
      status: os.einvoice.status.handler(async () => ({ sandbox: Boolean(einvoiceProviderOf('sandbox')) })),
      // What the connect form may offer: the providers this deployment enabled, never a credential or a host.
      providers: os.einvoice.providers.handler(({ context }) =>
        inFinance(context, async () => Object.entries(channels?.einvoiceProviders ?? {}).map(([id, provider]) => ({ id, offline: provider.hosts.length === 0, connectFields: [...provider.connectFields] }))),
      ),
      // The org's own account at a provider (ADR-0044 point 2). The fields it types are sealed here, once; the command gets the envelope, never the secret, and only the
      // worker opens it. A provider whose signature needs the seller's own token is refused before anything is sealed.
      connections: {
        list: os.einvoice.connections.list.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice_connection.list', {}, { actor, orgId }))),
        connect: os.einvoice.connections.connect.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được nhà cung cấp hóa đơn điện tử');
            const provider = einvoiceProviderOf(input.provider);
            if (!provider || !channels) throw new DomainError('EINVOICE_DISABLED', 404, 'Nhà cung cấp hóa đơn điện tử này chưa được bật');
            if (provider.capabilities.signing === 'seller_token') {
              throw new DomainError('EINVOICE_SIGNING_TOKEN', 422, 'Nhà cung cấp này ký hóa đơn bằng chữ ký số nằm trên máy của người bán, Ludy không dùng được cách đó; hãy dùng nhà cung cấp ký trên máy chủ của họ');
            }
            const fields = Object.keys(input.fields);
            if (fields.length !== provider.connectFields.length || !provider.connectFields.every((name) => Object.hasOwn(input.fields, name))) {
              throw new DomainError('EINVOICE_FIELDS', 422, 'Hãy nhập đủ các thông tin mà nhà cung cấp yêu cầu, không thêm thông tin khác');
            }
            const seller = await runtime.query<{ legalEntityId: string; sellerTaxCode: string }>(
              'finance.einvoice_connection.target',
              { legalEntityId: input.legalEntityId, sellerTaxCode: input.sellerTaxCode },
              { actor, orgId },
            );
            const channelProvider = `einvoice_${input.provider}`;
            // The account is the entity's under this provider, so a second connect of it is the same connection. The seller's tax code is not in it, nor in the display name:
            // the channel row stays as history after a disconnect, and a household's tax code is its owner's national ID. Only the finance row holds the code, and it goes with the
            // disconnect.
            const externalAccountId = seller.legalEntityId;
            // The offline provider has no account: it is sealed with its own fixed word, so a credential row exists for the flow and holds nothing of the org's.
            const secret = provider.hosts.length === 0 ? SANDBOX_EINVOICE_SECRET : JSON.stringify(input.fields);
            const sealed = channels.broker.seal(secret, { orgId, provider: channelProvider, externalAccountId });
            const connected = await runtime.execute<{ id: string }>(
              'finance.einvoice_connection.connect',
              {
                provider: input.provider,
                legalEntityId: seller.legalEntityId,
                sellerTaxCode: seller.sellerTaxCode,
                displayName: provider.hosts.length === 0 ? 'Nhà cung cấp hóa đơn thử nghiệm' : input.provider,
                credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
              },
              { actor, orgId },
            );
            return { id: connected.id };
          }),
        ),
        test: os.einvoice.connections.test.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối hóa đơn điện tử');
            const rows = await runtime.query<EInvoiceConnection[]>('finance.einvoice_connection.list', {}, { actor, orgId });
            const row = rows.find((r) => r.id === input.id);
            if (!row) throw new DomainError('EINVOICE_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối hóa đơn điện tử này');
            const provider = einvoiceProviderOf(row.provider);
            if (!provider) throw new DomainError('EINVOICE_DISABLED', 404, 'Nhà cung cấp hóa đơn điện tử này chưa được bật');
            // The API never opens a credential: a provider that is reached over the network is tested by the worker (a later build, with its adapter). The offline
            // provider reaches no host and needs no credential, so its test runs here.
            if (provider.hosts.length > 0) throw new DomainError('EINVOICE_PROVIDER_NOT_READY', 503, 'Nhà cung cấp này chưa kiểm tra được từ màn hình, sẽ có khi bộ kết nối của nó hoàn thành');
            let state: ConnectionState;
            let templates: EInvoiceSeriesTemplate[] = [];
            try {
              state = await provider.testConnection(SANDBOX_EINVOICE_SECRET);
              if (state === 'works') templates = await provider.listTemplates(SANDBOX_EINVOICE_SECRET);
            } catch (error) {
              state = error instanceof EInvoiceProviderError && error.kind === 'credentials' ? 'wrong_credentials' : 'unreachable';
            }
            return runtime.execute('finance.einvoice_connection.record_test', { id: row.id, state, templates }, { actor, orgId });
          }),
        ),
        // Stateless pre-save probe for an unsaved e-invoice draft connection (#8836, PROBE-2): owner/admin user-only, fixed origins, zero DB writes.
        testDraft: os.einvoice.connections.testDraft.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối hóa đơn điện tử');
            const provider = einvoiceProviderOf(input.provider);
            if (!provider) throw new DomainError('EINVOICE_DISABLED', 404, 'Nhà cung cấp hóa đơn điện tử này chưa được bật');
            return probeEInvoiceDraft(
              {
                runtime,
                provider,
                limiter: connectorProbeLimiter,
                ...(channels?.connectorProbeRequest ? { request: channels.connectorProbeRequest } : {}),
                ...(channels?.connectClock ? { now: channels.connectClock } : {}),
              },
              actor,
              orgId,
              input,
            );
          }),
        ),
        disconnect: os.einvoice.connections.disconnect.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới ngắt được kết nối hóa đơn điện tử');
            const rows = await runtime.query<EInvoiceConnection[]>('finance.einvoice_connection.list', {}, { actor, orgId });
            const row = rows.find((r) => r.id === input.id);
            if (!row) return { removed: false };
            // The credential goes first: a failure after it leaves a row of a closed connection that a second disconnect removes, never a live credential with no row.
            await runtime.execute('kernel.channel.disconnect', { connectionId: row.connectionId }, { actor, orgId });
            return runtime.execute<{ removed: boolean }>('finance.einvoice_connection.unlink', { id: row.id }, { actor, orgId });
          }),
        ),
      },
      series: {
        list: os.einvoice.series.list.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice_series.list', {}, { actor, orgId }))),
        sync: os.einvoice.series.sync.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            if (!einvoiceProviderOf('sandbox')) throw new DomainError('EINVOICE_DISABLED', 404, 'Nhà cung cấp hóa đơn điện tử thử nghiệm chưa được bật');
            return runtime.execute('finance.einvoice_series.sync', input, { actor, orgId });
          }),
        ),
        setDefault: os.einvoice.series.setDefault.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.einvoice_series.set_default', input, { actor, orgId }))),
      },
      drafts: {
        list: os.einvoice.drafts.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice_draft.list', input ?? {}, { actor, orgId }))),
        listPage: os.einvoice.drafts.listPage.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.query('finance.einvoice_draft.list', { ...input, paginated: true }, { actor, orgId })),
        ),
        get: os.einvoice.drafts.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice_draft.get', input, { actor, orgId }))),
        check: os.einvoice.drafts.check.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice_draft.check', input, { actor, orgId }))),
        save: os.einvoice.drafts.save.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.einvoice_draft.save', input, { actor, orgId }))),
        fromOrder: os.einvoice.drafts.fromOrder.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('finance.einvoice.draft_from_order', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        orderLines: os.einvoice.drafts.orderLines.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice_draft.order_lines', input, { actor, orgId }))),
        delete: os.einvoice.drafts.delete.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.einvoice_draft.delete', input, { actor, orgId }))),
        startCorrection: os.einvoice.drafts.startCorrection.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.einvoice.start_correction', input, { actor, orgId }))),
        // The VAT rate a correction proposes for the nature picked (#3709): the code's proposal read in the member's own transaction, then the coworker's explanation outside any transaction.
        correctionRate: os.einvoice.drafts.correctionRate.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const proposal = await runtime.query<EInvoiceCorrectionRate>('finance.einvoice.correction_rate', input, { actor, orgId });
            const rateAi = await withKillSwitchOff(runtime, { actor, orgId }, einvoiceRateCoworker);
            return explainCorrectionRate(rateAi, orgId, actor.userId, proposal);
          }),
        ),
        // The coworker's proposal of the reason code (#3690): the source is read in the member's own transaction, the model is asked outside any transaction; the note typed is not stored.
        suggestReason: os.einvoice.drafts.suggestReason.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const source = await runtime.query<EInvoiceReasonSource>('finance.einvoice.reason_source', { originalDraftId: input.originalDraftId }, { actor, orgId });
            const reasonAi = await withKillSwitchOff(runtime, { actor, orgId }, einvoiceReasonCoworker);
            return suggestCorrectionReason(reasonAi, orgId, actor.userId, source, input);
          }),
        ),
        correctionOptions: os.einvoice.drafts.correctionOptions.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice.correction_options', input, { actor, orgId }))),
        noticeOpen: os.einvoice.drafts.noticeOpen.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.einvoice.notice_open', input, { actor, orgId }))),
        noticeStep: os.einvoice.drafts.noticeStep.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.einvoice.notice_step', input, { actor, orgId }))),
        noticeSend: os.einvoice.drafts.noticeSend.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.einvoice.notice_send', input, { actor, orgId }))),
        noticeList: os.einvoice.drafts.noticeList.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice.notice_list', input, { actor, orgId }))),
        issueRequest: os.einvoice.drafts.issueRequest.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice.issue_request', input, { actor, orgId }))),
        // The coworker's proposal for the form (#2505): the model is asked outside any transaction, from what the member's own read said it may see.
        previousInvoice: os.einvoice.drafts.previousInvoice.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.einvoice_draft.previous_invoice', input, { actor, orgId }))),
        suggest: os.einvoice.drafts.suggest.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const source = await runtime.query<EInvoiceSuggestSource>('finance.einvoice_draft.suggest_source', input, { actor, orgId });
            const draftAi = await withKillSwitchOff(runtime, { actor, orgId }, einvoiceCoworker);
            return suggestEInvoiceDraft(draftAi, orgId, actor.userId, source, input);
          }),
        ),
      },
      recurringSales: {
        list: os.einvoice.recurringSales.list.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.query('finance.recurring_sales_invoice.list', input ?? {}, { actor, orgId })),
        ),
        get: os.einvoice.recurringSales.get.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.query('finance.recurring_sales_invoice.get', input, { actor, orgId })),
        ),
        summary: os.einvoice.recurringSales.summary.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.query('finance.recurring_sales_invoice.summary', input ?? {}, { actor, orgId })),
        ),
        brief: os.einvoice.recurringSales.brief.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const { lang, ...summaryInput } = input ?? {};
            const summary = await runtime.query<RecurringSalesInvoiceSummary>(
              'finance.recurring_sales_invoice.summary',
              summaryInput,
              { actor, orgId },
            );
            const briefAi = await withKillSwitchOff(runtime, { actor, orgId }, financeRecurringSalesBriefAi);
            return explainRecurringSalesBrief(briefAi, orgId, actor.userId, summary, lang ?? 'vi');
          }),
        ),
        create: os.einvoice.recurringSales.create.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.execute('finance.recurring_sales_invoice.create', input, { actor, orgId })),
        ),
        update: os.einvoice.recurringSales.update.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.execute('finance.recurring_sales_invoice.update', input, { actor, orgId })),
        ),
        setStatus: os.einvoice.recurringSales.setStatus.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.execute('finance.recurring_sales_invoice.set_status', input, { actor, orgId })),
        ),
        delete: os.einvoice.recurringSales.delete.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.execute('finance.recurring_sales_invoice.delete', input, { actor, orgId })),
        ),
        runPeriod: os.einvoice.recurringSales.runPeriod.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.execute('finance.recurring_sales_invoice.run_period', input, { actor, orgId })),
        ),
      },
    },
    originals: {
      // The stored posted proposal is read again here in the caller's own context (the Inbox's visibility: another org or an entity outside the caller's scope is not found), so the comparison and what the model is told come from the books and the original's own reading, never from the caller; the note is a read and posts nothing.
      explain: os.originals.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const facts = await runtime.query<OriginalsFacts | null>('finance.original.difference', { proposalId: input.proposalId }, { actor, orgId });
          if (facts === null) return null;
          const originalsAi = await withKillSwitchOff(runtime, { actor, orgId }, financeOriginalDifferenceAi);
          return explainOriginals(originalsAi, orgId, actor.userId, facts, input.lang ?? 'vi');
        }),
      ),
      // What a person may do about an original that differs or is not verified (#2376 B2): read again here in the caller's own context, from the stored rows, and only a read: each step it names is a command a person presses.
      remedy: os.originals.remedy.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<OriginalRemedy | null>('finance.original.remedy', { proposalId: input.proposalId }, { actor, orgId }))),
    },
    marketplace: {
      // What the connect card may offer (#2519): the adapters this deployment enabled with the platforms each serves, and every platform with whether an adapter serves it. A platform with
      // none is read from the report file the org brings. Never a credential or a host.
      providers: os.marketplace.providers.handler(({ context }) =>
        inFinance(context, async () => {
          const adapters = Object.entries(channels?.marketplaceProviders ?? {}).map(([id, provider]) => ({
            id,
            offline: provider.hosts.length === 0,
            push: pushOffered(id),
            connectFields: [...provider.connectFields],
            // Ludy's own partner app (#5491): the form asks for no key; the card says the marketplace's notifications reach Ludy when `push` is true (an app-level route verifies them), else that the orders are read every 15 minutes.
            ...(provider.partnerApp ? { partnerApp: true } : {}),
            platforms: (Object.keys(provider.capabilities.platforms) as Array<(typeof MARKETPLACE_PLATFORM_KEYS)[number]>).sort(),
          }));
          return {
            adapters,
            platforms: MARKETPLACE_PLATFORM_KEYS.map((platform) => {
              const serving = adapters.filter((a) => a.platforms.includes(platform)).map((a) => a.id);
              return { platform, adapter: serving.length > 0, adapters: serving };
            }),
          };
        }),
      ),
      // The org's own seller account at a marketplace (ADR-0045 point 7). The fields it types are sealed here, once; the command gets the envelope, never the secret, and only the worker opens it.
      connections: {
        list: os.marketplace.connections.list.handler(({ context }) =>
          inFinance(context, async (orgId, actor) => {
            const rows = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            // The flow follows the public id (#5491): a connection whose id is the deployment's current partner id is on the partner app (`partnerApp`), so the card and the consent address agree whatever the column says.
            // The `partner_app` column (#5500) marks a connection made on Ludy's own app. A marked connection that is no longer on the deployment's current app, while its adapter is offered here, is `partnerAppChanged`: a
            // partner seller has no key to fix, so the card tells them to connect again, and Authorize is refused for it (#5565, the same `partnerAppStateOf`). An adapter that is off says nothing. The marker also decides, in SQL,
            // that `marketplace_hook_set` never makes a key address for such a connection (#5550); the flow flag `partnerApp` below still follows the public id, not the column.
            return rows.map((raw) => {
              const { partnerApp: _marker, ...row } = raw;
              const state = partnerAppStateOf(raw);
              if (state.partnerApp) return { ...row, partnerApp: true };
              return state.partnerAppChanged ? { ...row, partnerAppChanged: true } : row;
            });
          }),
        ),
        connect: os.marketplace.connections.connect.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được sàn thương mại điện tử');
            const provider = marketplaceProviderOf(input.adapter);
            if (!provider || !channels) throw new DomainError('MARKETPLACE_DISABLED', 404, 'Bộ kết nối sàn này chưa được bật');
            if (!Object.hasOwn(provider.capabilities.platforms, input.platform)) throw new DomainError('MARKETPLACE_PLATFORM', 422, 'Bộ kết nối này chưa đọc được sàn đã chọn; hãy nhập file báo cáo của sàn');
            if (Object.keys(input.fields).length !== provider.connectFields.length || !provider.connectFields.every((name) => Object.hasOwn(input.fields, name))) {
              throw new DomainError('MARKETPLACE_FIELDS', 422, 'Hãy nhập đủ các thông tin mà sàn yêu cầu, không thêm thông tin khác');
            }
            const target = await runtime.query<{ legalEntityId: string }>(
              'finance.marketplace_connection.target',
              { adapter: input.adapter, platform: input.platform, legalEntityId: input.legalEntityId },
              { actor, orgId },
            );
            const channelProvider = `marketplace_${input.adapter}`;
            const externalAccountId = `${target.legalEntityId}:${input.platform}`;
            // The offline provider has no account: it is sealed with its own fixed word, so a credential row exists for the flow and holds nothing of the org's.
            // On Ludy's own partner app (#5491) the seller types nothing: what is sealed is a mark and the app's PUBLIC id, never the app's secret (that stays in the deployment's environment).
            const partner = provider.partnerApp;
            const secret = provider.hosts.length === 0 ? SANDBOX_MARKETPLACE_SECRET : partner ? partnerConnectSecret({ publicField: provider.authorizePublicField ?? 'appKey', publicId: partner.publicId }) : JSON.stringify(input.fields);
            const sealed = channels.broker.seal(secret, { orgId, provider: channelProvider, externalAccountId });
            const connected = await runtime.execute<{ id: string }>(
              'finance.marketplace_connection.connect',
              {
                adapter: input.adapter,
                platform: input.platform,
                legalEntityId: target.legalEntityId,
                displayName: provider.hosts.length === 0 ? `Sàn thử nghiệm (${input.platform})` : `${input.adapter} (${input.platform})`,
                credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
                // The App Key is a public identifier, stored in the clear beside the sealed secret it belongs to (the same handler makes both, so they never disagree).
                ...(isMarketplaceAuthorized(input.adapter) ? { appKey: partner ? partner.publicId : input.fields[provider.authorizePublicField ?? 'appKey'] } : {}),
                // The connection says it runs on Ludy's own app (#5500); the seller cannot send this (it is not in the public input).
                ...(partner ? { partnerApp: true } : {}),
              },
              { actor, orgId },
            );
            // An adapter whose connect fields hold no access token (Lazada: App Key and App Secret) is connected but not authorized: that is known from what was sealed, not from a test, so it is recorded
            // now with the state the card words as "not authorized yet" (the authorize step, S2b, replaces it). The credential is not opened here.
            if (provider.hosts.length > 0 && isMarketplaceAuthorized(input.adapter)) {
              await runtime.execute('finance.marketplace_connection.record_test', { id: connected.id, state: 'api_not_enabled' }, { actor, orgId });
            }
            return { id: connected.id };
          }),
        ),
        test: os.marketplace.connections.test.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối sàn');
            const rows = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            const row = rows.find((r) => r.id === input.id);
            if (!row) throw new DomainError('MARKETPLACE_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối sàn này');
            const provider = marketplaceProviderOf(row.provider.slice('marketplace_'.length));
            if (!provider) throw new DomainError('MARKETPLACE_DISABLED', 404, 'Bộ kết nối sàn này chưa được bật');
            // The API never opens a credential: a provider reached over the network is tested by the worker, which records the state (the card shows it on its next read). The offline provider reaches
            // no host and needs no credential, so its test runs here.
            if (provider.hosts.length > 0) {
              await runtime.execute('finance.marketplace_connection.request_test', { id: row.id }, { actor, orgId });
              return { queued: true as const };
            }
            let state: MarketplaceTestResult;
            try {
              state = await provider.testConnection(SANDBOX_MARKETPLACE_SECRET);
            } catch (error) {
              state = error instanceof MarketplaceProviderError && error.kind === 'credentials' ? 'wrong_credentials' : 'unreachable';
            }
            return runtime.execute('finance.marketplace_connection.record_test', { id: row.id, state }, { actor, orgId });
          }),
        ),
        // Stateless pre-save probe for an unsaved marketplace draft connection (#8836, PROBE-2): owner/admin user-only, fixed origins, zero DB writes.
        testDraft: os.marketplace.connections.testDraft.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối sàn');
            const provider = marketplaceProviderOf(input.adapter);
            if (!provider) throw new DomainError('MARKETPLACE_DISABLED', 404, 'Bộ kết nối sàn này chưa được bật');
            return probeMarketplaceDraft(
              {
                runtime,
                provider,
                limiter: connectorProbeLimiter,
                ...(channels?.connectorProbeRequest ? { request: channels.connectorProbeRequest } : {}),
                ...(channels?.connectClock ? { now: channels.connectClock } : {}),
              },
              actor,
              orgId,
              input,
            );
          }),
        ),
        disconnect: os.marketplace.connections.disconnect.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới ngắt được kết nối sàn');
            const rows = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            const row = rows.find((r) => r.id === input.id);
            if (!row) return { removed: false };
            // "Disconnect and discard what is waiting" (#4240 S3b): the reports of this connection still staged in the Inbox are rejected first, each by the existing member decision (nothing is posted; their
            // originals follow the retention that already exists). It runs BEFORE the credential goes: a refusal (too many to do at once) or a failure leaves the connection live. Each report is its own
            // decision, so the ones already discarded stay discarded when a later one fails (a second disconnect finds only what is left). A report that was decided meanwhile is skipped.
            let discarded = 0;
            const discardWaiting = async () => {
              const { fileIds } = await runtime.query<{ fileIds: string[] }>('finance.marketplace_connection.staged', { id: row.id }, { actor, orgId });
              for (const fileId of fileIds) {
                try {
                  await runtime.execute('finance.marketplace.reject', { fileId }, { actor, orgId });
                  discarded += 1;
                } catch (error) {
                  if (!(error instanceof DomainError && error.code === 'MARKETPLACE_NOT_STAGED')) throw error;
                }
              }
            };
            if (input.deleteStaged) await discardWaiting();
            // The credential goes first: a failure after it leaves a row of a closed connection that a second disconnect removes, never a live credential with no row.
            await runtime.execute('kernel.channel.disconnect', { connectionId: row.connectionId }, { actor, orgId });
            // A poll that was mid-ingest when the list was read may have staged one more: the channel is revoked now, so no new poll starts, and what is left is discarded before the row goes.
            if (input.deleteStaged) await discardWaiting();
            const unlinked = await runtime.execute<{ removed: boolean }>('finance.marketplace_connection.unlink', { id: row.id }, { actor, orgId });
            return input.deleteStaged ? { ...unlinked, discarded } : unlinked;
          }),
        ),
        // The seller's authorization on the platform's own page (#4238). The API makes the state (random; only its hash is stored, with the member and the connection) and builds the address from the App Key kept in
        // the clear; it opens no credential. The return is checked by the finance command (single use, this member, this org, 10 minutes) and the code is sealed here and traded by the worker alone.
        authorizeStart: os.marketplace.connections.authorizeStart.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới cấp quyền được cho kết nối sàn');
            const rows = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            const row = rows.find((r) => r.id === input.id);
            if (!row) throw new DomainError('MARKETPLACE_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối sàn này');
            const provider = marketplaceProviderOf(row.provider.slice('marketplace_'.length));
            if (!provider) throw new DomainError('MARKETPLACE_DISABLED', 404, 'Bộ kết nối sàn này chưa được bật');
            // A partner connection whose Ludy app changed (#5565): the address would be built from the OLD public id, so the seller would authorize an app Ludy no longer runs. Refused up front, before any state is made.
            if (partnerAppStateOf(row).partnerAppChanged) throw new DomainError('MARKETPLACE_PARTNER_APP_CHANGED', 409, 'Ứng dụng của Ludy cho sàn này đã thay đổi; hãy ngắt kết nối rồi kết nối lại');
            if (!provider.authorizeUrl) throw new DomainError('MARKETPLACE_AUTHORIZE_UNSUPPORTED', 422, 'Kết nối này không cần cấp quyền trên sàn');
            // Without the public address the return address would be a relative one that the platform refuses.
            if (!channels?.publicUrl) throw new DomainError('MARKETPLACE_DISABLED', 404, 'Bộ kết nối sàn này chưa được bật');
            const attempt = newOAuthAttempt(false);
            const begun = await runtime.execute<{ appKey: string; expiresAt: string }>('finance.marketplace_connection.authorize_begin', { id: row.id, stateHash: attempt.stateHash }, { actor, orgId });
            const redirectUri = `${(channels?.publicUrl ?? '').replace(/\/$/, '')}/marketplace/oauth/${row.provider.slice('marketplace_'.length)}/callback`;
            return { authorizeUrl: provider.authorizeUrl({ appKey: begun.appKey, redirectUri, state: attempt.state }), expiresAt: begun.expiresAt };
          }),
        ),
        authorizeFinish: os.marketplace.connections.authorizeFinish.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới cấp quyền được cho kết nối sàn');
            if (!channels) throw new DomainError('MARKETPLACE_DISABLED', 404, 'Bộ kết nối sàn này chưa được bật');
            const stateHash = oauthStateHash(input.state);
            const found = await runtime.query<{ id: string; provider: string; externalAccountId: string }>('finance.marketplace_connection.authorize_lookup', { stateHash }, { actor, orgId });
            if (!marketplaceProviderOf(found.provider.slice('marketplace_'.length))?.authorizeUrl) throw new DomainError('MARKETPLACE_AUTHORIZE_UNSUPPORTED', 422, 'Kết nối này không cần cấp quyền trên sàn');
            // The code is sealed under a binding of its own and never opened here; the worker opens it.
            // With the shop id Shopee's return names (#5491, slice 3), when it did: sealed with the code, so only the worker reads it. Without one the text is the bare code, as for every other platform.
            const sealed = channels.broker.seal(authorizeReturnText(input.code, input.shopId), { orgId, provider: found.provider, externalAccountId: found.externalAccountId });
            return runtime.execute<{ id: string }>('finance.marketplace_connection.authorize_finish', { stateHash, codeKeyId: sealed.keyId, codeEnvelope: sealed.envelope.toString('base64') }, { actor, orgId });
          }),
        ),
        // The push address of a connection (#4348, S3b of #4315). The command makes the key and answers it once; the address is built here from the API's public URL and the key is dropped, so only the address leaves, in this
        // one answer. Neither is logged or audited. A deployment without a credential broker, or that does not run the adapter, has no push route, so no address is made for it.
        pushHookSet: os.marketplace.connections.pushHookSet.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới tạo được địa chỉ nhận thông báo của sàn');
            const rows = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            const row = rows.find((r) => r.id === input.id);
            if (!row) throw new DomainError('MARKETPLACE_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối sàn này');
            const adapter = row.provider.slice('marketplace_'.length);
            const pushAdapter = MARKETPLACE_PUSH_ADAPTERS.find((id) => id === adapter);
            const provider = marketplaceProviderOf(adapter);
            if (!pushAdapter || !provider || !channels?.apiUrl || !pushOffered(pushAdapter)) {
              throw new DomainError('MARKETPLACE_PUSH_UNSUPPORTED', 422, 'Sàn này chưa nhận thông báo đẩy ở hệ thống này');
            }
            // A connection on Ludy's own partner app has no address to make: its pushes arrive at the app's one callback address (#5491). An own-app connection of the same deployment still makes and rotates its own.
            if (isPartnerConnection(row, provider)) {
              throw new DomainError('MARKETPLACE_PUSH_UNSUPPORTED', 422, 'Kết nối này dùng ứng dụng của Ludy nên không có địa chỉ riêng để dán; thông báo của sàn tự đến Ludy');
            }
            const made = await runtime.execute<{ adapter: (typeof MARKETPLACE_PUSH_ADAPTERS)[number]; key: string; created: boolean }>('finance.marketplace_connection.push_hook_set', { id: row.id }, { actor, orgId });
            return { adapter: made.adapter, address: marketplaceHookAddress(channels.apiUrl, made.adapter, made.key), created: made.created };
          }),
        ),
        pushHook: os.marketplace.connections.pushHook.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace_connection.push_hook', input, { actor, orgId }))),
        setAutoConfirm: os.marketplace.connections.setAutoConfirm.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới đổi được cài đặt tự động xác nhận');
            return runtime.execute<{ id: string; autoConfirm: boolean }>('finance.marketplace_connection.set_auto_confirm', input, { actor, orgId });
          }),
        ),
        pollNow: os.marketplace.connections.pollNow.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới lấy đơn từ sàn được');
            const rows = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            const row = rows.find((r) => r.id === input.id);
            if (!row) throw new DomainError('MARKETPLACE_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối sàn này');
            const provider = marketplaceProviderOf(row.provider.slice('marketplace_'.length));
            if (!provider) throw new DomainError('MARKETPLACE_DISABLED', 404, 'Bộ kết nối sàn này chưa được bật');
            // Only the offline provider is pulled from a button: a real adapter is polled by the worker on its own schedule, once it is built and reviewed.
            if (provider.hosts.length > 0) throw new DomainError('MARKETPLACE_PROVIDER_NOT_READY', 503, 'Bộ kết nối này chưa lấy đơn được từ màn hình, sẽ có khi bộ kết nối của nó hoàn thành');
            return runtime.execute<{ queued: boolean }>('finance.marketplace_connection.request_poll', { id: row.id }, { actor, orgId });
          }),
        ),
      },
      // Marketplace stock write-back (#7360, Build 14e-1, Refs #2525, #2499): per-connection opt-in, SKU listings, deterministic preview, digest-bound push queue, and batch history.
      stockWriteback: {
        setEnabled: os.marketplace.stockWriteback.setEnabled.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới bật hoặc tắt đồng bộ tồn kho lên sàn');
            return runtime.execute<MarketplaceStockWritebackSetResult>('finance.marketplace_connection.set_stock_writeback', input, { actor, orgId });
          }),
        ),
        listings: os.marketplace.stockWriteback.listings.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.query<MarketplaceStockListing[]>('finance.marketplace_stock_listing.list', input, { actor, orgId })),
        ),
        saveListing: os.marketplace.stockWriteback.saveListing.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.execute<MarketplaceStockListingSaveResult>('finance.marketplace_stock_listing.save', input, { actor, orgId })),
        ),
        preview: os.marketplace.stockWriteback.preview.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const conns = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            const conn = conns.find((c) => c.id === input.connectionId);
            const adapterId = conn?.provider?.startsWith('marketplace_') ? conn.provider.slice('marketplace_'.length) : '';
            const providerEnabled = (channels?.marketplaceStockWritebackProviders ?? []).includes(adapterId);
            return runtime.query<MarketplaceStockPreview>('finance.marketplace_stock.preview', { ...input, providerEnabled }, { actor, orgId });
          }),
        ),
        pushQueue: os.marketplace.stockWriteback.pushQueue.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xác nhận đẩy tồn kho lên sàn');
            const conns = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            const conn = conns.find((c) => c.id === input.connectionId);
            const adapterId = conn?.provider?.startsWith('marketplace_') ? conn.provider.slice('marketplace_'.length) : '';
            const providerEnabled = (channels?.marketplaceStockWritebackProviders ?? []).includes(adapterId);
            const { idempotencyKey, ...rest } = input;
            return runtime.execute<MarketplaceStockPushQueuedResult>('finance.marketplace_stock.push_queue', { ...rest, providerEnabled }, { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) });
          }),
        ),
        pushList: os.marketplace.stockWriteback.pushList.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.query<MarketplaceStockPushBatchSummaryResult[]>('finance.marketplace_stock.push_list', input, { actor, orgId })),
        ),
        pushGet: os.marketplace.stockWriteback.pushGet.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => runtime.query<MarketplaceStockPushBatchDetailResult>('finance.marketplace_stock.push_get', input, { actor, orgId })),
        ),
        anomalyBrief: os.marketplace.stockWriteback.anomalyBrief.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const conns = await runtime.query<MarketplaceConnection[]>('finance.marketplace_connection.list', {}, { actor, orgId });
            const conn = conns.find((c) => c.id === input.connectionId);
            const adapterId = conn?.provider?.startsWith('marketplace_') ? conn.provider.slice('marketplace_'.length) : '';
            const providerEnabled = (channels?.marketplaceStockWritebackProviders ?? []).includes(adapterId);
            const preview = await runtime.query<MarketplaceStockPreview>(
              'finance.marketplace_stock.preview',
              { connectionId: input.connectionId, providerEnabled },
              { actor, orgId },
            );
            const batches = await runtime.query<MarketplaceStockPushBatchSummaryResult[]>(
              'finance.marketplace_stock.push_list',
              { connectionId: input.connectionId, limit: 1 },
              { actor, orgId },
            );
            const latest = batches[0]
              ? await runtime.query<MarketplaceStockPushBatchDetailResult>(
                  'finance.marketplace_stock.push_get',
                  { batchId: batches[0].id },
                  { actor, orgId },
                )
              : null;
            const anomalyAi = await withKillSwitchOff(runtime, { actor, orgId }, marketplaceStockAnomalyCoworker);
            return summarizeMarketplaceStockAnomalyWithLy(
              anomalyAi,
              orgId,
              actor.userId,
              preview,
              latest,
              input.lang ?? 'vi',
            );
          }),
        ),
      },
      // The VAT method and rate of an entity's marketplace sales (#4303 S3a): dated rows. Every role reads; the command checks owner or admin itself (R1, audited).
      vatRates: {
        list: os.marketplace.vatRates.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace_vat_rate.list', input, { actor, orgId }))),
        set: os.marketplace.vatRates.set.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('finance.marketplace_vat_rate.set', rest, { actor, orgId, idempotencyKey });
          }),
        ),
      },
      returns: {
        decide: os.marketplace.returns.decide.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('finance.marketplace_return.decide', rest, { actor, orgId, idempotencyKey });
          }),
        ),
      },
      staged: os.marketplace.staged.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.staged', {}, { actor, orgId }))),
      balance: os.marketplace.balance.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.balance', input ?? {}, { actor, orgId }))),
      facts: os.marketplace.facts.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.facts', input ?? {}, { actor, orgId }))),
      // What the screen lets a person act on (#2516 slice F): a read; the actions are inbox.request of the finance commands.
      worklist: os.marketplace.worklist.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.worklist', input ?? {}, { actor, orgId }))),
      // The facts are read again here in the caller's own transaction, so what the model is told comes from the books, never from the caller; the sentence is a read and posts nothing.
      line: os.marketplace.line.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, legalEntityId } = input;
          const facts = await runtime.query<MarketplaceFacts>('finance.marketplace.facts', legalEntityId === undefined ? {} : { legalEntityId }, { actor, orgId });
          const lineAi = await withKillSwitchOff(runtime, { actor, orgId }, financeMarketplaceLineAi);
          return explainMarketplaceLine(lineAi, orgId, actor.userId, facts, lang ?? 'vi');
        }),
      ),
      // The balance is loaded again here in the caller's own transaction, so what the model is told comes from the books, never from the caller; the notes are a read and post nothing.
      feeNotes: os.marketplace.feeNotes.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, legalEntityId } = input;
          const balance = await runtime.query<MarketplaceBalance>('finance.marketplace.balance', legalEntityId === undefined ? {} : { legalEntityId }, { actor, orgId });
          const feeNotesAi = await withKillSwitchOff(runtime, { actor, orgId }, financeMarketplaceFeeNoteAi);
          return explainMarketplaceFees(feeNotesAi, orgId, actor.userId, balance, MARKETPLACE_FEE_CYCLE_DAYS, lang ?? 'vi');
        }),
      ),
      // The stored proposal is read again here in the caller's own context (the Inbox's visibility: another org or an entity outside the caller's scope is not found), so what the model is told comes from the books, never from the caller; the note is a read and posts nothing.
      proposalNote: os.marketplace.proposalNote.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const facts = await runtime.query<MarketplaceProposalFacts | null>('finance.marketplace.proposal_facts', { proposalId: input.proposalId }, { actor, orgId });
          if (facts === null) return null;
          const proposalAi = await withKillSwitchOff(runtime, { actor, orgId }, financeMarketplaceProposalNoteAi);
          return explainMarketplaceProposal(proposalAi, orgId, actor.userId, facts, input.lang ?? 'vi');
        }),
      ),
      // The columns of a report no platform profile fits (#4036, slice 1c of #3850). The file is read by the worker through the extract sandbox, which the API cannot reach: a check is a request row and a job.
      columnsCheck: os.marketplace.columnsCheck.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.marketplace.columns_check', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      columnsFiles: os.marketplace.columnsFiles.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.columns_files', {}, { actor, orgId }))),
      columns: os.marketplace.columns.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.columns', input, { actor, orgId }))),
      // Ly's first mapping, from the masked sheet the worker recorded (read again here in the caller's own context, so the model is told what the file shows, never what the caller says); a read that stores nothing.
      columnsProposal: os.marketplace.columnsProposal.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const status = await runtime.query<MarketplaceColumnsStatus>('finance.marketplace.columns', { fileId: input.fileId }, { actor, orgId });
          const columnsAi = await withKillSwitchOff(runtime, { actor, orgId }, financeMarketplaceColumnsAi);
          return proposeMarketplaceColumns(columnsAi, orgId, actor.userId, status.sheet, input.lang ?? 'vi');
        }),
      ),
      // Saves the mapping of a passed check (#4037): the command re-reads the file's check in its own transaction and refuses anything that is not the same file, platform and mapping the person saw checked.
      columnsConfirm: os.marketplace.columnsConfirm.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.marketplace.columns_confirm', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      columnsProfile: os.marketplace.columnsProfile.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.columns_profile', input, { actor, orgId }))),
      preview: os.marketplace.preview.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.preview', input, { actor, orgId }))),
      confirm: os.marketplace.confirm.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.marketplace.confirm', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      reject: os.marketplace.reject.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.marketplace.reject', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      orders: os.marketplace.orders.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.orders', input ?? {}, { actor, orgId }))),
      unassigned: os.marketplace.unassigned.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace.unassigned', input ?? {}, { actor, orgId }))),
      assign: os.marketplace.assign.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.marketplace.assign', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // The coworker's proposal of the item of unassigned lines (#2686): the source (product name and SKU text, the entity's items) is read in the member's own transaction, the model is asked outside any
      // transaction through the same stock coworker, budget and cache. Nothing is written; the person assigns.
      suggest: os.marketplace.suggest.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const source = await runtime.query<MarketplaceSuggestSource>('finance.marketplace.suggest_source', input, { actor, orgId });
          const stockAiEffective = await withKillSwitchOff(runtime, { actor, orgId }, stockCoworker);
          return suggestMarketplaceItems(stockAiEffective, orgId, actor.userId, source, input.lang ?? 'vi');
        }),
      ),
      unassign: os.marketplace.unassign.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.marketplace.unassign', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      incomeStaged: os.marketplace.incomeStaged.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace_income.staged', {}, { actor, orgId }))),
      incomePreview: os.marketplace.incomePreview.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.marketplace_income.preview', input, { actor, orgId }))),
      incomeConfirm: os.marketplace.incomeConfirm.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.marketplace_income.confirm', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      incomeReject: os.marketplace.incomeReject.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.marketplace_income.reject', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    // An entity's connection to MISA AMIS Kế toán (#3875, S2 of #3854). The access code the customer made in AMIS is sealed here, once; the command gets the envelope, never the code, and only a
    // worker may open it. The connector is on only when this deployment holds the integrator's ClientID: without it no connect is possible and the card says the connector is off.
    misaAmis: {
      status: os.misaAmis.status.handler(({ context }) => inFinance(context, async () => ({ offered: channels?.misaAmis === true, pushOffered: channels?.misaAmis === true && channels?.misaAmisPush === true, aspOffered: channels?.misaAsp === true, aspPushOffered: channels?.misaAsp === true && channels?.misaAspPush === true }))),
      connections: {
        list: os.misaAmis.connections.list.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.misa_amis_connection.list', {}, { actor, orgId }))),
        connect: os.misaAmis.connections.connect.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được MISA AMIS');
            // Each product is on only with its own ClientID (#4111): a deployment that holds AMIS's offers no ASP connection, and the other way round.
            if (!channels || !(input.product === 'asp' ? channels.misaAsp : channels.misaAmis)) throw new DomainError('MISA_AMIS_DISABLED', 404, input.product === 'asp' ? 'Bộ kết nối MISA ASP chưa được bật trên hệ thống này' : 'Bộ kết nối MISA AMIS chưa được bật trên hệ thống này');
            const target = await runtime.query<{ legalEntityId: string }>('finance.misa_amis_connection.target', { legalEntityId: input.legalEntityId }, { actor, orgId });
            // The account is the entity's, so a second connect of it is the same connection. The access code is not in the display name or the account id: the channel row stays as history after a disconnect.
            const sealed = channels.broker.seal(input.accessCode, { orgId, provider: misaChannelProvider(input.product), externalAccountId: target.legalEntityId });
            const connected = await runtime.execute<{ id: string }>(
              'finance.misa_amis_connection.connect',
              { legalEntityId: target.legalEntityId, product: input.product, displayName: input.product === 'asp' ? 'MISA ASP' : 'MISA AMIS Kế toán', credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
              { actor, orgId },
            );
            return { id: connected.id };
          }),
        ),
        disconnect: os.misaAmis.connections.disconnect.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới ngắt được kết nối MISA AMIS');
            // Runs channel revocation and row unlink inside one transaction so pending-push checks and disconnect are atomic (#3910).
            return runtime.execute<{ removed: boolean }>('finance.misa_amis_connection.disconnect', { id: input.id }, { actor, orgId });
          }),
        ),
        // The test is the worker's (S2b, #3885): the command queues it and the worker opens the access code and asks AMIS. The answer here is only "queued"; the list shows the state when it lands.
        test: os.misaAmis.connections.test.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối MISA AMIS');
            // The product of the connection decides which ClientID must be held; a connection that is not found falls through to the command's own 404.
            const rows = await runtime.query<MisaAmisConnection[]>('finance.misa_amis_connection.list', {}, { actor, orgId });
            const wanted = input.id.toLowerCase();
            const product = rows.find((r) => r.id.toLowerCase() === wanted)?.product;
            if (product !== undefined && !(product === 'asp' ? channels?.misaAsp : channels?.misaAmis)) throw new DomainError('MISA_AMIS_DISABLED', 404, product === 'asp' ? 'Bộ kết nối MISA ASP chưa được bật trên hệ thống này' : 'Bộ kết nối MISA AMIS chưa được bật trên hệ thống này');
            return runtime.execute<{ queued: boolean }>('finance.misa_amis_connection.request_test', { id: input.id }, { actor, orgId });
          }),
        ),
        // Stateless pre-save probe for an unsaved MISA AMIS/ASP draft (#8835): owner/admin only, validates legalEntityId ownership before any outbound call, zero DB writes.
        testDraft: os.misaAmis.connections.testDraft.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối MISA AMIS');
            if (!channels || !(input.product === 'asp' ? channels.misaAsp : channels.misaAmis)) {
              throw new DomainError('MISA_AMIS_DISABLED', 404, input.product === 'asp' ? 'Bộ kết nối MISA ASP chưa được bật trên hệ thống này' : 'Bộ kết nối MISA AMIS chưa được bật trên hệ thống này');
            }
            return probeMisaDraft(
              {
                runtime,
                limiter: connectorProbeLimiter,
                misaAmisProbeClient: channels.misaAmisProbeClient,
                misaAspProbeClient: channels.misaAspProbeClient,
                ...(channels.connectClock ? { now: channels.connectClock } : {}),
              },
              actor,
              orgId,
              input,
            );
          }),
        ),
        // The MISA name of a unit of Ludy on a MISA ASP connection (#4125): typed as the catalogue spells it, or cleared; the next check validates it. Owner or admin; nothing is sent by it.
        setUnitAlias: os.misaAmis.connections.setUnitAlias.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới đặt được tên đơn vị tính của kết nối MISA');
            return runtime.execute<{ saved: boolean }>('finance.misa_amis_connection.set_unit_alias', input, { actor, orgId });
          }),
        ),
        // The default item of a connection for service lines or sales lines (S3b, #4124): kept as typed, or cleared; the next check validates it against the catalogue. Owner or admin; no switch gates it (nothing is sent).
        setDefaultItem: os.misaAmis.connections.setDefaultItem.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới đặt được mặt hàng mặc định của kết nối MISA');
            return runtime.execute<{ saved: boolean }>('finance.misa_amis_connection.set_default_item', input, { actor, orgId });
          }),
        ),
      },
      // The check of a connection's vouchers against the firm's own catalogue is the worker's too (S3a, #4112): the command files the request and queues the job; the preview shows the result when it lands.
      matches: {
        check: os.misaAmis.matches.check.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được chứng từ với danh mục MISA');
            // The check job reads the catalogue with the client of the connection's product and opens only an access code sealed for that product (misa-amis-match-job.ts, #4152): the check is never queued to fail.
            await requireMisaConnectorOf(actor, orgId, input.id);
            return runtime.execute<{ queued: boolean; running: boolean }>('finance.misa_amis_match.request_check', input, { actor, orgId });
          }),
        ),
        // The name proposals of the last check and a person's decision on one (S3b, #4124). Owner or admin; nothing is gated by the push switch (nothing is sent by a decision), only by the connector of the connection's product being there.
        proposals: os.misaAmis.matches.proposals.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được các đề xuất khớp theo tên');
            await requireMisaConnectorOf(actor, orgId, input.connectionId);
            return runtime.query('finance.misa_amis_match.proposals', input, { actor, orgId });
          }),
        ),
        units: os.misaAmis.matches.units.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được các đơn vị tính chưa khớp');
            await requireMisaConnectorOf(actor, orgId, input.connectionId);
            return runtime.query('finance.misa_amis_match.units', input, { actor, orgId });
          }),
        ),
        confirmName: os.misaAmis.matches.confirmName.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xác nhận được đề xuất khớp theo tên');
            await requireMisaConnectorOf(actor, orgId, input.connectionId);
            return runtime.execute<{ decided: boolean }>('finance.misa_amis_match.confirm_name', input, { actor, orgId });
          }),
        ),
        rejectName: os.misaAmis.matches.rejectName.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới từ chối được đề xuất khớp theo tên');
            await requireMisaConnectorOf(actor, orgId, input.connectionId);
            return runtime.execute<{ decided: boolean }>('finance.misa_amis_match.reject_name', input, { actor, orgId });
          }),
        ),
      },
      // Browsing the items of a connection's catalogue to pick its default item (#4153): the worker reads them (the API never opens the access code); the list is private to the member who asked and is emptied on close,
      // after 10 minutes and with the connection. Owner or admin only. Nothing is sent by any of these, and a list already there stays readable and closable while the connector is switched off.
      itemLookups: {
        request: os.misaAmis.itemLookups.request.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới mở được danh sách mặt hàng của danh mục MISA');
            // The job reads with the client of the connection's product and opens only an access code sealed for that product: a request is never queued to fail.
            await requireMisaConnectorOf(actor, orgId, input.id);
            return runtime.execute<{ queued: boolean; running: boolean }>('finance.misa_amis_item_lookup.request', input, { actor, orgId });
          }),
        ),
        get: os.misaAmis.itemLookups.get.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được danh sách mặt hàng của danh mục MISA');
            return runtime.query('finance.misa_amis_item_lookup.get', input, { actor, orgId });
          }),
        ),
        close: os.misaAmis.itemLookups.close.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới đóng được danh sách mặt hàng của danh mục MISA');
            return runtime.execute<{ closed: boolean }>('finance.misa_amis_item_lookup.close', input, { actor, orgId });
          }),
        ),
      },
      // The vouchers pushed through a connection (#3902, S3b-2): every role reads the rows; an owner or admin settles one MISA never answered for. Neither is gated by the push switch: rows pushed earlier stay readable
      // and settleable while it is off (nothing is sent by either).
      pushes: {
        list: os.misaAmis.pushes.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.misa_amis.push_list', input, { actor, orgId }))),
        // An `ambiguous` row settled "in AMIS" while the push is off becomes `sent` and waits: the worker that reads its result is not running, so the row is settled again after the 24 hours (an edge: ambiguous rows exist only where the push was on).
        resolve: os.misaAmis.pushes.resolve.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.misa_amis.push_resolve', input, { actor, orgId }))),
      },
    },
    stock: {
      items: {
        list: os.stock.items.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_item.list', input ?? {}, { actor, orgId }))),
        save: os.stock.items.save.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_item.save', input, { actor, orgId }))),
        setActive: os.stock.items.setActive.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_item.set_active', input, { actor, orgId }))),
      },
      aliases: {
        teach: os.stock.aliases.teach.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_alias.teach', input, { actor, orgId }))),
        forget: os.stock.aliases.forget.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_alias.forget', input, { actor, orgId }))),
        list: os.stock.aliases.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_alias.list', input, { actor, orgId }))),
      },
      moves: {
        list: os.stock.moves.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_move.list', input, { actor, orgId }))),
        record: os.stock.moves.record.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('finance.stock_move.record', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        reverse: os.stock.moves.reverse.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_move.reverse', input, { actor, orgId }))),
        return: os.stock.moves.return.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('finance.stock_move.return', rest, { actor, orgId, idempotencyKey });
          }),
        ),
      },
      unassigned: os.stock.unassigned.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock.unassigned', input ?? {}, { actor, orgId }))),
      moveFromOrderLine: os.stock.moveFromOrderLine.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('finance.stock.move_from_order_line', rest, { actor, orgId, idempotencyKey });
          }),
        ),
      assign: os.stock.assign.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock.assign', input, { actor, orgId }))),
      report: os.stock.report.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock.report', input, { actor, orgId }))),
      card: os.stock.card.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock.card', input, { actor, orgId }))),
      periods: os.stock.periods.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock.periods', input, { actor, orgId }))),
      closeCheck: os.stock.closeCheck.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock.close_check', input, { actor, orgId }))),
      closeEmpty: os.stock.closeEmpty.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock.close_empty', input, { actor, orgId }))),
      // The coworker's reads (#2514): the model is asked outside any transaction, from what the member's own read said it may see.
      suggest: os.stock.suggest.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const source = await runtime.query<SuggestSource>('finance.stock.suggest_source', input, { actor, orgId });
          const stockAiEffective = await withKillSwitchOff(runtime, { actor, orgId }, stockCoworker);
          return suggestItems(stockAiEffective, orgId, actor.userId, source, input.lang ?? 'vi');
        }),
      ),
      low: os.stock.low.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock.low', input ?? {}, { actor, orgId }))),
      settings: {
        get: os.stock.settings.get.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_setting.get', {}, { actor, orgId }))),
        set: os.stock.settings.set.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_setting.set', input, { actor, orgId }))),
      },
      costing: {
        get: os.stock.costing.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_costing.get', input ?? {}, { actor, orgId }))),
        set: os.stock.costing.set.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_costing.set', input, { actor, orgId }))),
        explain: os.stock.costing.explain.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const view = await runtime.query<StockCostingView>(
              'finance.stock_costing.get',
              { ...(input?.legalEntityId ? { legalEntityId: input.legalEntityId } : {}), ...(input?.fiscalYear ? { fiscalYear: input.fiscalYear } : {}) },
              { actor, orgId },
            );
            const costingAi = await withKillSwitchOff(runtime, { actor, orgId }, stockCostingCoworker);
            return explainStockCosting(costingAi, orgId, actor.userId, view, input?.method, input?.lang ?? 'vi');
          }),
        ),
      },
      warehouses: {
        list: os.stock.warehouses.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_warehouse.list', input ?? {}, { actor, orgId }))),
        save: os.stock.warehouses.save.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_warehouse.save', input, { actor, orgId }))),
        setActive: os.stock.warehouses.setActive.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_warehouse.set_active', input, { actor, orgId }))),
        setDefault: os.stock.warehouses.setDefault.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_warehouse.set_default', input, { actor, orgId }))),
      },
      transfers: {
        list: os.stock.transfers.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_transfer.list', input ?? {}, { actor, orgId }))),
        get: os.stock.transfers.get.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_transfer.get', input, { actor, orgId }))),
        create: os.stock.transfers.create.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_transfer.create', input, { actor, orgId }))),
        confirm: os.stock.transfers.confirm.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_transfer.confirm', input, { actor, orgId }))),
        cancel: os.stock.transfers.cancel.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_transfer.cancel', input, { actor, orgId }))),
        reverse: os.stock.transfers.reverse.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_transfer.reverse', input, { actor, orgId }))),
        suggest: os.stock.transfers.suggest.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const source = await runtime.query<StockTransferSuggestSource>('finance.stock_transfer.suggest_source', input ?? {}, { actor, orgId });
            const transferAi = await withKillSwitchOff(runtime, { actor, orgId }, stockTransferCoworker);
            return suggestStockTransferWithLy(transferAi, orgId, actor.userId, source, input?.lang ?? 'vi');
          }),
        ),
      },
      lots: {
        list: os.stock.lots.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_lot.list', input ?? {}, { actor, orgId }))),
        save: os.stock.lots.save.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_lot.save', input, { actor, orgId }))),
        fefoPlan: os.stock.lots.fefoPlan.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_lot.fefo_plan', input, { actor, orgId }))),
        expiring: os.stock.lots.expiring.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_lot.expiring', input ?? {}, { actor, orgId }))),
        expiryAlert: os.stock.lots.expiryAlert.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const source = await runtime.query<StockLotExpiringResult>(
              'finance.stock_lot.expiring',
              {
                ...(input?.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
                ...(input?.warehouseId ? { warehouseId: input.warehouseId } : {}),
                ...(input?.warnDays ? { warnDays: input.warnDays } : {}),
              },
              { actor, orgId },
            );
            const expiryAi = await withKillSwitchOff(runtime, { actor, orgId }, stockExpiryCoworker);
            return summarizeStockExpiryWithLy(expiryAi, orgId, actor.userId, source, input?.lang ?? 'vi');
          }),
        ),
      },
      reorderDraft: os.stock.reorderDraft.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const source = await runtime.query<ReorderSource>('finance.stock.reorder_source', input, { actor, orgId });
          const stockAiEffective = await withKillSwitchOff(runtime, { actor, orgId }, stockCoworker);
          return draftReorder(stockAiEffective, orgId, actor.userId, source, input.lang ?? 'vi', input.hint);
        }),
      ),
      counts: {
        list: os.stock.counts.list.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_count.list', input ?? {}, { actor, orgId }))),
        // Where the surplus of a confirmed count stands (#3712 slice 2b): the books' facts read in the member's own transaction, then the coworker's words outside any transaction.
        surplusNote: os.stock.counts.surplusNote.handler(({ context, input }) =>
          inFinance(context, async (orgId, actor) => {
            const source = await runtime.query<StockSurplusSource>('finance.stock_count.surplus_source', { countId: input.countId }, { actor, orgId });
            const surplusAi = await withKillSwitchOff(runtime, { actor, orgId }, stockSurplusCoworker);
            return explainSurplus(surplusAi, orgId, actor.userId, source, input.lang ?? 'vi');
          }),
        ),
        preview: os.stock.counts.preview.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock_count.preview', input, { actor, orgId }))),
        create: os.stock.counts.create.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_count.create', input, { actor, orgId }))),
        cancel: os.stock.counts.cancel.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_count.cancel', input, { actor, orgId }))),
        confirmEmpty: os.stock.counts.confirmEmpty.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.stock_count.confirm_empty', input, { actor, orgId }))),
      },
      opening: {
        check: os.stock.opening.check.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.stock.opening.check', input ?? {}, { actor, orgId }))),
        record: os.stock.opening.record.handler(({ context, input }) =>
          inFinance(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('finance.stock.opening.record', rest, { actor, orgId, idempotencyKey });
          }),
        ),
      },
    },
    accountRules: {
      list: os.accountRules.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.categorization_rules.list', input ?? {}, { actor, orgId })),
      ),
      create: os.accountRules.create.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.categorization_rule.create', input, { actor, orgId })),
      ),
      remove: os.accountRules.remove.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.categorization_rule.remove', input, { actor, orgId })),
      ),
    },
    vat: {
      period: os.vat.period.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.vat.period', input, { actor, orgId })),
      ),
      ledgerTie: os.vat.ledgerTie.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.vat.ledger_tie', input, { actor, orgId })),
      ),
      offsetCheck: os.vat.offsetCheck.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.vat.offset_check', input, { actor, orgId })),
      ),
      // The sentence is asked of the model outside any transaction, from the lists the working read in the member's own one (their legal entities only).
      explain: os.vat.explain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, ...ask } = input;
          const report = await runtime.query<VatLateSource>('finance.vat.period', ask, { actor, orgId });
          const vatLateAi = await withKillSwitchOff(runtime, { actor, orgId }, financeVatLateAi);
          return explainVatLate(vatLateAi, orgId, actor.userId, report, lang ?? 'vi');
        }),
      ),
      // The note is asked of the model outside any transaction, from the closed facts derived from the working read in the member's own one (their legal entities only); no model or engaged kill switch answers `off` before any read.
      workingExplain: os.vat.workingExplain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, deduct, carryEdited, ...ask } = input;
          return explainOrOff({
            runtime,
            ctx: { actor, orgId },
            hasReader: Boolean(financeVatWorkingAi.reader),
            legalEntityId: ask.legalEntityId,
            off: { ai: 'off' as const, text: null },
            read: () => runtime.query<VatWorkingSource>('finance.vat.period', ask, { actor, orgId }),
            explain: (report) => explainVatWorking(financeVatWorkingAi, orgId, actor.userId, ask.legalEntityId, report, { deduct, carryEdited }, lang ?? 'vi'),
          });
        }),
      ),
      salesNumberGaps: os.vat.salesNumberGaps.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.vat.sales_number_gaps', input, { actor, orgId })),
      ),
      markPayment: os.vat.markPayment.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.vat.payment_mark', input, { actor, orgId })),
      ),
      markReturn: os.vat.markReturn.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.vat.return_mark', input, { actor, orgId })),
      ),
    },
    portalList: {
      reconcile: os.portalList.reconcile.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.portal_list.reconcile', input, { actor, orgId })),
      ),
      exportXlsx: os.portalList.exportXlsx.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.portal_list.export_xlsx', input, { actor, orgId })),
      ),
      reconcileThreeWay: os.portalList.reconcileThreeWay.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.portal_reconcile.three_way', input, { actor, orgId })),
      ),
      import: os.portalList.import.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.portal_list.import', input, { actor, orgId })),
      ),
      remove: os.portalList.remove.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.portal_list.remove', input, { actor, orgId })),
      ),
    },
    portalSync: {
      captcha: os.portalSync.captcha.handler(({ context, input }) => inPortalSync(context, (orgId, actor, sync) => sync.captcha(orgId, actor, input.period))),
      login: os.portalSync.login.handler(({ context, input }) => inPortalSync(context, (orgId, actor, sync) => sync.login(orgId, actor, input))),
      // Stateless pre-flight login probe (#8836, PROBE-2): owner/admin user-only, fixed origin, zero DB writes.
      testLogin: os.portalSync.testLogin.handler(({ context, input }) =>
        inPortalSync(context, async (orgId, actor, sync) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được đăng nhập cổng thuế');
          return sync.testLogin(orgId, actor, input);
        }),
      ),
      // The request's signal: a browser that went away stops the step before its next portal request.
      fetchList: os.portalSync.fetchList.handler(({ context, input, signal }) => inPortalSync(context, (orgId, actor, sync) => sync.fetchList(orgId, actor, input, signal ? { signal } : {}))),
      fetchXml: os.portalSync.fetchXml.handler(({ context, input, signal }) => inPortalSync(context, (orgId, actor, sync) => sync.fetchXml(orgId, actor, input, signal ? { signal } : {}))),
    },
    missingInvoices: {
      status: os.missingInvoices.status.handler(({ context }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.missing_invoices.status', {}, { actor, orgId })),
      ),
      request: os.missingInvoices.request.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.missing_invoices.request', input, { actor, orgId })),
      ),
      setReminder: os.missingInvoices.setReminder.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.missing_invoices.reminder.set', input, { actor, orgId })),
      ),
    },
    ledger: {
      period: os.ledger.period.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.ledger.period', input, { actor, orgId })),
      ),
      account: os.ledger.account.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.ledger.account', input, { actor, orgId })),
      ),
      statements: os.ledger.statements.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.statements.period', input, { actor, orgId })),
      ),
      statementsHtkkCheck: os.ledger.statementsHtkkCheck.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.statements.htkk_check', input, { actor, orgId })),
      ),
      statementsHtkkExport: os.ledger.statementsHtkkExport.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const filing = await runtime.query<StatementsFiling>('finance.statements.htkk', input, { actor, orgId });
          const xml = buildStatementsHtkkXml(filing);
          await runtime.execute(
            'finance.statements.export',
            {
              period: String(filing.input.year),
              ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
              format: filing.input.cashFlowMethod ? 'htkk_bctc_xml_b03' : 'htkk_bctc_xml',
              ...(filing.warnings.length > 0 ? { warnings: filing.warnings } : {}),
            },
            { actor, orgId },
          );
          return { xml, year: filing.input.year, warnings: filing.warnings, uncovered: filing.uncovered };
        }),
      ),
    },
    yearArchive: {
      list: os.yearArchive.list.handler(({ context }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.archive.list', {}, { actor, orgId })),
      ),
      build: os.yearArchive.build.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.archive.build', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    periodArchive: {
      get: os.periodArchive.get.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.period_archive.get', input, { actor, orgId })),
      ),
      build: os.periodArchive.build.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          if (!store) {
            throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Kho lưu trữ tệp chưa sẵn sàng');
          }
          return buildPeriodArchive({ runtime, store }, orgId, actor, input);
        }),
      ),
    },
    fixedAssets: {
      list: os.fixedAssets.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.fixed_assets.list', input ?? {}, { actor, orgId })),
      ),
      unregistered: os.fixedAssets.unregistered.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.fixed_assets.unregistered', input ?? {}, { actor, orgId })),
      ),
      openingCheck: os.fixedAssets.openingCheck.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.fixed_assets.opening_check', input ?? {}, { actor, orgId })),
      ),
      create: os.fixedAssets.create.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.fixed_asset.create', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      end: os.fixedAssets.end.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.fixed_asset.end', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      capitalizationGuard: os.fixedAssets.capitalizationGuard.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const raw = input ?? {};
          const { includeAi, ...queryInput } = raw;
          const report = await runtime.query<CapitalizationGuardReport>(
            'finance.fixed_asset.capitalization_guard',
            queryInput,
            { actor, orgId },
          );
          if (includeAi !== true) return report;
          const guardAi = await withKillSwitchOff(runtime, { actor, orgId }, financeCapitalizationGuardAi);
          return enrichCapitalizationGuardWithLy(
            guardAi,
            orgId,
            actor.userId,
            report,
            raw.language ?? 'vi',
          );
        }),
      ),
    },
    bookEntities: {
      list: os.bookEntities.list.handler(({ context }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.legal_entities.list', {}, { actor, orgId })),
      ),
    },
    periodLock: {
      state: os.periodLock.state.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.period.lock_state', input ?? {}, { actor, orgId })),
      ),
      lock: os.periodLock.lock.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.period.lock', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      unlock: os.periodLock.unlock.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.period.unlock', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    booksRegime: {
      state: os.booksRegime.state.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.books.regime_state', {}, { actor, orgId }))),
      set: os.booksRegime.set.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.books.set_regime', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      cancel: os.booksRegime.cancel.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.books.cancel_regime', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    tt58: {
      profileGet: os.tt58.profileGet.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.tt58.profile_get', input ?? {}, { actor, orgId })),
      ),
      profileSet: os.tt58.profileSet.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.tt58.profile_set', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      statements: os.tt58.statements.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.tt58.statements', input, { actor, orgId })),
      ),
      exportStatementsXlsx: os.tt58.exportStatementsXlsx.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.tt58.export_statements_xlsx', input, { actor, orgId })),
      ),
      books: os.tt58.books.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.tt58.books', input, { actor, orgId })),
      ),
      exportBookXlsx: os.tt58.exportBookXlsx.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.tt58.export_book_xlsx', input, { actor, orgId })),
      ),
    },
    bank: {
      preview: os.bank.preview.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.preview', input, { actor, orgId })),
      ),
      statementLines: os.bank.statementLines.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.statement_lines', input, { actor, orgId })),
      ),
      statementConfirm: os.bank.statementConfirm.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank.statement_confirm', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      statementReject: os.bank.statementReject.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank.statement_reject', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      import: os.bank.import.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank.import', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      lines: os.bank.lines.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.lines', input, { actor, orgId })),
      ),
      platformLines: os.bank.platformLines.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.platform_lines', input, { actor, orgId })),
      ),
      lineVoucher: os.bank.lineVoucher.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.line_voucher', input, { actor, orgId })),
      ),
      payrollMatch: os.bank.payrollMatch.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.payroll_match', input, { actor, orgId })),
      ),
      payrollMatches: os.bank.payrollMatches.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.payroll_matches', input, { actor, orgId })),
      ),
      supplierMatch: os.bank.supplierMatch.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.supplier_match', input, { actor, orgId })),
      ),
      supplierMatches: os.bank.supplierMatches.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.supplier_matches', input, { actor, orgId })),
      ),
      multiMatchCandidates: os.bank.multiMatchCandidates.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.multi_match_candidates', input, { actor, orgId })),
      ),
      signDepositMatch: os.bank.signDepositMatch.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.sign_deposit_match', input, { actor, orgId })),
      ),
      signDepositMatches: os.bank.signDepositMatches.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.sign_deposit_matches', input, { actor, orgId })),
      ),
      internalTransferMatches: os.bank.internalTransferMatches.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.internal_transfer_matches', input, { actor, orgId })),
      ),
      balanceCheck: os.bank.balanceCheck.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.balance_check', input, { actor, orgId })),
      ),
      // The candidates are read again here in the owner's or admin's own transaction, so the facts the model is told come from the books and the line, never from the caller.
      payrollExplain: os.bank.payrollExplain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, runId, kind, bankLineId } = input;
          const match = await runtime.query<BankPayrollMatch>('finance.bank.payroll_match', { bankLineId }, { actor, orgId });
          const candidate = match.candidates.find((c) => c.runId.toLowerCase() === runId.toLowerCase() && c.kind === kind) ?? null;
          const payrollAi = await withKillSwitchOff(runtime, { actor, orgId }, financePayrollMatchAi);
          return explainPayrollMatch(payrollAi, orgId, actor.userId, candidate, match.date, lang ?? 'vi');
        }),
      ),
      signDepositExplain: os.bank.signDepositExplain.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, envelopeId, bankLineId } = input;
          const match = await runtime.query<BankSignDepositMatch>('finance.bank.sign_deposit_match', { bankLineId }, { actor, orgId });
          const candidate = match.candidates.find((c) => c.envelopeId.toLowerCase() === envelopeId.toLowerCase()) ?? null;
          const signDepositAi = await withKillSwitchOff(runtime, { actor, orgId }, financeSignDepositMatchAi);
          return explainSignDepositMatch(signDepositAi, orgId, actor.userId, candidate, match.date, lang ?? 'vi');
        }),
      ),
      // The line and its candidates are read again here in the caller's own transaction, so the facts the model is told come from the matcher and the books, never from the caller; the sentence is a read and picks nothing.
      candidatesLine: os.bank.candidatesLine.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { lang, bankLineId } = input;
          const read = await runtime.query<BankLineVoucher>('finance.bank.line_voucher', { bankLineId }, { actor, orgId });
          const candidatesAi = await withKillSwitchOff(runtime, { actor, orgId }, financeBankCandidatesLineAi);
          return explainBankCandidatesLine(candidatesAi, orgId, actor.userId, read, lang ?? 'vi');
        }),
      ),
      // The options are read here in the caller's own transaction (code decides: the line is open, names no party, and the entity's chart has the accounts); the model, if asked, only picks one of them and the person enters the voucher as before.
      accountSuggest: os.bank.accountSuggest.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const read = await runtime.query<BankAccountSuggestRead>('finance.bank.account_suggestion', { bankLineId: input.bankLineId }, { actor, orgId });
          const accountSuggestAi = await withKillSwitchOff(runtime, { actor, orgId }, financeBankLineAccountAi);
          return suggestBankLineAccount(accountSuggestAi, orgId, actor.userId, read);
        }),
      ),
      suggestions: os.bank.suggestions.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.suggestions', input, { actor, orgId })),
      ),
      matchGroups: os.bank.matchGroups.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.match_groups', input, { actor, orgId })),
      ),
      matched: os.bank.matched.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.matched', input, { actor, orgId })),
      ),
      openLines: os.bank.openLines.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.open_lines', input ?? {}, { actor, orgId })),
      ),
      linkableVouchers: os.bank.linkableVouchers.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.linkable_vouchers', input, { actor, orgId })),
      ),
      linkVoucher: os.bank.linkVoucher.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.bank.link_voucher', input, { actor, orgId })),
      ),
      feeSettlementCandidates: os.bank.feeSettlementCandidates.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.bank.fee_settlement_candidates', input, { actor, orgId })),
      ),
      matchWithFee: os.bank.matchWithFee.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank.match_with_fee', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      unlinkVoucher: os.bank.unlinkVoucher.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.execute('finance.bank.unlink_voucher', input, { actor, orgId })),
      ),
    },
    // Bank feeds (ADR-0039, #2044). The sandbox's secret is made and sealed here; the worker opens it and lists the
    // accounts the login reaches (part 2b), so the API never uses a credential. The commands check the role again.
    bankFeeds: {
      accounts: os.bankFeeds.accounts.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.bank_feed.accounts', {}, { actor, orgId }))),
      connections: os.bankFeeds.connections.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.bank_feed.connections', {}, { actor, orgId }))),
      listed: os.bankFeeds.listed.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.bank_feed.listed', input, { actor, orgId }))),
      connectSandbox: os.bankFeeds.connectSandbox.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được nguồn giao dịch ngân hàng');
          if (!channels?.bankFeedSandbox) throw new DomainError('BANK_FEED_DISABLED', 404, 'Nguồn giao dịch ngân hàng thử nghiệm chưa được bật');
          const login = sandboxBankFeed().connect(input.displayName);
          const sealed = channels.broker.seal(login.secret, { orgId, provider: login.provider, externalAccountId: login.externalAccountId });
          const command: ChannelConnectInput = {
            provider: login.provider,
            externalAccountId: login.externalAccountId,
            displayName: login.displayName,
            scopes: [],
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          const { connectionId } = await runtime.execute<{ connectionId: string }>('kernel.channel.connect', command, { actor, orgId });
          return { connectionId };
        }),
      ),
      connectTingee: os.bankFeeds.connectTingee.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được nguồn giao dịch ngân hàng');
          if (!hasFreshMfa(actor)) {
            throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để kết nối nguồn giao dịch Tingee');
          }
          const hosted = channels?.bankFeedHosted;
          if (!channels || !hosted || !Object.hasOwn(hosted, 'bank_tingee')) throw new DomainError('BANK_FEED_TINGEE_DISABLED', 404, 'Nguồn giao dịch Tingee chưa được bật trên máy chủ này');
          if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          const provider = hosted.bank_tingee as BankFeedProvider;
          // The org's own credential, as the one value the worker opens (the adapter reads it back). One read call tests it before anything is sealed; its answer is dropped, the worker lists the accounts.
          const secret = JSON.stringify({ clientId: input.clientId, secretToken: input.secretToken });
          // The org's ticket first: a refused org must not spend the deployment's. Both limits are per process (a deployment with several API instances allows up to that many times each).
          const own = tingeeConnectsPerOrg.take(orgId);
          const ticket = own.allowed ? [tingeeConnectsAll.take('all')].find((t) => !t.allowed) : own;
          if (ticket) throw new DomainError('RATE_LIMITED', 429, 'Đã thử kết nối Tingee nhiều lần trong phút này, hãy đợi một lát rồi thử lại', { retryAfterSeconds: ticket.retryAfterSeconds });
          try {
            // One cheap read call (a page of one account) when the adapter has one, else its account list.
            await (provider.check ? provider.check(secret) : provider.accounts(secret));
          } catch (error) {
            throw tingeeConnectError(error);
          }
          const sealed = channels.broker.seal(secret, { orgId, provider: provider.id, externalAccountId: input.clientId });
          const command: ChannelConnectInput = {
            provider: provider.id,
            externalAccountId: input.clientId,
            displayName: input.displayName ?? 'Tingee',
            scopes: [],
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          const { connectionId } = await runtime.execute<{ connectionId: string }>('kernel.channel.connect', command, { actor, orgId });
          return { connectionId };
        }),
      ),
      // Stateless pre-save probe for an unsaved Tingee credential draft (#8835): owner/admin only, fixed origin via guardedRequest, rate-limited, zero DB writes.
      testTingee: os.bankFeeds.testTingee.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối nguồn giao dịch ngân hàng');
          const hosted = channels?.bankFeedHosted;
          if (!channels || !hosted || !Object.hasOwn(hosted, 'bank_tingee')) {
            throw new DomainError('BANK_FEED_TINGEE_DISABLED', 404, 'Nguồn giao dịch Tingee chưa được bật trên máy chủ này');
          }
          const host = resolveTingeeProbeHost(hosted.bank_tingee as BankFeedProvider);
          return probeTingeeDraft(
            {
              limiter: connectorProbeLimiter,
              host,
              ...(channels.connectorProbeRequest ? { request: channels.connectorProbeRequest } : {}),
              ...(channels.connectClock ? { now: channels.connectClock } : {}),
            },
            actor,
            orgId,
            input,
          );
        }),
      ),
      connectSepay: os.bankFeeds.connectSepay.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được nguồn giao dịch ngân hàng');
          const hosted = channels?.bankFeedHosted;
          if (!channels || !hosted || !Object.hasOwn(hosted, 'bank_sepay')) throw new DomainError('BANK_FEED_SEPAY_DISABLED', 404, 'Nguồn giao dịch SePay chưa được bật trên máy chủ này');
          if (channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          const provider = hosted.bank_sepay as BankFeedProvider;
          // The org's own credential, as the one value the worker opens (the adapter reads it back). The account list tests it before anything is sealed, and names the connection (see bank-feed-sepay-key.ts).
          const secret = JSON.stringify({ apiToken: input.apiToken, ...(input.webhookSecret === undefined ? {} : { webhookSecret: input.webhookSecret }) });
          // The org's ticket first: a refused org must not spend the deployment's. Both limits are per process.
          const own = sepayConnectsPerOrg.take(orgId);
          const ticket = own.allowed ? [sepayConnectsAll.take('all')].find((t) => !t.allowed) : own;
          if (ticket) throw new DomainError('RATE_LIMITED', 429, 'Đã thử kết nối SePay nhiều lần trong phút này, hãy đợi một lát rồi thử lại', { retryAfterSeconds: ticket.retryAfterSeconds });
          const listed = await provider.accounts(secret).catch((error: unknown) => {
            throw sepayConnectError(error);
          });
          // SePay gives a token no id of its own: the connection is keyed by the lowest id of the active bank accounts the token lists, nothing derived from the token (a rotated token for the same accounts is the same connection).
          const externalAccountId = sepayConnectionKey(listed);
          if (!externalAccountId) throw new DomainError('BANK_FEED_SEPAY_NO_ACCOUNT', 422, 'Mã API này chưa có tài khoản ngân hàng nào đang hoạt động trong SePay; hãy liên kết tài khoản ngân hàng ở SePay rồi thử lại');
          const sealed = channels.broker.seal(secret, { orgId, provider: provider.id, externalAccountId });
          const command: ChannelConnectInput = {
            provider: provider.id,
            externalAccountId,
            displayName: input.displayName ?? 'SePay',
            scopes: [],
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          const { connectionId } = await runtime.execute<{ connectionId: string }>('kernel.channel.connect', command, { actor, orgId });
          return { connectionId };
        }),
      ),
      // Stateless pre-save probe for an unsaved SePay credential draft (#8835): owner/admin only, fixed origin via guardedRequest, rate-limited, zero DB writes.
      testSepay: os.bankFeeds.testSepay.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối nguồn giao dịch ngân hàng');
          const hosted = channels?.bankFeedHosted;
          if (!channels || !hosted || !Object.hasOwn(hosted, 'bank_sepay')) {
            throw new DomainError('BANK_FEED_SEPAY_DISABLED', 404, 'Nguồn giao dịch SePay chưa được bật trên máy chủ này');
          }
          const host = resolveSepayProbeHost(hosted.bank_sepay as BankFeedProvider);
          return probeSepayDraft(
            {
              limiter: connectorProbeLimiter,
              host,
              ...(channels.connectorProbeRequest ? { request: channels.connectorProbeRequest } : {}),
              ...(channels.connectClock ? { now: channels.connectClock } : {}),
            },
            actor,
            orgId,
            input,
          );
        }),
      ),
      // The webhook hook key (#4203): no idempotency key, so a replay never hands the secret out again; the answer is the key, shown once.
      hookSet: os.bankFeeds.hookSet.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.execute('finance.bank_feed.hook_set', input, { actor, orgId }))),
      hook: os.bankFeeds.hook.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query('finance.bank_feed.hook', input, { actor, orgId }))),
      map: os.bankFeeds.map.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank_feed.map', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      unmap: os.bankFeeds.unmap.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank_feed.unmap', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      disconnect: os.bankFeeds.disconnect.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank_feed.disconnect', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    bankAccountNumbers: {
      list: os.bankAccountNumbers.list.handler(({ context }) => inFinance(context, (orgId, actor) => runtime.query('finance.bank_account_number.list', {}, { actor, orgId }))),
      set: os.bankAccountNumbers.set.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank_account_number.set', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      clear: os.bankAccountNumbers.clear.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('finance.bank_account_number.clear', rest, { actor, orgId, idempotencyKey });
        }),
      ),
    },
    exportTemplates: {
      list: os.exportTemplates.list.handler(({ context, input }) =>
        inFinance(context, (orgId, actor) => runtime.query('finance.export_template.list', input ?? {}, { actor, orgId })),
      ),
      create: os.exportTemplates.create.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới tạo được mẫu xuất Excel');
          return runtime.execute('finance.export_template.create', input, { actor, orgId });
        }),
      ),
      update: os.exportTemplates.update.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới sửa được mẫu xuất Excel');
          return runtime.execute('finance.export_template.update', input, { actor, orgId });
        }),
      ),
      delete: os.exportTemplates.delete.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xóa được mẫu xuất Excel');
          return runtime.execute('finance.export_template.delete', input, { actor, orgId });
        }),
      ),
      suggest: os.exportTemplates.suggest.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới tạo được mẫu xuất Excel');
          const suggestAi = await withKillSwitchOff(runtime, { actor, orgId }, financeExportTemplateSuggestAi);
          return suggestExportTemplateDraft(suggestAi, orgId, actor.userId, input);
        }),
      ),
    },
    integrationProbes: {
      test: os.integrationProbes.test.handler(({ context, input }) =>
        inFinance(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối');
          return runIntegrationProbe(
            {
              runtime,
              einvoiceProviders: channels?.einvoiceProviders,
              bankFeedSandbox: channels?.bankFeedSandbox,
              bankFeedHosted: channels?.bankFeedHosted,
              misaAmisProbeClient: channels?.misaAmisProbeClient,
              misaAspProbeClient: channels?.misaAspProbeClient,
            },
            actor,
            orgId,
            input,
          );
        }),
      ),
    },
    // Email (#540, email plan 3.4). A new domain's proof token and DKIM key are made here and the private half is sealed by the credential broker
    // before the command sees it (the API never opens a credential, ADR-0025); the worker's check reads the DNS records. The commands check the role again.
    email: {
      domains: os.email.domains.handler(({ context }) => inEmail(context, (orgId, actor) => runtime.query('email.sender_domain.list', {}, { actor, orgId }))),
      addDomain: os.email.addDomain.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới thêm được tên miền gửi thư');
          const domain = normalizeDomain(input.domain);
          if (!domain) throw new DomainError('SENDER_DOMAIN_INVALID', 422, 'Hãy nhập tên miền công khai của doanh nghiệp, ví dụ congty.vn (không phải địa chỉ thư, đường dẫn hay tên nội bộ)');
          if (!channels || channels.broker.id === 'none') throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
          // A repeat and the cap are refused before a 2048-bit key is made, so repeated calls cost no CPU (the command checks them again in its transaction).
          const have = await runtime.query<{ domains: Array<{ domain: string }> }>('email.sender_domain.list', {}, { actor, orgId });
          if (have.domains.some((d) => d.domain === domain)) throw new DomainError('SENDER_DOMAIN_EXISTS', 409, 'Tên miền này đã có trong danh sách của bạn');
          if (have.domains.length >= MAX_SENDER_DOMAINS_PER_ORG) throw new DomainError('SENDER_DOMAIN_LIMIT', 409, `Mỗi tổ chức có tối đa ${MAX_SENDER_DOMAINS_PER_ORG} tên miền gửi thư`);
          const material = await newDomainMaterial();
          const sealed = channels.broker.seal(material.privateKeyPem, { orgId, provider: EMAIL_DKIM_PROVIDER, externalAccountId: domain });
          return runtime.execute(
            'email.sender_domain.add',
            { domain, dkimSelector: material.dkimSelector, dkimPublicKey: material.dkimPublicKey, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
            { actor, orgId },
          );
        }),
      ),
      checkDomain: os.email.checkDomain.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sender_domain.check', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      removeDomain: os.email.removeDomain.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sender_domain.remove', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      setDefaultDomain: os.email.setDefaultDomain.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sender_domain.set_default', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      deliverabilityHealth: os.email.deliverabilityHealth.handler(({ context }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.deliverability.health', {}, { actor, orgId })),
      ),
      resumeApiGuard: os.email.resumeApiGuard.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) =>
          runtime.execute('email.api_guard.resume', {}, { actor, orgId, idempotencyKey: input.idempotencyKey }),
        ),
      ),
      from: os.email.from.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.sender.from', input, { actor, orgId }))),
      topics: os.email.topics.handler(({ context }) => inEmail(context, (orgId, actor) => runtime.query('email.topic.list', {}, { actor, orgId }))),
      createTopic: os.email.createTopic.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.topic.create', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      updateTopic: os.email.updateTopic.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.topic.update', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      contacts: os.email.contacts.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.contact.list', input, { actor, orgId }))),
      createContact: os.email.createContact.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.contact.create', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      consentHistory: os.email.consentHistory.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.consent.history', input, { actor, orgId })),
      ),
      changeSubscription: os.email.changeSubscription.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.subscription.change', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      contactOptOut: os.email.contactOptOut.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.contact.opt_out', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      contactInvite: os.email.contactInvite.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.contact.invite', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      revokeUnsubscribeToken: os.email.revokeUnsubscribeToken.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.unsubscribe_token.revoke', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      signupForms: os.email.signupForms.handler(({ context }) => inEmail(context, (orgId, actor) => runtime.query('email.signup_form.list', {}, { actor, orgId }))),
      createSignupForm: os.email.createSignupForm.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.signup_form.create', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      updateSignupForm: os.email.updateSignupForm.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.signup_form.update', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      suggestSignupFormCopyWithAi: os.email.suggestSignupFormCopyWithAi.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') {
            throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới gợi ý nội dung biểu mẫu được');
          }
          const { topics } = await runtime.query<{ topics: Array<{ id: string; name: string; preferenceText: string; archivedAt: string | null }> }>(
            'email.topic.list',
            {},
            { actor, orgId },
          );
          const topic = topics.find((tp) => tp.id === input.topicId && tp.archivedAt === null);
          if (!topic) {
            throw new DomainError('TOPIC_NOT_FOUND', 404, 'Chủ đề email không tồn tại hoặc đã lưu trữ');
          }
          const emailWriter = aiEnabled ? channels?.emailWriter : undefined;
          if (!emailWriter?.suggestSignupFormCopy) {
            throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
          }
          const ticket = emailDrafts.take(orgId, actor.userId);
          if (!ticket.allowed) {
            throw new DomainError(
              'RATE_LIMITED',
              429,
              ticket.reason === 'busy'
                ? 'Đang gợi ý nội dung biểu mẫu bằng AI, hãy đợi xong rồi thử lại'
                : 'Đã gợi ý bằng AI nhiều lần trong phút này, hãy thử lại sau ít phút',
              { retryAfterSeconds: ticket.retryAfterSeconds },
            );
          }
          let result: Awaited<ReturnType<NonNullable<EmailWriter['suggestSignupFormCopy']>>>;
          try {
            result = await emailWriter.suggestSignupFormCopy({
              topicName: topic.name,
              preferenceText: topic.preferenceText,
              goal: input.goal ?? null,
              language: input.language,
            });
          } catch (error: unknown) {
            refuseBudget(error);
            console.error('[email-ai] signup form copy suggest failed', error instanceof Error ? error.name : typeof error);
            throw new DomainError(
              'AI_DRAFT_FAILED',
              503,
              `${COWORKERS.marketing} không gợi ý được nội dung biểu mẫu lúc này, hãy thử lại sau`,
            );
          } finally {
            ticket.release();
          }
          if (result.kind !== 'draft') {
            throw new DomainError(
              'AI_DRAFT_EMPTY',
              422,
              `${COWORKERS.marketing} không gợi ý được tiêu đề phù hợp từ chủ đề này, hãy bổ sung mô tả ngắn`,
            );
          }
          return result.draft;
        }),
      ),
      previewImport: os.email.previewImport.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.import.preview', input, { actor, orgId })),
      ),
      commitImport: os.email.commitImport.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.import.commit', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      templates: os.email.templates.handler(({ context }) => inEmail(context, (orgId, actor) => runtime.query('email.template.list', {}, { actor, orgId }))),
      templateStarters: os.email.templateStarters.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.template.starters', input, { actor, orgId })),
      ),
      template: os.email.template.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.template.get', input, { actor, orgId }))),
      createTemplate: os.email.createTemplate.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.template.create', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      updateTemplate: os.email.updateTemplate.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.template.update', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      publishTemplate: os.email.publishTemplate.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.template.publish', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      archiveTemplate: os.email.archiveTemplate.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.template.archive', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      deleteTemplate: os.email.deleteTemplate.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.template.delete', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      messages: os.email.messages.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.message.list', input, { actor, orgId }))),
      apiUsageOverview: os.email.apiUsageOverview.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.api_usage.overview', input, { actor, orgId })),
      ),
      apiPlaygroundPreview: os.email.apiPlaygroundPreview.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới dùng được Email API Playground');
          return runtime.query<EmailApiPlaygroundPreviewResult>('email.api_playground.preview', input, { actor, orgId });
        }),
      ),
      apiPlaygroundTestSend: os.email.apiPlaygroundTestSend.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới gửi thử được Email API');
          const { idempotencyKey, ...rest } = input;
          return runtime.execute<EmailApiPlaygroundTestSendResult>('email.api_playground.test_send', rest, {
            actor,
            orgId,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
        }),
      ),
      audiences: os.email.audiences.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.audience.list', input, { actor, orgId }))),
      audience: os.email.audience.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.audience.get', input, { actor, orgId }))),
      previewAudienceCount: os.email.previewAudienceCount.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.audience.preview_count', input, { actor, orgId })),
      ),
      draftSegmentFilterWithAi: os.email.draftSegmentFilterWithAi.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin' && role !== 'member') {
            throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không gợi ý được bộ lọc phân khúc');
          }
          const emailWriter = aiEnabled ? channels?.emailWriter : undefined;
          if (!emailWriter?.draftSegmentFilter) {
            throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
          }
          const topicList = await runtime.query<EmailTopicList>('email.topic.list', {}, { actor, orgId });
          const availableTopics = topicList.topics
            .filter((tp) => !tp.archivedAt)
            .map((tp) => ({ id: tp.id, name: tp.name }));
          let availableDealStages: Array<{ id: string; name: string; kind: 'open' | 'won' | 'lost' }> = [];
          try {
            const stages = await runtime.query<Array<{ id: string; name: string; kind: 'open' | 'won' | 'lost' }>>(
              'crm.stage.list',
              {},
              { actor, orgId },
            );
            availableDealStages = stages.map((st) => ({ id: st.id, name: st.name, kind: st.kind }));
          } catch {
            availableDealStages = [];
          }
          let availableCompanies: Array<{ id: string; name: string }> = [];
          try {
            const parties = await runtime.query<PartyChoice[]>(
              'crm.party.search',
              { q: '', limit: PARTY_SEARCH_LIMIT },
              { actor, orgId },
            );
            availableCompanies = parties
              .filter((p) => p.kind === 'organization')
              .map((p) => ({ id: p.id, name: p.name }));
          } catch {
            availableCompanies = [];
          }
          const ticket = emailDrafts.take(orgId, actor.userId);
          if (!ticket.allowed) {
            throw new DomainError(
              'RATE_LIMITED',
              429,
              ticket.reason === 'busy'
                ? 'Đang gợi ý bộ lọc phân khúc bằng AI, hãy đợi xong rồi thử lại'
                : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút',
              { retryAfterSeconds: ticket.retryAfterSeconds },
            );
          }
          let draftResult: Awaited<ReturnType<NonNullable<EmailWriter['draftSegmentFilter']>>>;
          try {
            draftResult = await emailWriter.draftSegmentFilter({
              description: input.description,
              language: input.language,
              availableTopics,
              availableDealStages,
              availableCompanies,
            });
          } catch (error: unknown) {
            refuseBudget(error);
            console.error('[email-ai] segment filter draft failed', error instanceof Error ? error.name : typeof error);
            throw new DomainError(
              'AI_DRAFT_FAILED',
              503,
              `${COWORKERS.marketing} không gợi ý được bộ lọc lúc này, hãy thử lại sau`,
            );
          } finally {
            ticket.release();
          }
          if (draftResult.kind !== 'draft') {
            throw new DomainError(
              'AI_DRAFT_EMPTY',
              422,
              `${COWORKERS.marketing} chưa trích xuất được điều kiện lọc phù hợp từ mô tả này, hãy viết rõ hơn`,
            );
          }
          const validatedFilter = zEmailSegmentFilter.parse(draftResult.draft.filter);
          return {
            filter: validatedFilter,
            suggestedName: draftResult.draft.suggestedName,
            aiDrafted: true as const,
          };
        }),
      ),
      createAudience: os.email.createAudience.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.audience.create', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      updateAudience: os.email.updateAudience.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.audience.update', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      addAudienceMembers: os.email.addAudienceMembers.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.audience.members.add', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      removeAudienceMembers: os.email.removeAudienceMembers.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.audience.members.remove', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      campaigns: os.email.campaigns.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.campaign.list', input, { actor, orgId }))),
      campaign: os.email.campaign.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.campaign.get', input, { actor, orgId }))),
      campaignAnalytics: os.email.campaignAnalytics.handler(({ context, input }) => inEmail(context, (orgId, actor) => runtime.query('email.campaign.analytics', input, { actor, orgId }))),
      createCampaign: os.email.createCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.create', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      updateCampaign: os.email.updateCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.update', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      cloneCampaign: os.email.cloneCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.clone', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      submitCampaign: os.email.submitCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.submit', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      decideCampaign: os.email.decideCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.decide', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      scheduleCampaign: os.email.scheduleCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.schedule', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      suggestCampaignSendTime: os.email.suggestCampaignSendTime.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const suggestion = await runtime.query<EmailCampaignSendTimeSuggestion>(
            'email.campaign.send_time_suggest',
            {
              audienceId: input.audienceId,
              ...(input.campaignId ? { campaignId: input.campaignId } : {}),
              language: input.language,
            },
            { actor, orgId },
          );
          const emailWriter = aiEnabled ? channels?.emailWriter : undefined;
          if (!input.rephraseWithAi || !emailWriter?.rephraseSendTimeExplanation) {
            return suggestion;
          }
          const topSlot = suggestion.slots[0];
          if (!topSlot) return suggestion;
          const ticket = emailDrafts.take(orgId, actor.userId);
          if (!ticket.allowed) {
            return suggestion;
          }
          try {
            const rephrased = await emailWriter.rephraseSendTimeExplanation({
              language: input.language,
              source: suggestion.source,
              fallbackReason: suggestion.fallbackReason,
              weekday: topSlot.weekday,
              hour: topSlot.hour,
              slotClicks: topSlot.clickCount,
              slotReplies: topSlot.replyCount,
              totalDelivered: suggestion.sample.deliveredCount,
              totalClicks: suggestion.sample.clickCount,
              totalReplies: suggestion.sample.replyCount,
              windowDays: suggestion.sample.windowDays,
              minDelivered: suggestion.sample.minDelivered,
              minEngagement: suggestion.sample.minEngagement,
              plainExplanation: suggestion.explanation,
            });
            if (rephrased.kind === 'explanation') {
              return {
                ...suggestion,
                explanation: rephrased.explanation,
                explanationSource: 'ai' as const,
              };
            }
          } catch (error: unknown) {
            // Optional rephrase degrades cleanly to the deterministic sentence on budget exhaustion or provider failure.
            if (!(error instanceof AiBudgetExhaustedError)) {
              console.error('[email-ai] send-time rephrase failed', error instanceof Error ? error.name : typeof error);
            }
          } finally {
            ticket.release();
          }
          return suggestion;
        }),
      ),
      pickCampaignWinner: os.email.pickCampaignWinner.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.pick_winner', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      pauseCampaign: os.email.pauseCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.pause', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      resumeCampaign: os.email.resumeCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.resume', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      cancelCampaign: os.email.cancelCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.cancel', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      testSendCampaign: os.email.testSendCampaign.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.campaign.test_send', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      marketingStatus: os.email.marketingStatus.handler(({ context }) => inEmail(context, (orgId, actor) => runtime.query('email.marketing.status', {}, { actor, orgId }))),
      updateMarketingSetting: os.email.updateMarketingSetting.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.marketing_setting.update', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      resumeMarketingGuard: os.email.resumeMarketingGuard.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.guard.resume', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      lint: os.email.lint.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.lint', input, { actor, orgId })),
      ),
      draftCampaignWithAi: os.email.draftCampaignWithAi.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin' && role !== 'member') {
            throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không soạn được chiến dịch email');
          }
          const lintPre = await runtime.query<EmailLintResult>(
            'email.lint',
            { kind: 'campaign', subject: 'x', preheader: '', blocks: [] },
            { actor, orgId },
          );
          const emailWriter = aiEnabled ? channels?.emailWriter : undefined;
          if (!emailWriter) {
            throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
          }
          const ticket = emailDrafts.take(orgId, actor.userId);
          if (!ticket.allowed) {
            throw new DomainError(
              'RATE_LIMITED',
              429,
              ticket.reason === 'busy'
                ? 'Đang soạn nháp email bằng AI, hãy đợi xong rồi thử lại'
                : 'Đã soạn bằng AI nhiều lần trong phút này, hãy thử lại sau ít phút',
              { retryAfterSeconds: ticket.retryAfterSeconds },
            );
          }
          let draftResult: Awaited<ReturnType<Pick<EmailWriter, 'draft'>['draft']>>;
          try {
            draftResult = await emailWriter.draft({
              brief: input.brief,
              audienceDescription: input.audienceDescription ?? null,
              voice: input.voice ?? null,
              language: input.language,
            });
          } catch (error: unknown) {
            refuseBudget(error);
            console.error('[email-ai] draft failed', error instanceof Error ? error.name : typeof error);
            throw new DomainError('AI_DRAFT_FAILED', 503, `${COWORKERS.marketing} không soạn được chiến dịch email lúc này, hãy thử lại sau`);
          } finally {
            ticket.release();
          }
          if (draftResult.kind !== 'draft') {
            throw new DomainError('AI_DRAFT_EMPTY', 422, `${COWORKERS.marketing} không soạn được chiến dịch email từ mô tả này, hãy viết rõ hơn`);
          }
          const subject = fitCampaignSubject(draftResult.draft.subject, lintPre.qcLabelEnabled);
          const blocks = draftResult.draft.blocks as EmailBlock[];
          const lintIssues = lintEmailCampaignContent({
            subject,
            preheader: draftResult.draft.preheader,
            blocks,
            qcLabelEnabled: lintPre.qcLabelEnabled,
          });
          return {
            subject,
            preheader: draftResult.draft.preheader,
            blocks,
            utmCampaign: draftResult.draft.utmCampaign,
            aiDrafted: true as const,
            lintIssues,
          };
        }),
      ),
      rewriteCampaignWithAi: os.email.rewriteCampaignWithAi.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin' && role !== 'member') {
            throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không viết lại được chiến dịch email');
          }
          const lintPre = await runtime.query<EmailLintResult>(
            'email.lint',
            { kind: 'campaign', subject: 'x', preheader: '', blocks: [] },
            { actor, orgId },
          );
          const emailWriter = aiEnabled ? channels?.emailWriter : undefined;
          if (!emailWriter) {
            throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
          }
          const ticket = emailDrafts.take(orgId, actor.userId);
          if (!ticket.allowed) {
            throw new DomainError(
              'RATE_LIMITED',
              429,
              ticket.reason === 'busy'
                ? 'Đang chờ AI viết lại email, hãy đợi xong rồi thử tiếp'
                : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút',
              { retryAfterSeconds: ticket.retryAfterSeconds },
            );
          }
          let rewriteResult: Awaited<ReturnType<Pick<EmailWriter, 'rewrite'>['rewrite']>>;
          try {
            rewriteResult = await emailWriter.rewrite({
              subject: input.subject,
              preheader: input.preheader,
              blocks: input.blocks as EmailWriterBlock[],
              action: input.action,
              instruction: input.instruction ?? null,
              voice: input.voice ?? null,
              language: input.language,
            });
          } catch (error: unknown) {
            refuseBudget(error);
            console.error('[email-ai] rewrite failed', error instanceof Error ? error.name : typeof error);
            throw new DomainError('AI_DRAFT_FAILED', 503, `${COWORKERS.marketing} không viết lại được chiến dịch email lúc này, hãy thử lại sau`);
          } finally {
            ticket.release();
          }
          if (rewriteResult.kind !== 'rewrite') {
            throw new DomainError('AI_REWRITE_EMPTY', 422, `${COWORKERS.marketing} không viết lại được nội dung này, hãy thử cách khác`);
          }
          const keepBody = input.action === 'subject_variants';
          const subject = fitCampaignSubject(
            keepBody ? input.subject : rewriteResult.rewrite.subject,
            lintPre.qcLabelEnabled,
          );
          const preheader = keepBody ? input.preheader : rewriteResult.rewrite.preheader;
          const blocks = keepBody ? input.blocks : (rewriteResult.rewrite.blocks as EmailBlock[]);
          const subjectVariants = rewriteResult.rewrite.subjectVariants.map((v) =>
            fitCampaignSubject(v, lintPre.qcLabelEnabled),
          );
          const lintIssues = lintEmailCampaignContent({
            subject,
            preheader,
            blocks,
            qcLabelEnabled: lintPre.qcLabelEnabled,
          });
          return {
            subject,
            preheader,
            blocks,
            subjectVariants,
            aiDrafted: true as const,
            lintIssues,
          };
        }),
      ),
      summarizeCampaignWithAi: os.email.summarizeCampaignWithAi.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin' && role !== 'member') {
            throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không tóm tắt được kết quả chiến dịch');
          }
          // Fetch campaign aggregates only; zero recipient email addresses or names are ever sent to AI.
          const detail = await runtime.query<EmailCampaignDetail>('email.campaign.get', { id: input.campaignId }, { actor, orgId });
          const emailWriter = aiEnabled ? channels?.emailWriter : undefined;
          if (!emailWriter?.summarizeCampaign) {
            throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
          }
          if (detail.analytics.sentCount === 0 && detail.analytics.deliveredCount === 0) {
            throw new DomainError('CAMPAIGN_SUMMARY_NO_DATA', 422, 'Chiến dịch chưa có lượt gửi nào để tóm tắt kết quả');
          }
          const ticket = emailDrafts.take(orgId, actor.userId);
          if (!ticket.allowed) {
            throw new DomainError(
              'RATE_LIMITED',
              429,
              ticket.reason === 'busy'
                ? 'Đang chờ AI tóm tắt chiến dịch, hãy đợi xong rồi thử tiếp'
                : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút',
              { retryAfterSeconds: ticket.retryAfterSeconds },
            );
          }
          let summaryResult: Awaited<ReturnType<NonNullable<Pick<EmailWriter, 'summarizeCampaign'>['summarizeCampaign']>>>;
          try {
            summaryResult = await emailWriter.summarizeCampaign({
              campaignName: detail.campaign.name,
              status: detail.campaign.status,
              language: input.language,
              sentCount: detail.analytics.sentCount,
              deliveredCount: detail.analytics.deliveredCount,
              bouncedCount: detail.analytics.bouncedCount,
              hardBouncedCount: detail.analytics.hardBouncedCount,
              softBouncedCount: detail.analytics.softBouncedCount,
              complainedCount: detail.analytics.complainedCount,
              unsubscribedCount: detail.analytics.unsubscribedCount,
              clickTrackingEnabled: detail.analytics.clickTrackingEnabled,
              totalClicks: detail.analytics.totalClicks,
              openTrackingEnabled: detail.analytics.openTrackingEnabled,
              openCount: detail.analytics.openCount,
              ...(detail.analytics.ab
                ? {
                    abEnabled: detail.campaign.abEnabled,
                    abWinner: detail.campaign.abWinner,
                    abVariantADelivered: detail.analytics.ab.variantA.delivered,
                    abVariantBDelivered: detail.analytics.ab.variantB.delivered,
                    abVariantAClicks: detail.analytics.ab.variantA.clicked,
                    abVariantBClicks: detail.analytics.ab.variantB.clicked,
                  }
                : { abEnabled: detail.campaign.abEnabled, abWinner: detail.campaign.abWinner }),
            });
          } catch (error: unknown) {
            refuseBudget(error);
            console.error('[email-ai] campaign summary failed', error instanceof Error ? error.name : typeof error);
            throw new DomainError('AI_SUMMARY_FAILED', 503, `${COWORKERS.marketing} chưa tóm tắt được chiến dịch lúc này, hãy thử lại sau`);
          } finally {
            ticket.release();
          }
          if (summaryResult.kind === 'none') {
            if (summaryResult.code === 'FIGURES') {
              throw new DomainError(
                'AI_SUMMARY_FIGURE_INVENTED',
                422,
                `${COWORKERS.marketing} đã viết một con số không có trong số liệu của chiến dịch nên bản tóm tắt bị bỏ; hãy thử lại`,
              );
            }
            if (summaryResult.code === 'EMPTY') {
              throw new DomainError(
                'AI_SUMMARY_EMPTY',
                422,
                `${COWORKERS.marketing} chưa viết được tóm tắt phù hợp cho chiến dịch này, hãy thử lại`,
              );
            }
            throw new DomainError(
              'AI_SUMMARY_FAILED',
              422,
              `${COWORKERS.marketing} không tạo được tóm tắt hợp lệ cho chiến dịch lúc này, hãy thử lại`,
            );
          }
          return summaryResult.summary;
        }),
      ),
      sequences: os.email.sequences.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.sequence.list', input, { actor, orgId })),
      ),
      sequence: os.email.sequence.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.sequence.get', input, { actor, orgId })),
      ),
      createSequence: os.email.createSequence.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sequence.create', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      updateSequence: os.email.updateSequence.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sequence.update', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      submitSequence: os.email.submitSequence.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sequence.submit', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      decideSequence: os.email.decideSequence.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sequence.decide', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      pauseSequence: os.email.pauseSequence.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sequence.pause', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      resumeSequence: os.email.resumeSequence.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sequence.resume', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      stopSequenceEnrollment: os.email.stopSequenceEnrollment.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('email.sequence.stop_enrollment', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      draftSequenceWithAi: os.email.draftSequenceWithAi.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin' && role !== 'member') {
            throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không soạn được chuỗi email');
          }
          const lintPre = await runtime.query<EmailLintResult>(
            'email.lint',
            { kind: 'campaign', subject: 'x', preheader: '', blocks: [] },
            { actor, orgId },
          );
          const emailWriter = aiEnabled ? channels?.emailWriter : undefined;
          if (!emailWriter?.draftSequence) {
            throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
          }
          const ticket = emailDrafts.take(orgId, actor.userId);
          if (!ticket.allowed) {
            throw new DomainError(
              'RATE_LIMITED',
              429,
              ticket.reason === 'busy'
                ? 'Đang soạn nháp chuỗi email bằng AI, hãy đợi xong rồi thử lại'
                : 'Đã soạn bằng AI nhiều lần trong phút này, hãy thử lại sau ít phút',
              { retryAfterSeconds: ticket.retryAfterSeconds },
            );
          }
          let draftResult: Awaited<ReturnType<NonNullable<EmailWriter['draftSequence']>>>;
          try {
            draftResult = await emailWriter.draftSequence({
              goal: input.goal,
              topicName: input.topicName ?? null,
              voice: input.voice ?? null,
              language: input.language,
            });
          } catch (error: unknown) {
            refuseBudget(error);
            console.error('[email-ai] sequence draft failed', error instanceof Error ? error.name : typeof error);
            throw new DomainError(
              'AI_DRAFT_FAILED',
              503,
              `${COWORKERS.marketing} không soạn được chuỗi email lúc này, hãy thử lại sau`,
            );
          } finally {
            ticket.release();
          }
          if (draftResult.kind !== 'draft') {
            throw new DomainError(
              'AI_DRAFT_EMPTY',
              422,
              `${COWORKERS.marketing} không soạn được chuỗi email từ mô tả này, hãy viết rõ hơn`,
            );
          }
          return {
            name: draftResult.draft.name,
            utmCampaign: draftResult.draft.utmCampaign,
            steps: draftResult.draft.steps.map((s) => {
              const subject = fitCampaignSubject(s.subject, lintPre.qcLabelEnabled, 200);
              const blocks = s.blocks as EmailBlock[];
              const lintIssues = lintEmailCampaignContent({
                subject,
                preheader: s.preheader,
                blocks,
                qcLabelEnabled: lintPre.qcLabelEnabled,
              });
              return {
                stepOrder: s.stepOrder,
                delayHours: s.delayHours,
                locale: input.language,
                subject,
                preheader: s.preheader,
                blocks,
                lintIssues,
              };
            }),
            aiDrafted: true as const,
          };
        }),
      ),
      sequenceFunnel: os.email.sequenceFunnel.handler(({ context, input }) =>
        inEmail(context, (orgId, actor) => runtime.query('email.sequence.funnel', input, { actor, orgId })),
      ),
      summarizeSequenceFunnelWithAi: os.email.summarizeSequenceFunnelWithAi.handler(({ context, input }) =>
        inEmail(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin' && role !== 'member') {
            throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không tóm tắt được phễu chuỗi email');
          }
          // Fetch aggregate sequence funnel only; zero contact emails, names, or email bodies are sent to AI.
          const funnel = await runtime.query<EmailSequenceFunnel>(
            'email.sequence.funnel',
            {
              sequenceId: input.sequenceId,
              dateRange: input.dateRange,
              statusFilter: input.statusFilter,
              language: input.language,
            },
            { actor, orgId },
          );
          const emailWriter = aiEnabled ? channels?.emailWriter : undefined;
          if (!emailWriter?.summarizeSequenceFunnel) {
            throw new DomainError('AI_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình AI (AI_BASE_URL, AI_MODEL)');
          }
          if (funnel.kpis.enrolled === 0 && funnel.kpis.totalSent === 0) {
            throw new DomainError(
              'SEQUENCE_FUNNEL_NO_DATA',
              422,
              'Chuỗi email chưa có người tham gia hoặc lượt gửi nào trong bộ lọc này để tóm tắt',
            );
          }
          const ticket = emailDrafts.take(orgId, actor.userId);
          if (!ticket.allowed) {
            throw new DomainError(
              'RATE_LIMITED',
              429,
              ticket.reason === 'busy'
                ? 'Đang chờ AI tóm tắt phễu chuỗi email, hãy đợi xong rồi thử tiếp'
                : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút',
              { retryAfterSeconds: ticket.retryAfterSeconds },
            );
          }
          let summaryResult: Awaited<
            ReturnType<NonNullable<Pick<EmailWriter, 'summarizeSequenceFunnel'>['summarizeSequenceFunnel']>>
          >;
          try {
            summaryResult = await emailWriter.summarizeSequenceFunnel({
              sequenceName: funnel.sequence.name,
              status: funnel.sequence.status,
              dateRange: funnel.filters.dateRange,
              statusFilter: funnel.filters.statusFilter,
              language: input.language,
              kpis: funnel.kpis,
              steps: funnel.steps.map((s) => ({
                stepOrder: s.stepOrder,
                delayHours: s.delayHours,
                reached: s.reached,
                waiting: s.waiting,
                sent: s.sent,
                delivered: s.delivered,
                bounced: s.bounced,
                replied: s.replied,
                unsubscribed: s.unsubscribed,
                negativeExits: s.negativeExits,
                deliveryRatePct: s.deliveryRatePct,
                bounceRatePct: s.bounceRatePct,
                replyRatePct: s.replyRatePct,
                unsubscribeRatePct: s.unsubscribeRatePct,
                negativeExitRatePct: s.negativeExitRatePct,
                conversionFromPrevPct: s.conversionFromPrevPct,
                dropoffFromPrevPct: s.dropoffFromPrevPct,
              })),
            });
          } catch (error: unknown) {
            refuseBudget(error);
            console.error('[email-ai] sequence funnel summary failed', error instanceof Error ? error.name : typeof error);
            throw new DomainError(
              'AI_SUMMARY_FAILED',
              503,
              `${COWORKERS.marketing} chưa tóm tắt được phễu chuỗi email lúc này, hãy thử lại sau`,
            );
          } finally {
            ticket.release();
          }
          if (summaryResult.kind === 'none') {
            if (summaryResult.code === 'FIGURES') {
              throw new DomainError(
                'AI_SUMMARY_FIGURE_INVENTED',
                422,
                `${COWORKERS.marketing} đã viết một con số không có trong số liệu của chuỗi email nên bản tóm tắt bị bỏ; hãy thử lại`,
              );
            }
            if (summaryResult.code === 'EMPTY') {
              throw new DomainError(
                'AI_SUMMARY_EMPTY',
                422,
                `${COWORKERS.marketing} chưa viết được tóm tắt phù hợp cho phễu chuỗi email này, hãy thử lại`,
              );
            }
            throw new DomainError(
              'AI_SUMMARY_FAILED',
              422,
              `${COWORKERS.marketing} không tạo được tóm tắt hợp lệ cho phễu chuỗi email lúc này, hãy thử lại`,
            );
          }
          return summaryResult.summary;
        }),
      ),
      webhooks: {
        list: os.email.webhooks.list.handler(({ context, input }) =>
          inEmail(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được webhook email');
            const listed = await runtime.query<EmailWebhookListResult>('email.webhook.list', input, { actor, orgId });
            return {
              ...listed,
              brokerAvailable: Boolean(channels?.broker) && channels?.broker.id !== 'none',
            };
          }),
        ),
        deliveries: os.email.webhooks.deliveries.handler(({ context, input }) =>
          inEmail(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được lịch sử gửi webhook email');
            return runtime.query<EmailWebhookDeliveriesResult>('email.webhook.deliveries', input, { actor, orgId });
          }),
        ),
        create: os.email.webhooks.create.handler(({ context, input }) =>
          inEmail(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới tạo được webhook email');
            const broker = channels?.broker;
            if (!broker || broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            }
            await assertWakeHostPublic(input.url, channels?.wakeResolve);
            const endpointId = randomUUID();
            const made = makeEmailWebhookSecret(broker, orgId, endpointId);
            const webhook = await runtime.execute<EmailWebhookRecord>(
              'email.webhook.create',
              {
                id: endpointId,
                url: input.url,
                events: input.events,
                enabled: input.enabled,
                keyId: made.credential.keyId,
                secretEnvelope: made.credential.secretEnvelope,
                secretHint: made.credential.secretHint,
              },
              { actor, orgId },
            );
            return {
              webhook,
              secret: webhook.secretHint === made.credential.secretHint ? made.secret : null,
            };
          }),
        ),
        update: os.email.webhooks.update.handler(({ context, input }) =>
          inEmail(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới cập nhật được webhook email');
            await assertWakeHostPublic(input.url, channels?.wakeResolve);
            const { idempotencyKey, ...rest } = input;
            return runtime.execute<EmailWebhookRecord>(
              'email.webhook.update',
              rest,
              { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) },
            );
          }),
        ),
        rotateSecret: os.email.webhooks.rotateSecret.handler(({ context, input }) =>
          inEmail(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xoay được khóa bí mật webhook email');
            const broker = channels?.broker;
            if (!broker || broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            }
            const made = makeEmailWebhookSecret(broker, orgId, input.endpointId);
            const webhook = await runtime.execute<EmailWebhookRecord>(
              'email.webhook.rotate_secret',
              {
                endpointId: input.endpointId,
                keyId: made.credential.keyId,
                secretEnvelope: made.credential.secretEnvelope,
                secretHint: made.credential.secretHint,
              },
              { actor, orgId },
            );
            return {
              webhook,
              secret: webhook.secretHint === made.credential.secretHint ? made.secret : null,
            };
          }),
        ),
        delete: os.email.webhooks.delete.handler(({ context, input }) =>
          inEmail(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xóa được webhook email');
            const { idempotencyKey, ...rest } = input;
            return runtime.execute<EmailWebhookDeleteResult>(
              'email.webhook.delete',
              rest,
              { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) },
            );
          }),
        ),
        ping: os.email.webhooks.ping.handler(({ context, input }) =>
          inEmail(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới gửi thử được webhook email');
            const { idempotencyKey, ...rest } = input;
            return runtime.execute<EmailWebhookPingResult>(
              'email.webhook.ping',
              rest,
              { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) },
            );
          }),
        ),
        replay: os.email.webhooks.replay.handler(({ context, input }) =>
          inEmail(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới gửi lại được webhook email');
            const { idempotencyKey, ...rest } = input;
            return runtime.execute<EmailWebhookReplayResult>(
              'email.webhook.replay',
              rest,
              { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) },
            );
          }),
        ),
      },
    },
    // Ads (ADR-0040, #2217). The sandbox's secret is made and sealed here, and the account linked at once; the API never
    // opens a credential, and the first sync (the worker's) reads the platform. The commands check the role again.
    ads: {
      accounts: os.ads.accounts.handler(({ context }) =>
        inAds(context, async (orgId, actor) => {
          const rows = await runtime.query<Array<Omit<AdAccountView, 'resultKinds'>>>('ads.account.list', {}, { actor, orgId });
          // The result keys an owner may pick come from the platform's adapter, which the module does not have.
          return rows.map((row) => ({ ...row, resultKinds: [...(channels?.adsPlatforms?.[row.provider]?.capabilities.resultKinds ?? [])] }));
        }),
      ),
      liveAccounts: os.ads.liveAccounts.handler(({ context }) => inAds(context, (orgId, actor) => runtime.query('ads.account.live', {}, { actor, orgId }))),
      liveLaunches: os.ads.liveLaunches.handler(({ context }) => inAds(context, (orgId, actor) => runtime.query('ads.launch.live', {}, { actor, orgId }))),
      connectSandbox: os.ads.connectSandbox.handler(({ context, input }) =>
        inAds(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được tài khoản quảng cáo');
          if (!channels || !Object.hasOwn(channels.adsPlatforms ?? {}, 'sandbox_ads')) throw new DomainError('ADS_SANDBOX_DISABLED', 404, 'Nền tảng quảng cáo thử nghiệm chưa được bật');
          // Sandbox-only: the external account id derives from the request's idempotency key so a retry of this call
          // resolves to the same account (same connection, same link). A real adapter must NOT copy this: real
          // external account ids come from the platform's own account directory during OAuth or credential exchange,
          // never from an idempotency key.
          const login = sandboxAdPlatform().connect({ displayName: input.displayName, key: input.idempotencyKey, ...(input.currency ? { currency: input.currency } : {}) });
          const sealed = channels.broker.seal(login.secret, { orgId, provider: login.provider, externalAccountId: login.externalAccountId });
          const command: ChannelConnectInput = {
            provider: login.provider,
            externalAccountId: login.externalAccountId,
            displayName: login.displayName,
            scopes: [],
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          const { connectionId, reconnected } = await runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, { actor, orgId });
          try {
            const { adAccountId } = await runtime.execute<{ adAccountId: string }>(
              'ads.account.link',
              { connectionId, ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}) },
              { actor, orgId, idempotencyKey: input.idempotencyKey },
            );
            return { connectionId, adAccountId };
          } catch (error) {
            // The link was refused (an entity to choose, one the caller may not use): no connection is left behind that no screen
            // lists, with its sealed credential. A connection this call only reconnected (a retry of a call whose answer was
            // lost) is the account's own, with its history: it stays.
            if (!reconnected) await runtime.execute('kernel.channel.disconnect', { connectionId }, { actor, orgId }).catch(() => undefined);
            throw error;
          }
        }),
      ),
      // The offline write connection of a sandbox account (W0b): its own sealed token with the permission that can change campaigns,
      // attached to the account the read connection linked. The owner's, and only while the org's switch is on (the command checks it).
      connectSandboxWrite: os.ads.connectSandboxWrite.handler(({ context, input }) =>
        inAds(context, async (orgId, actor) => {
          const { role } = await resolveMembership(runtime, context.user, context.orgSlug);
          if (role !== 'owner') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới kết nối được để chạy quảng cáo');
          if (!channels || !Object.hasOwn(channels.adsPlatforms ?? {}, 'sandbox_ads')) throw new DomainError('ADS_SANDBOX_DISABLED', 404, 'Nền tảng quảng cáo thử nghiệm chưa được bật');
          const target = await runtime.query<{ provider: string; externalAccountId: string; currency: string | null; name: string }>('ads.account.write_target', { adAccountId: input.adAccountId }, { actor, orgId });
          if (target.provider !== 'sandbox_ads') throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo thử nghiệm này');
          // The sandbox account's currency is known after its first sync; the writer's secret only carries it for show, so an account that has
          // not synced yet takes the sandbox's default.
          const login = sandboxWriteLogin({ externalAccountId: target.externalAccountId, currency: target.currency ?? 'VND' });
          const sealed = channels.broker.seal(login.secret, { orgId, provider: login.provider, externalAccountId: login.externalAccountId });
          const command: ChannelConnectInput = {
            provider: login.provider,
            externalAccountId: login.externalAccountId,
            displayName: target.name,
            scopes: [...login.scopes],
            expiresAt: null,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          };
          const { connectionId } = await runtime.execute<{ connectionId: string }>('kernel.channel.connect', command, { actor, orgId });
          try {
            const { adAccountId } = await runtime.execute<{ adAccountId: string }>('ads.account.link_write', { connectionId }, { actor, orgId, idempotencyKey: input.idempotencyKey });
            return { connectionId, adAccountId };
          } catch (error) {
            // Refused (the switch is off, the account has no read connection any more): no write connection is left behind with its
            // sealed token, one this call only reconnected included. A close that fails is still found by the switch-off, which closes
            // every write connection of the org whether or not an account refers to it.
            await runtime.execute('kernel.channel.disconnect', { connectionId }, { actor, orgId }).catch((closeError: unknown) => {
              console.warn(`[ads] a write connection whose link was refused could not be closed: ${closeError instanceof DomainError ? closeError.code : 'unknown'}`);
            });
            throw error;
          }
        }),
      ),
      // Closes an account's read connection and its write connection, dropping both sealed tokens (owners and admins).
      disconnectAccount: os.ads.disconnectAccount.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => runtime.execute('ads.account.disconnect', { adAccountId: input.adAccountId }, { actor, orgId, idempotencyKey: input.idempotencyKey })),
      ),
      configure: os.ads.configure.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.account.configure', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      requestSync: os.ads.requestSync.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.sync.request', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // Running ads (ADR-0043, #2294, W0a-1): the state of the switches and the caps, and the stops.
      // The deterministic spend-pace and cost-per-result flags (#2378): owners and admins.
      flags: os.ads.flags.handler(({ context }) => inAds(context, (orgId, actor) => runtime.query('ads.flags', {}, { actor, orgId }))),
      // The deterministic 7-day side-by-side comparison note across connected platforms (#2220): every member who reads Ads.
      weeklyNote: os.ads.weeklyNote.handler(({ context }) => inAds(context, (orgId, actor) => runtime.query('ads.weekly_note', {}, { actor, orgId }))),
      // The thresholds of those flags (#2378): owners and admins read and set them.
      flagSettings: os.ads.flagSettings.handler(({ context }) => inAds(context, (orgId, actor) => runtime.query('ads.flag_settings', {}, { actor, orgId }))),
      setFlagSettings: os.ads.setFlagSettings.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.flag_settings_set', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // Org ad-draft preference memory for Uy (#2474): drafters read; owners and admins adjust or reset.
      styleProfile: os.ads.styleProfile.handler(({ context }) => inAds(context, (orgId, actor) => runtime.query('ads.style_profile.get', {}, { actor, orgId }))),
      setStyleProfile: os.ads.setStyleProfile.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.style_profile.set', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // Campaign drafts (W1, #2295): built and checked here, nothing leaves Ludy; asking for approval is requestChange (campaign_launch).
      campaignDrafts: os.ads.campaignDrafts.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.campaign.drafts', input, { actor, orgId }))),
      campaignDraft: os.ads.campaignDraft.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.campaign.draft', input, { actor, orgId }))),
      flights: os.ads.flights.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.flights', input, { actor, orgId }))),
      saveCampaignDraft: os.ads.saveCampaignDraft.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.campaign.draft_save', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // Boost a published Social post (W3, #3834): the options, the newest boost of each of some posts, and drafting one (the same draft the builder makes; asking for
      // approval is requestChange, the same approval and launch as any plan).
      boostOptions: os.ads.boostOptions.handler(({ context }) => inAds(context, (orgId, actor) => runtime.query('ads.boost.options', {}, { actor, orgId }))),
      boostStates: os.ads.boostStates.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.boost.states', input, { actor, orgId }))),
      draftBoost: os.ads.draftBoost.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.boost.draft', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      discardCampaignDraft: os.ads.discardCampaignDraft.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.campaign.draft_discard', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // Cancelling a launch that has not started (W2-2): owners and admins; the approved plan's commitment against the caps is released.
      cancelLaunch: os.ads.cancelLaunch.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.launch.cancel', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // Stopping a launch that has started (W2-4a): owners and admins; its commitment against the caps stays to at least today and its objects at the platform are paused
      // afterwards, from the queue (never in this request).
      stopLaunch: os.ads.stopLaunch.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.launch.stop', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // Managing a running ad (W4, #3835): owners and admins. A pause, an archive, a lower budget and a shorter schedule only reduce spend: each is written here and queued, and the
      // platform is called by the manage job afterwards (never in this request). A resume, a raise and an extension are proposals (requestChange).
      pauseObject: os.ads.pauseObject.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.object.pause', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      archiveObject: os.ads.archiveObject.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.object.archive', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      lowerBudget: os.ads.lowerBudget.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.budget.lower', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      shortenSchedule: os.ads.shortenSchedule.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.schedule.shorten', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      cancelChange: os.ads.cancelChange.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.manage.cancel', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      manageState: os.ads.manageState.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.manage.state', input, { actor, orgId }))),
      manageSuggestions: os.ads.manageSuggestions.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.manage.suggestions', input, { actor, orgId }))),
      // Running a launch that needs attention again (W2-4b): owners and admins; the request is stamped here and the launch job takes it (never a platform call in this request).
      retryLaunch: os.ads.retryLaunch.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.launch.retry', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      // Asking the AI coworker for a draft (W1b): rationed by the same per-member and per-org budget as the other AI drafts (ai-draft-limit.ts, #386), since
      // each ask leads to a paid model call in the worker; no counter of its own. The answer, or why there is none, comes back through campaignRequests.
      campaignRequests: os.ads.campaignRequests.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.campaign.requests', input, { actor, orgId }))),
      requestCampaignDraft: os.ads.requestCampaignDraft.handler(({ context, input }) =>
        inAds(context, async (orgId, actor) => {
          const ticket = drafts.take(orgId, actor.type === 'user' ? actor.userId : 'system');
          if (!ticket.allowed) {
            throw new DomainError('RATE_LIMITED', 429, ticket.reason === 'busy' ? 'Đang chờ AI trả lời, hãy đợi xong rồi thử tiếp' : 'Đã dùng AI nhiều lần trong phút này, hãy thử lại sau ít phút', {
              retryAfterSeconds: ticket.retryAfterSeconds,
            });
          }
          try {
            const { idempotencyKey, ...rest } = input;
            return await runtime.execute('ads.campaign.draft_request', rest, { actor, orgId, idempotencyKey });
          } finally {
            ticket.release();
          }
        }),
      ),
      committed: os.ads.committed.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.committed', input, { actor, orgId }))),
      writeState: os.ads.writeState.handler(({ context }) => inAds(context, (orgId, actor) => runtime.query('ads.write.state', {}, { actor, orgId }))),
      // Asking for a change that opens the way to spend: a proposal in the Inbox, approved there (kernel.proposal.request).
      requestChange: os.ads.requestChange.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => runtime.execute('kernel.proposal.request', adsRequestOf(input), { actor, orgId, idempotencyKey: input.idempotencyKey })),
      ),
      proposal: os.ads.proposal.handler(({ context, input }) =>
        inAds(context, async (orgId, actor) => {
          const read = (await runtime.query('ads.proposal.change', input, { actor, orgId })) as { change: AdsChange | null; provider: string | null };
          // Only a plan to launch asks whether this server can: null for every other request, which launches nothing (#3675).
          return { change: read.change, canLaunch: read.change?.change === 'campaign_launch' ? adLaunchCapable(channels?.adsLaunchProviders ?? [], read.provider) : null };
        }),
      ),
      lowerCap: os.ads.lowerCap.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.cap.lower', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      writeDisable: os.ads.writeDisable.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.execute('ads.write.disable', { sharedApp: channels?.adsWriteAppShared ?? true }, { actor, orgId, idempotencyKey: input.idempotencyKey }))),
      disableAccountWrite: os.ads.disableAccountWrite.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => runtime.execute('ads.account.disable_write', { adAccountId: input.adAccountId }, { actor, orgId, idempotencyKey: input.idempotencyKey })),
      ),
      pauseAll: os.ads.pauseAll.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.execute('ads.pause_all', {}, { actor, orgId, idempotencyKey: input.idempotencyKey }))),
      // An owner's or admin's deletion of an account's stored figures and sync log (#2219).
      deleteHistory: os.ads.deleteHistory.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          return runtime.execute('ads.account.delete_history', rest, { actor, orgId, idempotencyKey });
        }),
      ),
      summary: os.ads.summary.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.spend.summary', input, { actor, orgId }))),
      managedSpend: os.ads.managedSpend.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.spend.managed', input, { actor, orgId }))),
      syncRuns: os.ads.syncRuns.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.sync.runs', input, { actor, orgId }))),
      invoices: os.ads.invoices.handler(({ context, input }) => inAds(context, (orgId, actor) => runtime.query('ads.invoices.list', input, { actor, orgId }))),
      invoicePostingSource: os.ads.invoicePostingSource.handler(({ context, input }) =>
        inAds(context, (orgId, actor) => runtime.query('ads.invoice.posting_source', input, { actor, orgId })),
      ),
    },
    // AI agents (ADR-0029). The kernel module owns them; a template of a module that is off answers MODULE_DISABLED.
    chart: {
      get: os.chart.get.handler(({ context }) => inOrg(context, (orgId, actor) => runtime.query('kernel.chart.get', {}, { actor, orgId }))),
      createPosition: os.chart.createPosition.handler(({ context, input }) => keyed(context, 'kernel.position.create', input)),
      updatePosition: os.chart.updatePosition.handler(({ context, input }) => keyed(context, 'kernel.position.update', input)),
      assign: os.chart.assign.handler(({ context, input }) => keyed(context, 'kernel.position.assign', input)),
      templates: os.chart.templates.handler(({ context }) =>
        inOrg(context, async (orgId, actor) => (await runtime.query<{ templates: z.infer<typeof zAgentTemplate>[] }>('kernel.agent.templates.list', {}, { actor, orgId })).templates),
      ),
      installTemplate: os.chart.installTemplate.handler(({ context, input }) => keyed(context, 'kernel.agent.template.install', input)),
    },
    agents: {
      update: os.agents.update.handler(({ context, input }) => keyed(context, 'kernel.agent.update', input)),
      budgets: os.agents.budgets.handler(({ context }) =>
        inOrg(context, async (orgId, actor) => (await runtime.query<{ budgets: z.infer<typeof zAgentBudget>[] }>('kernel.agent.budgets.list', {}, { actor, orgId })).budgets),
      ),
      setBudget: os.agents.setBudget.handler(({ context, input }) => keyed(context, 'kernel.agent.budget.set', input)),
      stop: os.agents.stop.handler(({ context, input }) => keyed(context, 'kernel.agent.kill_switch.engage', input)),
      release: os.agents.release.handler(({ context, input }) => keyed(context, 'kernel.agent.kill_switch.release', input)),
    },
    ai: {
      meter: os.ai.meter.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => ({ aiOn: aiEnabled, ...(await runtime.query<Omit<z.infer<typeof zAiMeter>, 'aiOn'>>('kernel.ai.meter.status', input, { actor, orgId })) })),
      ),
      usage: os.ai.usage.handler(({ context }) =>
        inOrg(context, async (orgId, actor) => ({ aiOn: aiEnabled, ...(await runtime.query<Omit<z.infer<typeof zAiUsageReport>, 'aiOn'>>('kernel.ai.usage.report', {}, { actor, orgId })) })),
      ),
    },
    tasks: {
      list: os.tasks.list.handler(({ context, input }) =>
        inOrg(context, async (orgId, actor) => (await runtime.query<{ tasks: z.infer<typeof zTask>[] }>('kernel.task.list', input, { actor, orgId })).tasks),
      ),
      get: os.tasks.get.handler(({ context, input }) => inOrg(context, (orgId, actor) => runtime.query('kernel.task.get', input, { actor, orgId }))),
      create: os.tasks.create.handler(({ context, input }) => keyed(context, 'kernel.task.create', input)),
      update: os.tasks.update.handler(({ context, input }) => keyed(context, 'kernel.task.update', input)),
      comment: os.tasks.comment.handler(({ context, input }) => keyed(context, 'kernel.task.comment', input)),
      setStatus: os.tasks.setStatus.handler(({ context, input }) => keyed(context, 'kernel.task.set_status', input)),
    },
    projects: {
      list: os.projects.list.handler(projectsQuery('projects.project.list')),
      portfolioOverview: os.projects.portfolioOverview.handler(projectsQuery('projects.portfolio.overview')),
      portfolioProfitability: os.projects.portfolioProfitability.handler(projectsQuery('projects.portfolio.profitability')),
      portfolioUtilization: os.projects.portfolioUtilization.handler(projectsQuery('projects.portfolio.utilization')),
      portfolioMarginAudit: os.projects.portfolioMarginAudit.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectPortfolioMarginAuditInputs>(
            'projects.portfolio.margin_audit_inputs',
            {
              ...(input.fromOn !== undefined && input.toOn !== undefined
                ? { fromOn: input.fromOn, toOn: input.toOn }
                : {}),
              ...(input.currency !== undefined ? { currency: input.currency } : {}),
              ...(input.includeArchived ? { includeArchived: true } : {}),
            },
            { actor, orgId },
          );
          return prepareProjectMarginAudit(
            projectMarginAuditCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
          );
        }),
      ),
      portfolioExecutiveBrief: os.projects.portfolioExecutiveBrief.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectPortfolioExecutiveBriefInputs>(
            'projects.portfolio.executive_brief_inputs',
            input.includeArchived ? { includeArchived: true } : {},
            { actor, orgId },
          );
          return prepareProjectPortfolioExecutiveBrief(
            projectPortfolioBriefCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
          );
        }),
      ),
      okrRiskBrief: os.projects.okrRiskBrief.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectOkrRiskBriefInputs>(
            'projects.okr.risk_brief_inputs',
            {
              ...(input.quarter ? { quarter: input.quarter } : {}),
              ...(input.objectiveId ? { objectiveId: input.objectiveId } : {}),
            },
            { actor, orgId },
          );
          return prepareProjectOkrRiskBrief(
            projectOkrRiskBriefCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
          );
        }),
      ),
      cashGapBrief: os.projects.cashGapBrief.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectCashGapBriefInputs>(
            'projects.cash_gap.brief_inputs',
            input.includeArchived ? { includeArchived: true } : {},
            { actor, orgId },
          );
          return prepareProjectCashGapBrief(
            projectCashGapBriefCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
          );
        }),
      ),
      get: os.projects.get.handler(projectsQuery('projects.project.get')),
      board: os.projects.board.handler(projectsQuery('projects.board')),
      scheduleAssist: os.projects.scheduleAssist.handler(({ context, input }) =>
        inProjects(context, (orgId, actor) =>
          runProjectScheduleAssist({ runtime, ai: projectScheduleCoworker }, orgId, actor, input),
        ),
      ),
      weeklyStatus: os.projects.weeklyStatus.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectWeeklyStatusSource>(
            'projects.weekly_status_source',
            {
              projectId: input.projectId,
              ...(input.audience ? { audience: input.audience } : {}),
            },
            { actor, orgId },
          );
          return prepareProjectWeeklyStatus(projectWeeklyStatusCoworker, orgId, actor.userId, source, input.language ?? 'vi');
        }),
      ),
      weeklyStatusShareNote: os.projects.weeklyStatusShareNote.handler(projectsCommand('projects.weekly_status.share_note')),
      weeklyStatusSendMail: os.projects.weeklyStatusSendMail.handler(projectsCommand('projects.weekly_status.send_mail')),
      unassignedTasks: os.projects.unassignedTasks.handler(projectsQuery('projects.unassigned_tasks')),
      taskProjects: os.projects.taskProjects.handler(projectsQuery('projects.task_projects')),
      create: os.projects.create.handler(projectsCommand('projects.project.create')),
      update: os.projects.update.handler(projectsCommand('projects.project.update')),
      setStatus: os.projects.setStatus.handler(projectsCommand('projects.project.set_status')),
      archive: os.projects.archive.handler(projectsCommand('projects.project.archive')),
      setOwner: os.projects.setOwner.handler(projectsCommand('projects.project.set_owner')),
      addMember: os.projects.addMember.handler(projectsCommand('projects.member.add')),
      removeMember: os.projects.removeMember.handler(projectsCommand('projects.member.remove')),
      addTask: os.projects.addTask.handler(projectsCommand('projects.task.add')),
      removeTask: os.projects.removeTask.handler(projectsCommand('projects.task.remove')),
      reorderTask: os.projects.reorderTask.handler(projectsCommand('projects.task.reorder')),
      createTask: os.projects.createTask.handler(projectsCommand('projects.task.create')),
      tasksFromNoteStatus: os.projects.tasksFromNoteStatus.handler(({ context }) =>
        inProjects(context, (orgId, actor) => tasksFromNoteStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor)),
      ),
      proposeTasksFromNote: os.projects.proposeTasksFromNote.handler(({ context, input }) =>
        inProjects(context, (orgId, actor) =>
          runProjectsTasksFromNote({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteTaskProposals }, orgId, actor, input),
        ),
      ),
      confirmTasksFromNote: os.projects.confirmTasksFromNote.handler(projectsCommand('projects.tasks_from_note.confirm')),
      tasksFromSourceStatus: os.projects.tasksFromSourceStatus.handler(({ context }) =>
        inProjects(context, (orgId, actor) => tasksFromSourceStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor)),
      ),
      proposeTasksFromSource: os.projects.proposeTasksFromSource.handler(({ context, input }) =>
        inProjects(context, (orgId, actor) =>
          runProjectsTasksFromSource({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteTaskProposals }, orgId, actor, input),
        ),
      ),
      confirmTasksFromSource: os.projects.confirmTasksFromSource.handler(projectsCommand('projects.tasks_from_source.confirm')),
      kickoffFromNoteStatus: os.projects.kickoffFromNoteStatus.handler(({ context }) =>
        inProjects(context, (orgId, actor) => kickoffFromNoteStatusOf({ runtime, model: summaryModel, meter: aiMeter ?? (() => null) }, orgId, actor)),
      ),
      proposeKickoffFromNote: os.projects.proposeKickoffFromNote.handler(({ context, input }) =>
        inProjects(context, (orgId, actor) =>
          runProjectsKickoffFromNote({ runtime, model: summaryModel, meter: aiMeter ?? (() => null), budget: noteTaskProposals }, orgId, actor, input),
        ),
      ),
      confirmKickoffFromNote: os.projects.confirmKickoffFromNote.handler(projectsCommand('projects.kickoff_from_note.confirm')),
      listTemplates: os.projects.listTemplates.handler(projectsQuery('projects.template.list')),
      createTemplate: os.projects.createTemplate.handler(projectsCommand('projects.template.create')),
      archiveTemplate: os.projects.archiveTemplate.handler(projectsCommand('projects.template.archive')),
      createFromTemplate: os.projects.createFromTemplate.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          const created = await runtime.execute<ProjectCreateFromTemplateResult>(
            'projects.project.create_from_template',
            rest,
            { actor, orgId, idempotencyKey },
          );
          const createdSopNotes: Array<{ id: string; title: string }> = [];
          const shouldCreateSops =
            input.builtinKey !== undefined && (input.includeStarterSops ?? true) === true;

          if (shouldCreateSops && notes) {
            const sopBlueprints = starterPlaybookSopNotes(input.builtinKey!, input.language ?? 'vi');
            if (sopBlueprints.length > 0) {
              try {
                const orgApps = await runtime
                  .query<{ apps: Array<{ id: string; effective: boolean }> }>('kernel.org.apps', {}, { actor, orgId })
                  .catch(() => null);
                const notesRow = orgApps?.apps.find((a) => a.id === 'notes');
                const notesEffective = notesRow ? notesRow.effective : true;
                const isPrivateProject = input.visibility === 'private';

                if (notesEffective) {
                  let allowOrgWiki = !isPrivateProject;
                  if (allowOrgWiki) {
                    const orgDetail = await runtime.query<{ wholeOrgScope?: boolean }>('kernel.org.get', {}, { actor, orgId });
                    if (orgDetail.wholeOrgScope !== true) {
                      allowOrgWiki = false;
                    }
                  }

                  if (isPrivateProject || allowOrgWiki) {
                    const noteVisibility = isPrivateProject ? 'private' : 'org';
                    const today = zonedDate(input.timeZone ?? DEFAULT_TIME_ZONE, Date.now());
                    const reviewDueOn = addTodoLocalDays(today, 180);
                    for (const sop of sopBlueprints) {
                      const tags = [...new Set(['sop', input.builtinKey!, ...sop.tags])].slice(0, 20);
                      const note = await runtime.execute<{ noteId: string; revision: number }>(
                        'notes.note.create',
                        {
                          title: sop.title,
                          body: sop.body,
                          visibility: noteVisibility,
                          ...(noteVisibility === 'org' ? { editableByOrg: true } : {}),
                          docKind: 'sop',
                          sopStatus: 'active',
                          reviewDueOn,
                          tags,
                          link: {
                            targetType: 'projects.project',
                            targetId: created.projectId,
                          },
                        },
                        { actor, orgId, idempotencyKey: `playbook-sop-note:${idempotencyKey}:${sop.key}` },
                      );
                      createdSopNotes.push({ id: note.noteId, title: sop.title });
                    }
                  }
                }
              } catch {
                // Degrade gracefully when notes is disabled or caller lacks permission; never fail project creation.
              }
            }
          }

          return {
            ...created,
            createdSopNoteIds: createdSopNotes.map((n) => n.id),
            createdSopNotes,
          };
        }),
      ),
      byCrmSource: os.projects.byCrmSource.handler(projectsQuery('projects.project.by_crm_source')),
      byParty: os.projects.byParty.handler(projectsQuery('projects.project.by_party')),
      clientDeliveryBrief: os.projects.clientDeliveryBrief.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectClientDeliveryBriefSource>(
            'projects.project.client_delivery_brief_source',
            { partyId: input.partyId },
            { actor, orgId },
          );
          return prepareProjectClientDeliveryBrief(
            projectClientDeliveryBriefCoworker,
            orgId,
            actor.userId,
            source,
            { locale: input.locale ?? 'vi' },
          );
        }),
      ),
      createFromCrmQuote: os.projects.createFromCrmQuote.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          if (rest.enableClientPortal === true) {
            // Generate capability token & hash at the RPC edge so plaintext tokens are never stored in idempotency_key.
            // Omit idempotencyKey (mirroring projects.portal.linkCreate) so retries do not hit idempotency payload-hash
            // mismatch while project_crm_quote_uq guarantees single-project uniqueness per quote.
            const token = randomBytes(32).toString('base64url');
            const portalTokenHash = sha256Hex(token);
            const created = await runtime.execute<ProjectCreateFromCrmQuoteResult>(
              'projects.project.create_from_crm_quote',
              { ...rest, portalTokenHash },
              { actor, orgId },
            );
            return {
              ...created,
              portalToken: created.portalLinkId ? token : null,
              portalPath: created.portalLinkId ? `${PROJECT_PORTAL_PAGE_PREFIX}/${token}` : null,
            };
          }
          const created = await runtime.execute<ProjectCreateFromCrmQuoteResult>(
            'projects.project.create_from_crm_quote',
            rest,
            { actor, orgId, idempotencyKey },
          );
          return {
            ...created,
            portalToken: null,
            portalPath: null,
          };
        }),
      ),
      getTaskRecurrence: os.projects.getTaskRecurrence.handler(projectsQuery('projects.task.recurrence.get')),
      setTaskRecurrence: os.projects.setTaskRecurrence.handler(projectsCommand('projects.task.recurrence.set')),
      clearTaskRecurrence: os.projects.clearTaskRecurrence.handler(projectsCommand('projects.task.recurrence.clear')),
      listDependencies: os.projects.listDependencies.handler(projectsQuery('projects.dependency.list')),
      addDependency: os.projects.addDependency.handler(projectsCommand('projects.dependency.add')),
      removeDependency: os.projects.removeDependency.handler(projectsCommand('projects.dependency.remove')),
      initDefaultColumns: os.projects.initDefaultColumns.handler(projectsCommand('projects.column.init_defaults')),
      createColumn: os.projects.createColumn.handler(projectsCommand('projects.column.create')),
      updateColumn: os.projects.updateColumn.handler(projectsCommand('projects.column.update')),
      reorderColumn: os.projects.reorderColumn.handler(projectsCommand('projects.column.reorder')),
      deleteColumn: os.projects.deleteColumn.handler(projectsCommand('projects.column.delete')),
      moveTaskColumn: os.projects.moveTaskColumn.handler(projectsCommand('projects.task.move_column')),
      timeline: os.projects.timeline.handler(projectsQuery('projects.timeline')),
      setTaskDates: os.projects.setTaskDates.handler(projectsCommand('projects.task.set_dates')),
      listCycles: os.projects.listCycles.handler(projectsQuery('projects.cycle.list')),
      cycleMetrics: os.projects.cycleMetrics.handler(projectsQuery('projects.cycle.metrics')),
      cycleSummary: os.projects.cycleSummary.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectCycleSummarySource>(
            'projects.cycle_summary_source',
            { projectId: input.projectId, ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }) },
            { actor, orgId },
          );
          return prepareProjectCycleSummary(projectCycleSummaryCoworker, orgId, actor.userId, source, input.language ?? 'vi');
        }),
      ),
      createCycle: os.projects.createCycle.handler(projectsCommand('projects.cycle.create')),
      updateCycle: os.projects.updateCycle.handler(projectsCommand('projects.cycle.update')),
      deleteCycle: os.projects.deleteCycle.handler(projectsCommand('projects.cycle.delete')),
      startCycle: os.projects.startCycle.handler(projectsCommand('projects.cycle.start')),
      completeCycle: os.projects.completeCycle.handler(projectsCommand('projects.cycle.complete')),
      setTaskCycle: os.projects.setTaskCycle.handler(projectsCommand('projects.task.set_cycle')),
      setTaskPoints: os.projects.setTaskPoints.handler(projectsCommand('projects.task.set_points')),
      setTaskEstimate: os.projects.setTaskEstimate.handler(projectsCommand('projects.task.set_estimate')),
      workloadSummary: os.projects.workloadSummary.handler(projectsQuery('projects.workload.summary')),
      upsertCapacity: os.projects.upsertCapacity.handler(projectsCommand('projects.capacity.upsert')),
      rebalanceTask: os.projects.rebalanceTask.handler(projectsCommand('projects.workload.rebalance')),
      rebalanceBatch: os.projects.rebalanceBatch.handler(projectsCommand('projects.workload.rebalance_batch')),
      workloadRebalanceAssist: os.projects.workloadRebalanceAssist.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectWorkloadRebalanceAssistSource>(
            'projects.workload.rebalance_assist_source',
            {
              horizon: input.horizon,
              ...(input.weekStart === undefined ? {} : { weekStart: input.weekStart }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              ...(input.projectStatus === undefined ? {} : { projectStatus: input.projectStatus }),
              timeZone: input.timeZone,
            },
            { actor, orgId },
          );
          return prepareProjectWorkloadRebalanceAssist(
            projectWorkloadCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
          );
        }),
      ),
      exportWorkloadCsv: os.projects.exportWorkloadCsv.handler(projectsQuery('projects.workload.export_csv')),
      task: {
        setMetadata: os.projects.task.setMetadata.handler(projectsCommand('projects.task.set_metadata')),
        bulkUpdate: os.projects.task.bulkUpdate.handler(projectsCommand('projects.task.bulk_update')),
        vyBulkTriageSuggest: os.projects.task.vyBulkTriageSuggest.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectTaskBulkTriageSource>(
              'projects.task.bulk_triage_source',
              {
                projectId: input.projectId,
                taskIds: input.taskIds,
                locale: input.locale ?? 'vi',
              },
              { actor, orgId },
            );
            return prepareBulkTriageSuggest(
              projectBulkTriageCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
        setCustomField: os.projects.task.setCustomField.handler(projectsCommand('projects.task.set_custom_field')),
        listSubIssues: os.projects.task.listSubIssues.handler(projectsQuery('projects.task.list_sub_issues')),
        createSubIssue: os.projects.task.createSubIssue.handler(projectsCommand('projects.task.create_sub_issue')),
        setParent: os.projects.task.setParent.handler(projectsCommand('projects.task.set_parent')),
        goalAlignment: os.projects.task.goalAlignment.handler(projectsQuery('projects.task.goal_alignment')),
        attachmentsList: os.projects.task.attachmentsList.handler(projectsQuery('projects.task.attachment.list')),
        attachmentsDelete: os.projects.task.attachmentsDelete.handler(projectsCommand('projects.task.attachment.delete')),
        attachmentsSetPortalCurated: os.projects.task.attachmentsSetPortalCurated.handler(
          projectsCommand('projects.attachment.set_portal_curated'),
        ),
      },
      issue: {
        triageSuggest: os.projects.issue.triageSuggest.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectIssueTriageSuggestSource>(
              'projects.issue.triage_suggest_source',
              {
                projectId: input.projectId,
                ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.description === undefined ? {} : { description: input.description }),
              },
              { actor, orgId },
            );
            return prepareProjectIssueTriageSuggest(
              projectIssueTriageCoworker,
              orgId,
              actor.userId,
              source,
              input.language ?? 'vi',
            );
          }),
        ),
      },
      issueTemplates: {
        list: os.projects.issueTemplates.list.handler(projectsQuery('projects.issue_template.list')),
        create: os.projects.issueTemplates.create.handler(projectsCommand('projects.issue_template.create')),
        update: os.projects.issueTemplates.update.handler(projectsCommand('projects.issue_template.update')),
        delete: os.projects.issueTemplates.delete.handler(projectsCommand('projects.issue_template.delete')),
      },
      labels: {
        list: os.projects.labels.list.handler(projectsQuery('projects.label.list')),
        create: os.projects.labels.create.handler(projectsCommand('projects.label.create')),
        update: os.projects.labels.update.handler(projectsCommand('projects.label.update')),
        delete: os.projects.labels.delete.handler(projectsCommand('projects.label.delete')),
      },
      comms: {
        channels: {
          list: os.projects.comms.channels.list.handler(projectsQuery('projects.comms.channel.list')),
          create: os.projects.comms.channels.create.handler(projectsCommand('projects.comms.channel.create')),
          update: os.projects.comms.channels.update.handler(projectsCommand('projects.comms.channel.update')),
        },
        threads: {
          list: os.projects.comms.threads.list.handler(projectsQuery('projects.comms.thread.list')),
          get: os.projects.comms.threads.get.handler(projectsQuery('projects.comms.thread.get')),
          create: os.projects.comms.threads.create.handler(projectsCommand('projects.comms.thread.create')),
          update: os.projects.comms.threads.update.handler(projectsCommand('projects.comms.thread.update')),
          markRead: os.projects.comms.threads.markRead.handler(projectsCommand('projects.comms.thread.mark_read')),
          digest: os.projects.comms.threads.digest.handler(({ context, input }) =>
            inProjects(context, async (orgId, actor) => {
              const source = await runtime.query<ProjectCommsAiDigestSource>(
                'projects.comms.ai_digest_source',
                { projectId: input.projectId, threadId: input.threadId },
                { actor, orgId },
              );
              return prepareProjectCommsThreadDigest(
                projectCommsCoworker,
                orgId,
                actor.userId,
                source,
                input.locale ?? 'vi',
              );
            }),
          ),
          decisionNoteDraft: os.projects.comms.threads.decisionNoteDraft.handler(({ context, input }) =>
            inProjects(context, async (orgId, actor) => {
              const source = await runtime.query<ProjectCommsAiDigestSource>(
                'projects.comms.ai_digest_source',
                { projectId: input.projectId, threadId: input.threadId },
                { actor, orgId },
              );
              return prepareProjectCommsDecisionNoteDraft(
                projectCommsCoworker,
                orgId,
                actor.userId,
                source,
                input.locale ?? 'vi',
              );
            }),
          ),
        },
        messages: {
          create: os.projects.comms.messages.create.handler(projectsCommand('projects.comms.message.create')),
          update: os.projects.comms.messages.update.handler(projectsCommand('projects.comms.message.update')),
          react: os.projects.comms.messages.react.handler(projectsCommand('projects.comms.message.react')),
          convertToTask: os.projects.comms.messages.convertToTask.handler(
            projectsCommand('projects.comms.message.convert_to_task'),
          ),
          originForTask: os.projects.comms.messages.originForTask.handler(
            projectsQuery('projects.comms.message.origin_for_task'),
          ),
        },
        inbox: {
          list: os.projects.comms.inbox.list.handler(projectsQuery('projects.comms.inbox.list')),
        },
        search: os.projects.comms.search.handler(projectsQuery('projects.comms.search')),
        scheduled: {
          list: os.projects.comms.scheduled.list.handler(projectsQuery('projects.comms.scheduled.list')),
          update: os.projects.comms.scheduled.update.handler(projectsCommand('projects.comms.scheduled.update')),
          cancel: os.projects.comms.scheduled.cancel.handler(projectsCommand('projects.comms.scheduled.cancel')),
        },
        bookmarks: {
          list: os.projects.comms.bookmarks.list.handler(projectsQuery('projects.comms.bookmarks_list')),
          add: os.projects.comms.bookmarks.add.handler(projectsCommand('projects.comms.bookmark_add')),
          remove: os.projects.comms.bookmarks.remove.handler(projectsCommand('projects.comms.bookmark_remove')),
        },
        attachments: {
          list: os.projects.comms.attachments.list.handler(projectsQuery('projects.comms.attachment.list')),
          delete: os.projects.comms.attachments.delete.handler(projectsCommand('projects.comms.attachment.delete')),
        },
        polls: {
          create: os.projects.comms.polls.create.handler(projectsCommand('projects.comms.poll.create')),
          vote: os.projects.comms.polls.vote.handler(projectsCommand('projects.comms.poll.vote')),
          close: os.projects.comms.polls.close.handler(projectsCommand('projects.comms.poll.close')),
        },
        checkins: {
          create: os.projects.comms.checkins.create.handler(projectsCommand('projects.comms.checkin.create')),
          list: os.projects.comms.checkins.list.handler(projectsQuery('projects.comms.checkin.list')),
          blockerSummary: os.projects.comms.checkins.blockerSummary.handler(({ context, input }) =>
            inProjects(context, async (orgId, actor) => {
              const source = await runtime.query<ProjectCommsCheckinBlockerSummarySource>(
                'projects.comms.checkin.blocker_summary_source',
                {
                  projectId: input.projectId,
                  ...(input.channelId ? { channelId: input.channelId } : {}),
                  ...(input.sinceDays !== undefined ? { sinceDays: input.sinceDays } : {}),
                },
                { actor, orgId },
              );
              return prepareProjectCommsBlockerSummary(
                projectCommsCoworker,
                orgId,
                actor.userId,
                source,
                input.locale ?? 'vi',
              );
            }),
          ),
        },
      },
      savedView: {
        list: os.projects.savedView.list.handler(projectsQuery('projects.saved_view.list')),
        save: os.projects.savedView.save.handler(projectsCommand('projects.saved_view.save')),
        rename: os.projects.savedView.rename.handler(projectsCommand('projects.saved_view.rename')),
        setShared: os.projects.savedView.setShared.handler(projectsCommand('projects.saved_view.set_shared')),
        delete: os.projects.savedView.delete.handler(projectsCommand('projects.saved_view.delete')),
      },
      customFields: {
        list: os.projects.customFields.list.handler(projectsQuery('projects.custom_field.list')),
        create: os.projects.customFields.create.handler(projectsCommand('projects.custom_field.create')),
        update: os.projects.customFields.update.handler(projectsCommand('projects.custom_field.update')),
        archive: os.projects.customFields.archive.handler(projectsCommand('projects.custom_field.archive')),
        reorder: os.projects.customFields.reorder.handler(projectsCommand('projects.custom_field.reorder')),
        suggestSchema: os.projects.customFields.suggestSchema.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectCustomFieldAiSchemaSource>(
              'projects.custom_field.ai_schema_source',
              { projectId: input.projectId },
              { actor, orgId },
            );
            return prepareProjectCustomFieldSchemaSuggestions(
              projectCustomFieldsCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
        suggestFill: os.projects.customFields.suggestFill.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectCustomFieldAiFillSource>(
              'projects.custom_field.ai_fill_source',
              { projectId: input.projectId, taskId: input.taskId },
              { actor, orgId },
            );
            return prepareProjectCustomFieldFillSuggestions(
              projectCustomFieldsCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
      },
      metaFields: {
        list: os.projects.metaFields.list.handler(projectsQuery('projects.meta_field.list')),
        create: os.projects.metaFields.create.handler(projectsCommand('projects.meta_field.create')),
        update: os.projects.metaFields.update.handler(projectsCommand('projects.meta_field.update')),
        archive: os.projects.metaFields.archive.handler(projectsCommand('projects.meta_field.archive')),
        reorder: os.projects.metaFields.reorder.handler(projectsCommand('projects.meta_field.reorder')),
        setValue: os.projects.metaFields.setValue.handler(projectsCommand('projects.meta_field.set_value')),
        suggestSchema: os.projects.metaFields.suggestSchema.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectMetaFieldsAiSchemaSource>(
              'projects.meta_field.ai_schema_source',
              {},
              { actor, orgId },
            );
            return prepareProjectMetaFieldSchemaSuggestions(
              projectMetaFieldsCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
      },
      settings: {
        get: os.projects.settings.get.handler(projectsQuery('projects.settings.get')),
        goalsToggle: os.projects.settings.goalsToggle.handler(projectsCommand('projects.settings.goals_toggle')),
      },
      okr: {
        linkedProjects: os.projects.okr.linkedProjects.handler(projectsQuery('projects.okr.linked_projects')),
      },
      goal: {
        list: os.projects.goal.list.handler(projectsQuery('projects.goal.list')),
        create: os.projects.goal.create.handler(projectsCommand('projects.goal.create')),
        update: os.projects.goal.update.handler(projectsCommand('projects.goal.update')),
        delete: os.projects.goal.delete.handler(projectsCommand('projects.goal.delete')),
        link: os.projects.goal.link.handler(projectsCommand('projects.goal.link')),
        unlink: os.projects.goal.unlink.handler(projectsCommand('projects.goal.unlink')),
        checkin: os.projects.goal.checkin.handler(projectsCommand('projects.goal.checkin')),
        checkins: os.projects.goal.checkins.handler(projectsQuery('projects.goal.checkins')),
        draftCheckin: os.projects.goal.draftCheckin.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectGoalAiCheckinSource>(
              'projects.goal.ai_checkin_source',
              { goalId: input.goalId },
              { actor, orgId },
            );
            return prepareProjectGoalCheckinDraft(
              projectGoalCheckinCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
      },
      milestones: {
        list: os.projects.milestones.list.handler(projectsQuery('projects.milestone.list')),
        create: os.projects.milestones.create.handler(projectsCommand('projects.milestone.create')),
        update: os.projects.milestones.update.handler(projectsCommand('projects.milestone.update')),
        updateBilling: os.projects.milestones.updateBilling.handler(projectsCommand('projects.milestone.update_billing')),
        linkAcceptanceEnvelope: os.projects.milestones.linkAcceptanceEnvelope.handler(
          projectsCommand('projects.milestone.link_acceptance_envelope'),
        ),
        requestBillingProposal: os.projects.milestones.requestBillingProposal.handler(
          projectsCommand('projects.milestone.request_billing_proposal'),
        ),
        liveBillingStatus: os.projects.milestones.liveBillingStatus.handler(
          projectsQuery('projects.milestone.live_billing_status'),
        ),
        delete: os.projects.milestones.delete.handler(projectsCommand('projects.milestone.delete')),
      },
      roadmap: {
        boards: os.projects.roadmap.boards.handler(projectsQuery('projects.roadmap.boards')),
        boardDetail: os.projects.roadmap.boardDetail.handler(projectsQuery('projects.roadmap.board.get')),
        boardCreate: os.projects.roadmap.boardCreate.handler(projectsCommand('projects.roadmap.board.create')),
        boardUpdate: os.projects.roadmap.boardUpdate.handler(projectsCommand('projects.roadmap.board.update')),
        itemCreate: os.projects.roadmap.itemCreate.handler(projectsCommand('projects.roadmap.item.create')),
        itemModerate: os.projects.roadmap.itemModerate.handler(projectsCommand('projects.roadmap.item.moderate')),
        itemMerge: os.projects.roadmap.itemMerge.handler(projectsCommand('projects.roadmap.item.merge')),
        itemConvertToTask: os.projects.roadmap.itemConvertToTask.handler(projectsCommand('projects.roadmap.item.convert_to_task')),
        itemSyncStage: os.projects.roadmap.itemSyncStage.handler(projectsCommand('projects.roadmap.item.sync_stage')),
        announcementCreate: os.projects.roadmap.announcementCreate.handler(projectsCommand('projects.roadmap.announcement.create')),
        announcementUpdate: os.projects.roadmap.announcementUpdate.handler(projectsCommand('projects.roadmap.announcement.update')),
        announcementPublish: os.projects.roadmap.announcementPublish.handler(projectsCommand('projects.roadmap.announcement.publish')),
        announcementDelete: os.projects.roadmap.announcementDelete.handler(projectsCommand('projects.roadmap.announcement.delete')),
        announcementSendNotifications: os.projects.roadmap.announcementSendNotifications.handler(projectsCommand('projects.roadmap.announcement.send_notifications')),
        dedupeSuggest: os.projects.roadmap.dedupeSuggest.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<RoadmapAiDedupeSource>(
              'projects.roadmap.ai_dedupe_source',
              { boardId: input.boardId },
              { actor, orgId },
            );
            return prepareRoadmapDedupe(projectRoadmapCoworker, orgId, actor.userId, source, input.language ?? 'vi');
          }),
        ),
        changelogDraft: os.projects.roadmap.changelogDraft.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<RoadmapAiChangelogSource>(
              'projects.roadmap.ai_changelog_source',
              { boardId: input.boardId, itemIds: input.itemIds },
              { actor, orgId },
            );
            return prepareRoadmapChangelogDraft(projectRoadmapCoworker, orgId, actor.userId, source, input.language ?? 'vi');
          }),
        ),
        signalList: os.projects.roadmap.signalList.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) =>
            runtime.query('projects.roadmap.signal.list', input, { actor, orgId }),
          ),
        ),
        signalRollup: os.projects.roadmap.signalRollup.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) =>
            runtime.query('projects.roadmap.signal.rollup', input, { actor, orgId }),
          ),
        ),
        signalCreate: os.projects.roadmap.signalCreate.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('projects.roadmap.signal.create', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        signalDelete: os.projects.roadmap.signalDelete.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('projects.roadmap.signal.delete', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        signalMatchSuggest: os.projects.roadmap.signalMatchSuggest.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const aiReaderEnabled = Boolean(projectRoadmapCoworker.reader?.roadmapSignalMatch);
            let source = await runtime.query<RoadmapAiSignalMatchSource>(
              'projects.roadmap.ai_signal_match_source',
              { ...input, aiReaderEnabled },
              { actor, orgId },
            );
            if (!aiReaderEnabled || source.conversationAutoDraftOff) {
              return { ai: 'off' as const, suggestions: [], newIdeaDraft: null, inspectedCount: 0, truncated: false };
            }
            if (
              source.sourceType === 'meetings.meeting' &&
              Boolean(projectRoadmapCoworker.reader?.roadmapSignalMatch) &&
              !source.aiStopped &&
              !source.aiBudgetSpent
            ) {
              const optionalQuery = async <T>(fn: () => Promise<T>): Promise<T | null> => {
                try {
                  return await fn();
                } catch (err) {
                  if (err instanceof DomainError && (err.status === 403 || err.status === 404)) {
                    return null;
                  }
                  throw err;
                }
              };
              const [resultsSettled, notesSettled] = await Promise.allSettled([
                optionalQuery(() =>
                  runtime.query<MeetingResults>('meetings.result.get', { meetingId: input.sourceId }, { actor, orgId }),
                ),
                source.sourceIsRecorder
                  ? optionalQuery(() =>
                      runtime.query<Notes>('meetings.notes.get', { meetingId: input.sourceId }, { actor, orgId }),
                    )
                  : Promise.resolve(null),
              ]);
              if (resultsSettled.status === 'rejected') {
                throw resultsSettled.reason;
              }
              const results = resultsSettled.value;
              const notes = notesSettled.status === 'fulfilled' ? notesSettled.value : null;
              const primaryResult =
                results?.draft !== null &&
                results?.draft !== undefined &&
                (results.draft.summary.trim().length > 0 || results.draft.decisions.some((d) => d.trim().length > 0))
                  ? results.draft
                  : results?.published;
              const hasUsableResult =
                Boolean(
                  primaryResult &&
                    (primaryResult.summary.trim().length > 0 ||
                      primaryResult.decisions.some((d) => d.trim().length > 0)),
                ) || Boolean(results?.items.some((i) => i.title.trim().length > 0));
              if (notesSettled.status === 'rejected') {
                const notesErr = notesSettled.reason;
                const isAuthError =
                  notesErr instanceof DomainError &&
                  (notesErr.status === 401 || notesErr.code === 'AUTH_UNAVAILABLE');
                if (isAuthError || !hasUsableResult) {
                  throw notesErr;
                }
                console.error(
                  '[project-roadmap-ai] optional notes.get failed, falling back to result',
                  notesErr instanceof Error ? notesErr.name : typeof notesErr,
                );
              }
              const hasUsableContent = hasUsableResult || Boolean(notes?.body.trim());
              const transcript = hasUsableContent
                ? null
                : await optionalQuery(() =>
                    runtime.query<Transcript>('meetings.transcript.get', { meetingId: input.sourceId }, { actor, orgId }),
                  );
              source = enrichMeetingSignalMatchSource(source, { results, transcript, notes });
            }
            return prepareRoadmapSignalMatch(projectRoadmapCoworker, orgId, actor.userId, source, input.language ?? 'vi');
          }),
        ),
      },
      startTime: os.projects.startTime.handler(projectsCommand('projects.time.start')),
      stopTime: os.projects.stopTime.handler(projectsCommand('projects.time.stop')),
      logTime: os.projects.logTime.handler(projectsCommand('projects.time.log')),
      updateTimeEntry: os.projects.updateTimeEntry.handler(projectsCommand('projects.time.update')),
      deleteTimeEntry: os.projects.deleteTimeEntry.handler(projectsCommand('projects.time.delete')),
      timeSummary: os.projects.timeSummary.handler(projectsQuery('projects.time.summary')),
      exportTimeCsv: os.projects.exportTimeCsv.handler(projectsQuery('projects.time.export_csv')),
      timeInvoiceHandoff: os.projects.timeInvoiceHandoff.handler(projectsQuery('projects.time.invoice_handoff')),
      markTimeBilled: os.projects.markTimeBilled.handler(projectsCommand('projects.time.mark_billed')),
      unmarkTimeBilled: os.projects.unmarkTimeBilled.handler(projectsCommand('projects.time.unmark_billed')),
      retainerRollover: os.projects.retainerRollover.handler(projectsQuery('projects.budget.retainer_rollover')),
      retainer: {
        getStatus: os.projects.retainer.getStatus.handler(projectsQuery('projects.retainer.status')),
        updateConfig: os.projects.retainer.updateConfig.handler(projectsCommand('projects.retainer.update_config')),
        rolloverCycle: os.projects.retainer.rolloverCycle.handler(projectsCommand('projects.retainer.rollover_cycle')),
        advisor: os.projects.retainer.advisor.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectRetainerAdvisorInputs>(
              'projects.retainer.advisor_inputs',
              input.projectId ? { projectId: input.projectId } : {},
              { actor, orgId },
            );
            return prepareProjectRetainerAdvisor(
              projectRetainerAdvisorCoworker,
              orgId,
              actor.userId,
              source,
              input.language ?? 'vi',
            );
          }),
        ),
        // Wave 35D S1: Org-wide retainer month-end ops console & batch actions
        monthEndConsole: os.projects.retainer.monthEndConsole.handler(
          projectsQuery('projects.retainer.month_end_console'),
        ),
        batchMonthEndRollover: os.projects.retainer.batchMonthEndRollover.handler(
          projectsCommand('projects.retainer.batch_month_end_rollover'),
        ),
        batchSpawnNextMonthTasks: os.projects.retainer.batchSpawnNextMonthTasks.handler(
          projectsCommand('projects.retainer.batch_spawn_next_month_tasks'),
        ),
        batchRequestBillingProposals: os.projects.retainer.batchRequestBillingProposals.handler(
          projectsCommand('projects.retainer.batch_request_billing_proposals'),
        ),
      },
      // Wave 35D S2: Read-only Milestone & Retainer Cash Inflow Bridge
      cashForecast: {
        upcomingInflows: os.projects.cashForecast.upcomingInflows.handler(
          projectsQuery('projects.cash_forecast.upcoming_inflows'),
        ),
      },
      sopPlaybooks: {
        previewFromNote: os.projects.sopPlaybooks.previewFromNote.handler(
          projectsQuery('projects.sop_playbook.preview_from_note'),
        ),
        list: os.projects.sopPlaybooks.list.handler(projectsQuery('projects.sop_playbook.list')),
        runs: os.projects.sopPlaybooks.runs.handler(projectsQuery('projects.sop_playbook.runs')),
        create: os.projects.sopPlaybooks.create.handler(projectsCommand('projects.sop_playbook.create')),
        update: os.projects.sopPlaybooks.update.handler(projectsCommand('projects.sop_playbook.update')),
        archive: os.projects.sopPlaybooks.archive.handler(projectsCommand('projects.sop_playbook.archive')),
        runNow: os.projects.sopPlaybooks.runNow.handler(projectsCommand('projects.sop_playbook.run_now')),
        bottlenecks: os.projects.sopPlaybooks.bottlenecks.handler(
          projectsQuery('projects.sop_playbook.bottlenecks'),
        ),
        vyAdviseImprovements: os.projects.sopPlaybooks.vyAdviseImprovements.handler(
          ({ context, input }) =>
            inProjects(context, async (orgId, actor) => {
              const source = await runtime.query<SopPlaybookAdvisorInputs>(
                'projects.sop_playbook.advisor_inputs',
                input.maxRuns !== undefined
                  ? { playbookId: input.playbookId, maxRuns: input.maxRuns }
                  : { playbookId: input.playbookId },
                { actor, orgId },
              );
              return prepareProjectSopAdvisor(
                projectSopAdvisorCoworker,
                orgId,
                actor.userId,
                source,
                input.language ?? 'vi',
              );
            }),
        ),
      },
      mobile: {
        daily_brief: os.projects.mobile.daily_brief.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
            const language = input.language ?? 'vi';
            const asOfDate = zonedDate(timeZone, Date.now());
            const [status, todayItems] = await Promise.all([
              runtime.query<ProjectsMobileDailyBriefStatus>(
                'projects.mobile.daily_brief_status',
                {},
                { actor, orgId },
              ),
              runtime.query<TodayItem[]>('projects.today', {}, { actor, orgId }),
            ]);
            let myWork: MyWork | null = null;
            let notesAvailable = false;
            if (status.aiAllowed) {
              try {
                myWork = await runtime.query<MyWork>(
                  'notes.my_work',
                  { timeZone, sort: 'manual' },
                  { actor, orgId },
                );
                notesAvailable = true;
              } catch (err) {
                if (!(err instanceof DomainError && (err.status === 403 || err.status === 404))) {
                  throw err;
                }
              }
            }
            const source = buildTeamworkMobileDailyBriefSource({
              asOfDate,
              timeZone,
              role: status.role,
              aiAllowed: status.aiAllowed,
              aiStopped: status.aiStopped,
              aiBudgetSpent: status.aiBudgetSpent,
              myWork,
              todayItems,
              notesAvailable,
            });
            return prepareTeamworkMobileDailyBrief(
              teamworkMobileDailyBriefCoworker,
              orgId,
              actor.userId,
              source,
              language,
            );
          }),
        ),
      },
      expenses: {
        list: os.projects.expenses.list.handler(projectsQuery('projects.expense.list')),
        create: os.projects.expenses.create.handler(projectsCommand('projects.expense.create')),
        update: os.projects.expenses.update.handler(projectsCommand('projects.expense.update')),
        delete: os.projects.expenses.delete.handler(projectsCommand('projects.expense.delete')),
        proposeFinanceVoucher: os.projects.expenses.proposeFinanceVoucher.handler(
          projectsCommand('projects.expense.propose_finance_voucher'),
        ),
        resetRejectedProposal: os.projects.expenses.resetRejectedProposal.handler(
          projectsCommand('projects.expense.reset_rejected_proposal'),
        ),
        passthroughHandoff: os.projects.expenses.passthroughHandoff.handler(
          projectsQuery('projects.expense.passthrough_handoff'),
        ),
        createPassthroughInvoiceDraft: os.projects.expenses.createPassthroughInvoiceDraft.handler(
          projectsCommand('projects.expense.create_passthrough_invoice_draft'),
        ),
        unmarkBilled: os.projects.expenses.unmarkBilled.handler(
          projectsCommand('projects.expense.unmark_billed'),
        ),
        liveFinanceStatus: os.projects.expenses.liveFinanceStatus.handler(
          projectsQuery('projects.expense.live_finance_status'),
        ),
        vyCostAudit: os.projects.expenses.vyCostAudit.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectExpenseCostAuditSource>(
              'projects.expense.cost_audit_source',
              { projectId: input.projectId, ...(input.locale ? { locale: input.locale } : {}) },
              { actor, orgId },
            );
            return prepareProjectExpenseCostAudit(
              projectExpenseCostAuditCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
      },
      timesheet: {
        weeklyGrid: os.projects.timesheet.weeklyGrid.handler(
          projectsQuery('projects.time.weekly_grid'),
        ),
        batchSubmit: os.projects.timesheet.batchSubmit.handler(
          projectsCommand('projects.time.batch_submit'),
        ),
        batchApprove: os.projects.timesheet.batchApprove.handler(
          projectsCommand('projects.time.batch_approve'),
        ),
        createFinanceInvoiceDraft: os.projects.timesheet.createFinanceInvoiceDraft.handler(
          projectsCommand('projects.time.create_finance_invoice_draft'),
        ),
        unmarkFinanceDraft: os.projects.timesheet.unmarkFinanceDraft.handler(
          projectsCommand('projects.time.unmark_finance_draft'),
        ),
        handoffHrContractorPayout: os.projects.timesheet.handoffHrContractorPayout.handler(
          projectsCommand('projects.time.handoff_hr_contractor_payout'),
        ),
        unmarkHrPayout: os.projects.timesheet.unmarkHrPayout.handler(
          projectsCommand('projects.time.unmark_hr_payout'),
        ),
        vyBillingAudit: os.projects.timesheet.vyBillingAudit.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectTimeBillingAuditSource>(
              'projects.time.billing_audit_source',
              { projectId: input.projectId, ...(input.locale ? { locale: input.locale } : {}) },
              { actor, orgId },
            );
            return prepareProjectTimeBillingAudit(
              projectTimeBillingAuditCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
      },
      handoverPack: {
        generateDraft: os.projects.handoverPack.generateDraft.handler(
          projectsCommand('projects.handover_pack.generate_draft'),
        ),
        list: os.projects.handoverPack.list.handler(projectsQuery('projects.handover_pack.list')),
        get: os.projects.handoverPack.get.handler(projectsQuery('projects.handover_pack.get')),
        update: os.projects.handoverPack.update.handler(projectsCommand('projects.handover_pack.update')),
        approve: os.projects.handoverPack.approve.handler(projectsCommand('projects.handover_pack.approve')),
        publishToPortal: os.projects.handoverPack.publishToPortal.handler(
          projectsCommand('projects.handover_pack.publish_to_portal'),
        ),
        saveRetroToWiki: os.projects.handoverPack.saveRetroToWiki.handler(
          projectsCommand('projects.handover_pack.save_retro_to_wiki'),
        ),
        vyDraftClientSummary: os.projects.handoverPack.vyDraftClientSummary.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectHandoverVyClientSummarySource>(
              'projects.handover_pack.vy_client_summary_source',
              { projectId: input.projectId, packId: input.packId, locale: input.locale },
              { actor, orgId },
            );
            return prepareHandoverClientSummaryDraft(
              projectHandoverCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
        vyDraftRetrospective: os.projects.handoverPack.vyDraftRetrospective.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectHandoverVyRetrospectiveSource>(
              'projects.handover_pack.vy_retrospective_source',
              { projectId: input.projectId, packId: input.packId, locale: input.locale },
              { actor, orgId },
            );
            return prepareHandoverRetrospectiveDraft(
              projectHandoverCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
        emailEnrollOptions: os.projects.handoverPack.emailEnrollOptions.handler(
          projectsQuery('projects.handover.email_enroll_options'),
        ),
        linkEsign: os.projects.handoverPack.linkEsign.handler(
          projectsCommand('projects.handover_pack.link_esign'),
        ),
        syncEsign: os.projects.handoverPack.syncEsign.handler(
          projectsCommand('projects.handover_pack.sync_esign'),
        ),
        esignStatus: os.projects.handoverPack.esignStatus.handler(
          projectsQuery('projects.handover_pack.esign_status'),
        ),
      },
      budgetHealthBrief: os.projects.budgetHealthBrief.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectBudgetHealthInputsSource>(
            'projects.budget.health_inputs',
            { projectId: input.projectId, months: input.months, timeZone: input.timeZone },
            { actor, orgId },
          );
          return prepareProjectBudgetHealthBrief(
            projectBudgetHealthCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
          );
        }),
      ),
      crmKickoffPlan: os.projects.crmKickoffPlan.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectCrmKickoffPlanSource>(
            'projects.project.crm_kickoff_plan_source',
            {
              projectId: input.projectId,
              quoteId: input.quoteId,
              selectedLineNos: input.selectedLineNos,
            },
            { actor, orgId },
          );
          return prepareProjectCrmKickoffPlan(
            projectCrmKickoffCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
          );
        }),
      ),
      triageAssist: os.projects.triageAssist.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectTriageVyInputsSource>(
            'projects.triage.vy_inputs',
            { itemId: input.itemId },
            { actor, orgId },
          );
          let conversationAutoDraft = true;
          if (source.item.sourceType === 'kernel.conversation') {
            const { autoDraft } = await runtime.query<ConversationAutoDraft>(
              'kernel.conversation.auto_draft',
              {},
              { actor, orgId },
            );
            conversationAutoDraft = autoDraft;
          }
          return prepareProjectTriageIntakeAssist(
            projectTriageIntakeCoworker,
            orgId,
            actor.userId,
            source,
            input.language ?? 'vi',
            { conversationAutoDraft },
          );
        }),
      ),
      intakeReplyDraft: os.projects.intakeReplyDraft.handler(({ context, input }) =>
        inProjects(context, async (orgId, actor) => {
          const source = await runtime.query<ProjectTriageVyInputsSource>(
            'projects.triage.vy_inputs',
            { itemId: input.itemId },
            { actor, orgId },
          );
          let conversationAutoDraft = true;
          if (source.item.sourceType === 'kernel.conversation') {
            const { autoDraft } = await runtime.query<ConversationAutoDraft>(
              'kernel.conversation.auto_draft',
              {},
              { actor, orgId },
            );
            conversationAutoDraft = autoDraft;
          }
          return prepareProjectIntakeReplyDraft(
            projectTriageIntakeCoworker,
            orgId,
            actor.userId,
            source,
            {
              language: input.language ?? 'vi',
              suggestedCategory: input.suggestedCategory ?? null,
              tone: input.tone ?? 'polite',
              conversationAutoDraft,
            },
          );
        }),
      ),
      triage: {
        create: os.projects.triage.create.handler(projectsCommand('projects.triage.create')),
        list: os.projects.triage.list.handler(projectsQuery('projects.triage.list')),
        byConversation: os.projects.triage.byConversation.handler(projectsQuery('projects.triage.by_conversation')),
        markClientNotified: os.projects.triage.markClientNotified.handler(
          projectsCommand('projects.triage.mark_client_notified'),
        ),
        accept: os.projects.triage.accept.handler(projectsCommand('projects.triage.accept')),
        merge: os.projects.triage.merge.handler(projectsCommand('projects.triage.merge')),
        snooze: os.projects.triage.snooze.handler(projectsCommand('projects.triage.snooze')),
        decline: os.projects.triage.decline.handler(projectsCommand('projects.triage.decline')),
        reopen: os.projects.triage.reopen.handler(projectsCommand('projects.triage.reopen')),
        assist: os.projects.triage.assist.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectTriageAssistSource>(
              'projects.triage_assist_source',
              { itemId: input.itemId },
              { actor, orgId },
            );
            let conversationAutoDraft = true;
            if (source.item.sourceType === 'kernel.conversation') {
              const { autoDraft } = await runtime.query<ConversationAutoDraft>(
                'kernel.conversation.auto_draft',
                {},
                { actor, orgId },
              );
              if (!autoDraft) return { ai: 'off' as const, proposal: null };
              conversationAutoDraft = autoDraft;
            }
            return prepareProjectTriageAssist(
              projectTriageCoworker,
              orgId,
              actor.userId,
              source,
              input.language ?? 'vi',
              { conversationAutoDraft },
            );
          }),
        ),
      },
      github: {
        bindingGet: os.projects.github.bindingGet.handler(projectsQuery('projects.github.binding.get')),
        bindingSave: os.projects.github.bindingSave.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('projects.github.binding.save', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        connectPat: os.projects.github.connectPat.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được GitHub cho dự án');
            if (!channels || channels.broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối trên máy chủ');
            }
            if (!channels.github) {
              throw new DomainError('GITHUB_UNAVAILABLE', 503, 'Kết nối GitHub chưa sẵn sàng trên máy chủ');
            }
            const previous = await runtime.query<GithubBindingGetResult>(
              'projects.github.binding.get',
              { projectId: input.projectId },
              { actor, orgId },
            );
            const summary = await channels.github.inspectPatAndListRepos(input.accessToken).catch((error: unknown) => {
              throw githubFailure(error);
            });
            const externalAccountId = `${summary.accountId}:${input.projectId}`;
            const sealed = channels.broker.seal(
              JSON.stringify({ accessToken: input.accessToken, webhookSecret: input.webhookSecret }),
              { orgId, provider: 'github_pat', externalAccountId },
            );
            const conn = await runtime.execute<{ connectionId: string; reconnected: boolean }>(
              'kernel.channel.connect',
              {
                provider: 'github_pat',
                externalAccountId,
                displayName: input.displayName ?? `@${summary.accountLogin}`,
                scopes: [],
                expiresAt: null,
                credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
              } satisfies ChannelConnectInput,
              { actor, orgId, idempotencyKey: `github-connect:${input.idempotencyKey}` },
            );
            let saved: GithubBindingSaveResult;
            try {
              saved = await runtime.execute<GithubBindingSaveResult>(
                'projects.github.binding.save',
                {
                  projectId: input.projectId,
                  channelConnectionId: conn.connectionId,
                  githubEnabled: true,
                  ...(input.taskKeyPrefix !== undefined ? { taskKeyPrefix: input.taskKeyPrefix } : {}),
                  ...(input.backfillTaskNumbers !== undefined ? { backfillTaskNumbers: input.backfillTaskNumbers } : {}),
                },
                { actor, orgId, idempotencyKey: input.idempotencyKey },
              );
            } catch (error) {
              if (!conn.reconnected) {
                await runtime.execute('kernel.channel.disconnect', { connectionId: conn.connectionId }, { actor, orgId }).catch(() => {});
              }
              throw error;
            }
            const targetConnectionId = saved.binding.channelConnectionId;
            if (
              previous.binding &&
              (previous.binding.provider === 'github_pat' ||
                previous.binding.provider === 'gitlab_pat' ||
                previous.binding.provider === 'bitbucket_token') &&
              previous.binding.channelConnectionId !== targetConnectionId
            ) {
              await runtime
                .execute('kernel.channel.disconnect', { connectionId: previous.binding.channelConnectionId }, { actor, orgId })
                .catch(() => {});
            }
            const hookKey = randomBytes(24).toString('base64url');
            await runtime.execute<GithubHookSetResult>(
              'projects.github.hook_set',
              { connectionId: targetConnectionId, hookKeySha256: githubHookKeyHash(hookKey) },
              { actor, orgId },
            );
            const base = (channels.apiUrl ?? channels.publicUrl ?? '').replace(/\/+$/, '');
            const webhookUrl = `${base}/api/projects/github/webhook/${hookKey}`;
            const refreshed = await runtime.query<GithubBindingGetResult>('projects.github.binding.get', { projectId: input.projectId }, { actor, orgId });
            return {
              connectionId: targetConnectionId,
              binding: refreshed.binding ?? saved.binding,
              webhookUrl,
              availableRepos: summary.repos.map((r) => ({
                provider: 'github' as const,
                githubRepoId: r.githubRepoId,
                externalRepoId: r.githubRepoId,
                repoFullName: r.repoFullName,
                defaultBranch: r.defaultBranch,
                privateRepo: r.privateRepo,
              })),
              backfilledCount: saved.backfilledCount,
            };
          }),
        ),
        connectGitlab: os.projects.github.connectGitlab.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được GitLab cho dự án');
            if (!channels || channels.broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối trên máy chủ');
            }
            if (!channels.gitlab) {
              throw new DomainError('GITLAB_UNAVAILABLE', 503, 'Kết nối GitLab chưa sẵn sàng trên máy chủ');
            }
            const previous = await runtime.query<GithubBindingGetResult>(
              'projects.github.binding.get',
              { projectId: input.projectId },
              { actor, orgId },
            );
            const summary = await channels.gitlab.inspectPatAndListProjects(input.accessToken).catch((error: unknown) => {
              throw githubFailure(error);
            });
            const externalAccountId = `${summary.accountId}:${input.projectId}`;
            const sealed = channels.broker.seal(
              JSON.stringify({ accessToken: input.accessToken, webhookSecret: input.webhookSecret }),
              { orgId, provider: 'gitlab_pat', externalAccountId },
            );
            const conn = await runtime.execute<{ connectionId: string; reconnected: boolean }>(
              'kernel.channel.connect',
              {
                provider: 'gitlab_pat',
                externalAccountId,
                displayName: input.displayName ?? `@${summary.accountLogin}`,
                scopes: [],
                expiresAt: null,
                credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
              } satisfies ChannelConnectInput,
              { actor, orgId, idempotencyKey: `gitlab-connect:${input.idempotencyKey}` },
            );
            let saved: GithubBindingSaveResult;
            try {
              saved = await runtime.execute<GithubBindingSaveResult>(
                'projects.github.binding.save',
                {
                  projectId: input.projectId,
                  channelConnectionId: conn.connectionId,
                  githubEnabled: true,
                  ...(input.taskKeyPrefix !== undefined ? { taskKeyPrefix: input.taskKeyPrefix } : {}),
                  ...(input.backfillTaskNumbers !== undefined ? { backfillTaskNumbers: input.backfillTaskNumbers } : {}),
                },
                { actor, orgId, idempotencyKey: input.idempotencyKey },
              );
            } catch (error) {
              if (!conn.reconnected) {
                await runtime.execute('kernel.channel.disconnect', { connectionId: conn.connectionId }, { actor, orgId }).catch(() => {});
              }
              throw error;
            }
            const targetConnectionId = saved.binding.channelConnectionId;
            if (
              previous.binding &&
              (previous.binding.provider === 'github_pat' ||
                previous.binding.provider === 'gitlab_pat' ||
                previous.binding.provider === 'bitbucket_token') &&
              previous.binding.channelConnectionId !== targetConnectionId
            ) {
              await runtime
                .execute('kernel.channel.disconnect', { connectionId: previous.binding.channelConnectionId }, { actor, orgId })
                .catch(() => {});
            }
            const hookKey = randomBytes(24).toString('base64url');
            await runtime.execute<GithubHookSetResult>(
              'projects.github.hook_set',
              { connectionId: targetConnectionId, hookKeySha256: githubHookKeyHash(hookKey) },
              { actor, orgId },
            );
            const base = (channels.apiUrl ?? channels.publicUrl ?? '').replace(/\/+$/, '');
            const webhookUrl = `${base}/api/projects/gitlab/webhook/${hookKey}`;
            const refreshed = await runtime.query<GithubBindingGetResult>('projects.github.binding.get', { projectId: input.projectId }, { actor, orgId });
            return {
              connectionId: targetConnectionId,
              binding: refreshed.binding ?? saved.binding,
              webhookUrl,
              availableRepos: summary.repos.map((r) => ({
                provider: 'gitlab' as const,
                githubRepoId: r.externalRepoId,
                externalRepoId: r.externalRepoId,
                repoFullName: r.repoFullName,
                defaultBranch: r.defaultBranch,
                privateRepo: r.privateRepo,
              })),
              backfilledCount: saved.backfilledCount,
            };
          }),
        ),
        connectBitbucket: os.projects.github.connectBitbucket.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được Bitbucket cho dự án');
            if (!channels || channels.broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối trên máy chủ');
            }
            if (!channels.bitbucket) {
              throw new DomainError('BITBUCKET_UNAVAILABLE', 503, 'Kết nối Bitbucket chưa sẵn sàng trên máy chủ');
            }
            const previous = await runtime.query<GithubBindingGetResult>(
              'projects.github.binding.get',
              { projectId: input.projectId },
              { actor, orgId },
            );
            const summary = await channels.bitbucket
              .inspectTokenAndListRepos(input.accessToken, input.workspace)
              .catch((error: unknown) => {
                throw githubFailure(error);
              });
            const externalAccountId = `${summary.workspace}:${input.projectId}`;
            const sealed = channels.broker.seal(
              JSON.stringify({ accessToken: input.accessToken, webhookSecret: input.webhookSecret, workspace: summary.workspace }),
              { orgId, provider: 'bitbucket_token', externalAccountId },
            );
            const conn = await runtime.execute<{ connectionId: string; reconnected: boolean }>(
              'kernel.channel.connect',
              {
                provider: 'bitbucket_token',
                externalAccountId,
                displayName: input.displayName ?? summary.workspace,
                scopes: [],
                expiresAt: null,
                credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
              } satisfies ChannelConnectInput,
              { actor, orgId, idempotencyKey: `bitbucket-connect:${input.idempotencyKey}` },
            );
            let saved: GithubBindingSaveResult;
            try {
              saved = await runtime.execute<GithubBindingSaveResult>(
                'projects.github.binding.save',
                {
                  projectId: input.projectId,
                  channelConnectionId: conn.connectionId,
                  githubEnabled: true,
                  ...(input.taskKeyPrefix !== undefined ? { taskKeyPrefix: input.taskKeyPrefix } : {}),
                  ...(input.backfillTaskNumbers !== undefined ? { backfillTaskNumbers: input.backfillTaskNumbers } : {}),
                },
                { actor, orgId, idempotencyKey: input.idempotencyKey },
              );
            } catch (error) {
              if (!conn.reconnected) {
                await runtime.execute('kernel.channel.disconnect', { connectionId: conn.connectionId }, { actor, orgId }).catch(() => {});
              }
              throw error;
            }
            const targetConnectionId = saved.binding.channelConnectionId;
            if (
              previous.binding &&
              (previous.binding.provider === 'github_pat' ||
                previous.binding.provider === 'gitlab_pat' ||
                previous.binding.provider === 'bitbucket_token') &&
              previous.binding.channelConnectionId !== targetConnectionId
            ) {
              await runtime
                .execute('kernel.channel.disconnect', { connectionId: previous.binding.channelConnectionId }, { actor, orgId })
                .catch(() => {});
            }
            const hookKey = randomBytes(24).toString('base64url');
            await runtime.execute<GithubHookSetResult>(
              'projects.github.hook_set',
              { connectionId: targetConnectionId, hookKeySha256: githubHookKeyHash(hookKey) },
              { actor, orgId },
            );
            const base = (channels.apiUrl ?? channels.publicUrl ?? '').replace(/\/+$/, '');
            const webhookUrl = `${base}/api/projects/bitbucket/webhook/${hookKey}`;
            const refreshed = await runtime.query<GithubBindingGetResult>('projects.github.binding.get', { projectId: input.projectId }, { actor, orgId });
            return {
              connectionId: targetConnectionId,
              binding: refreshed.binding ?? saved.binding,
              webhookUrl,
              availableRepos: summary.repos.map((r) => ({
                provider: 'bitbucket' as const,
                githubRepoId: r.externalRepoId,
                externalRepoId: r.externalRepoId,
                repoFullName: r.repoFullName,
                defaultBranch: r.defaultBranch,
                privateRepo: r.privateRepo,
              })),
              backfilledCount: saved.backfilledCount,
            };
          }),
        ),
        appOAuthStart: os.projects.github.appOAuthStart.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được GitHub App cho dự án');
            if (!channels || channels.broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối trên máy chủ');
            }
            if (!channels.github || !channels.github.hasAppCredentials || !channels.github.hasAppOAuth || !channels.github.oauthClientId || !channels.publicUrl) {
              throw new DomainError('GITHUB_APP_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình GitHub App');
            }
            const current = await runtime.query<GithubBindingGetResult>(
              'projects.github.binding.get',
              { projectId: input.projectId },
              { actor, orgId },
            );
            const nonce = randomBytes(32).toString('base64url');
            const begun = await runtime.execute<{ attemptId: string; expiresAt: string }>(
              'kernel.channel.oauth_begin',
              {
                provider: 'github_app',
                stateHash: githubOAuthStateDigest(nonce, input.projectId),
                codeVerifier: null,
              },
              { actor, orgId },
            );
            const authorizeUrl = current.appSlug
              ? `https://github.com/apps/${encodeURIComponent(current.appSlug)}/installations/new?state=${encodeURIComponent(nonce)}`
              : `https://github.com/login/oauth/authorize?${new URLSearchParams({
                  client_id: channels.github.oauthClientId,
                  redirect_uri: oauthRedirectUri('github_app'),
                  state: nonce,
                }).toString()}`;
            return {
              authorizeUrl,
              state: nonce,
              expiresAt: begun.expiresAt,
            };
          }),
        ),
        connectApp: os.projects.github.connectApp.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được GitHub App cho dự án');
            if (!channels || channels.broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối trên máy chủ');
            }
            if (!channels.github || !channels.github.hasAppCredentials || !channels.github.hasAppOAuth || !channels.publicUrl) {
              throw new DomainError('GITHUB_APP_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình GitHub App');
            }
            // Consume single-use state bound to projectId BEFORE making any GitHub OAuth/API calls.
            await runtime.execute<{ codeVerifier: string | null }>(
              'kernel.channel.oauth_consume',
              { provider: 'github_app', stateHash: githubOAuthStateDigest(input.state, input.projectId) },
              { actor, orgId },
            );
            const userAccessToken = await channels.github
              .exchangeOAuthCode({
                code: input.code,
                redirectUri: oauthRedirectUri('github_app'),
              })
              .catch((error: unknown) => {
                throw githubFailure(error);
              });
            const userInstallations = await channels.github
              .listUserInstallations(userAccessToken)
              .catch((error: unknown) => {
                throw githubFailure(error);
              });

            let targetInstallationId: string;
            if (input.installationId) {
              if (!userInstallations.some((inst) => inst.installationId === input.installationId)) {
                throw new DomainError(
                  'GITHUB_INSTALLATION_NOT_AUTHORIZED',
                  403,
                  'Tài khoản GitHub vừa xác thực không có quyền trên bản cài đặt GitHub App này',
                );
              }
              targetInstallationId = input.installationId;
            } else if (userInstallations.length === 0) {
              throw new DomainError(
                'GITHUB_NO_INSTALLATIONS',
                422,
                'Tài khoản GitHub này chưa cài đặt ứng dụng Ludy trên tài khoản hoặc tổ chức nào',
              );
            } else if (userInstallations.length > 1) {
              throw new DomainError(
                'GITHUB_MULTIPLE_INSTALLATIONS',
                422,
                'Tài khoản GitHub đang có nhiều bản cài đặt; hãy chọn cụ thể một bản cài đặt trên GitHub rồi thử lại',
              );
            } else {
              targetInstallationId = userInstallations[0]!.installationId;
            }

            const previous = await runtime.query<GithubBindingGetResult>(
              'projects.github.binding.get',
              { projectId: input.projectId },
              { actor, orgId },
            );
            const summary = await channels.github.getInstallation(targetInstallationId).catch((error: unknown) => {
              throw githubFailure(error);
            });
            const repos = await channels.github.listInstallationRepos(summary.installationId).catch((error: unknown) => {
              throw githubFailure(error);
            });
            const sealed = channels.broker.seal(
              JSON.stringify({ installationId: summary.installationId }),
              { orgId, provider: 'github_app', externalAccountId: summary.installationId },
            );
            const conn = await runtime.execute<{ connectionId: string; reconnected: boolean }>(
              'kernel.channel.connect',
              {
                provider: 'github_app',
                externalAccountId: summary.installationId,
                displayName: summary.accountLogin,
                scopes: [],
                expiresAt: null,
                credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
              } satisfies ChannelConnectInput,
              { actor, orgId, idempotencyKey: `github-connect:${input.idempotencyKey}` },
            );
            let saved: GithubBindingSaveResult;
            try {
              saved = await runtime.execute<GithubBindingSaveResult>(
                'projects.github.binding.save',
                {
                  projectId: input.projectId,
                  channelConnectionId: conn.connectionId,
                  githubEnabled: true,
                  ...(input.taskKeyPrefix !== undefined ? { taskKeyPrefix: input.taskKeyPrefix } : {}),
                  ...(input.backfillTaskNumbers !== undefined ? { backfillTaskNumbers: input.backfillTaskNumbers } : {}),
                },
                { actor, orgId, idempotencyKey: input.idempotencyKey },
              );
            } catch (error) {
              if (!conn.reconnected) {
                await runtime.execute('kernel.channel.disconnect', { connectionId: conn.connectionId }, { actor, orgId }).catch(() => {});
              }
              throw error;
            }
            const targetConnectionId = saved.binding.channelConnectionId;
            if (previous.binding?.provider === 'github_pat' && previous.binding.channelConnectionId !== targetConnectionId) {
              await runtime
                .execute('kernel.channel.disconnect', { connectionId: previous.binding.channelConnectionId }, { actor, orgId })
                .catch(() => {});
            }
            return {
              connectionId: targetConnectionId,
              binding: saved.binding,
              availableRepos: repos.map((r) => ({
                githubRepoId: r.githubRepoId,
                repoFullName: r.repoFullName,
                defaultBranch: r.defaultBranch,
                privateRepo: r.privateRepo,
              })),
              backfilledCount: saved.backfilledCount,
            };
          }),
        ),
        rotatePatHook: os.projects.github.rotatePatHook.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xoay được webhook GitHub');
            const current = await runtime.query<GithubBindingGetResult>('projects.github.binding.get', { projectId: input.projectId }, { actor, orgId });
            if (!current.binding) {
              throw new DomainError('GITHUB_NOT_CONNECTED', 404, 'Dự án chưa kết nối GitHub');
            }
            if (
              current.binding.provider !== 'github_pat' &&
              current.binding.provider !== 'gitlab_pat' &&
              current.binding.provider !== 'bitbucket_token'
            ) {
              throw new DomainError('GITHUB_PAT_ONLY', 409, 'Chỉ kết nối bằng token cá nhân mới dùng đường dẫn webhook riêng');
            }
            if (input.webhookSecret !== undefined) {
              throw new DomainError('GITHUB_PAT_ROTATE_SECRET_RECONNECT', 422, 'Để thay đổi webhook secret, hãy kết nối lại ở biểu mẫu trên');
            }
            const hookKey = randomBytes(24).toString('base64url');
            const setRes = await runtime.execute<GithubHookSetResult>(
              'projects.github.hook_set',
              { connectionId: current.binding.channelConnectionId, hookKeySha256: githubHookKeyHash(hookKey) },
              { actor, orgId },
            );
            const base = (channels?.apiUrl ?? channels?.publicUrl ?? '').replace(/\/+$/, '');
            const providerSegment =
              current.binding.provider === 'gitlab_pat'
                ? 'gitlab'
                : current.binding.provider === 'bitbucket_token'
                  ? 'bitbucket'
                  : 'github';
            return {
              hookId: setRes.hookId,
              webhookUrl: `${base}/api/projects/${providerSegment}/webhook/${hookKey}`,
              standing: 'active' as const,
            };
          }),
        ),
        listAvailableRepos: os.projects.github.listAvailableRepos.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được danh sách kho mã nguồn');
            const current = await runtime.query<GithubBindingGetResult>('projects.github.binding.get', { projectId: input.projectId }, { actor, orgId });
            if (!current.binding) {
              throw new DomainError('GITHUB_NOT_CONNECTED', 404, 'Dự án chưa kết nối Git');
            }
            if (current.binding.provider === 'github_app') {
              if (!channels?.github) {
                throw new DomainError('GITHUB_UNAVAILABLE', 503, 'Kết nối GitHub chưa sẵn sàng trên máy chủ');
              }
              if (!channels.github.hasAppCredentials) {
                throw new DomainError('GITHUB_APP_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình GitHub App');
              }
              if (!current.binding.externalAccountId) {
                throw new DomainError('GITHUB_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối GitHub đang hoạt động');
              }
              const repos = await channels.github.listInstallationRepos(current.binding.externalAccountId).catch((error: unknown) => {
                throw githubFailure(error);
              });
              return {
                repos: repos.map((r) => ({
                  provider: 'github' as const,
                  githubRepoId: r.githubRepoId,
                  externalRepoId: r.githubRepoId,
                  repoFullName: r.repoFullName,
                  defaultBranch: r.defaultBranch,
                  privateRepo: r.privateRepo,
                })),
              };
            }
            if (input.accessToken) {
              if (current.binding.provider === 'gitlab_pat') {
                if (!channels?.gitlab) {
                  throw new DomainError('GITLAB_UNAVAILABLE', 503, 'Kết nối GitLab chưa sẵn sàng trên máy chủ');
                }
                const summary = await channels.gitlab.inspectPatAndListProjects(input.accessToken).catch((error: unknown) => {
                  throw githubFailure(error);
                });
                return {
                  repos: summary.repos.map((r) => ({
                    provider: 'gitlab' as const,
                    githubRepoId: r.externalRepoId,
                    externalRepoId: r.externalRepoId,
                    repoFullName: r.repoFullName,
                    defaultBranch: r.defaultBranch,
                    privateRepo: r.privateRepo,
                  })),
                };
              }
              if (current.binding.provider === 'bitbucket_token') {
                if (!channels?.bitbucket) {
                  throw new DomainError('BITBUCKET_UNAVAILABLE', 503, 'Kết nối Bitbucket chưa sẵn sàng trên máy chủ');
                }
                const workspace = (current.binding.externalAccountId ?? '').split(':')[0] ?? '';
                const summary = await channels.bitbucket
                  .inspectTokenAndListRepos(input.accessToken, workspace)
                  .catch((error: unknown) => {
                    throw githubFailure(error);
                  });
                return {
                  repos: summary.repos.map((r) => ({
                    provider: 'bitbucket' as const,
                    githubRepoId: r.externalRepoId,
                    externalRepoId: r.externalRepoId,
                    repoFullName: r.repoFullName,
                    defaultBranch: r.defaultBranch,
                    privateRepo: r.privateRepo,
                  })),
                };
              }
              if (!channels?.github) {
                throw new DomainError('GITHUB_UNAVAILABLE', 503, 'Kết nối GitHub chưa sẵn sàng trên máy chủ');
              }
              const summary = await channels.github.inspectPatAndListRepos(input.accessToken).catch((error: unknown) => {
                throw githubFailure(error);
              });
              return {
                repos: summary.repos.map((r) => ({
                  provider: 'github' as const,
                  githubRepoId: r.githubRepoId,
                  externalRepoId: r.githubRepoId,
                  repoFullName: r.repoFullName,
                  defaultBranch: r.defaultBranch,
                  privateRepo: r.privateRepo,
                })),
              };
            }
            throw new DomainError(
              'GITHUB_PAT_REPOS_NEED_TOKEN',
              422,
              'Với kết nối token, hãy dán lại token để tải danh sách kho mới hoặc chọn từ danh sách đã nạp khi kết nối',
            );
          }),
        ),
        repoBind: os.projects.github.repoBind.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('projects.github.repo.bind', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        repoUnbind: os.projects.github.repoUnbind.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('projects.github.repo.unbind', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        taskLinks: os.projects.github.taskLinks.handler(projectsQuery('projects.github.task_links')),
        taskLinkAdd: os.projects.github.taskLinkAdd.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const parsed = parseGitItemUrl(input.url);
            if (!parsed) {
              throw new DomainError('GITHUB_URL_INVALID', 400, 'Liên kết phải trỏ tới issue hoặc pull/merge request trên GitHub, GitLab hoặc Bitbucket');
            }
            const prepared = await runtime.query<GithubLinkPrepareResult>(
              'projects.github.link.prepare',
              { projectId: input.projectId, taskId: input.taskId, repoFullName: parsed.repoFullName },
              { actor, orgId },
            );
            if (parsed.provider !== prepared.gitProvider) {
              throw new DomainError('GITHUB_PROVIDER_MISMATCH', 400, 'Liên kết không khớp với nhà cung cấp Git đã kết nối của dự án');
            }
            let resolvedKind: 'issue' | 'pull_request' = parsed.kind;
            let resolvedUrl = parsed.canonicalUrl;
            let externalTitle = `${prepared.repoFullName}#${parsed.externalNumber}`;
            let externalState: 'open' | 'closed' | 'merged' | 'draft' = 'open';
            let branchName: string | null = null;
            let authorLogin: string | null = null;
            let hydrating = true;

            if (prepared.provider === 'github_app' && channels?.github?.hasAppCredentials) {
              try {
                const item = await channels.github.getIssueOrPr(
                  { kind: 'github_app', installationId: prepared.externalAccountId },
                  prepared.repoFullName,
                  parsed.kind,
                  parsed.externalNumber,
                );
                resolvedKind = item.kind;
                resolvedUrl = item.externalUrl;
                externalTitle = item.externalTitle;
                externalState = item.externalState;
                branchName = item.branchName;
                authorLogin = item.authorLogin;
                hydrating = false;
              } catch (error) {
                if (error instanceof GithubError && (error.kind === 'not_found' || error.kind === 'forbidden' || error.kind === 'credentials')) {
                  throw githubFailure(error);
                }
              }
            }

            return runtime.execute<{ link: GithubTaskLinkView }>(
              'projects.github.link.add',
              {
                projectId: input.projectId,
                taskId: input.taskId,
                provider: parsed.provider,
                repoFullName: prepared.repoFullName,
                kind: resolvedKind,
                externalNumber: parsed.externalNumber,
                externalUrl: resolvedUrl,
                externalTitle,
                externalState,
                branchName,
                authorLogin,
                linkSource: 'manual',
                closesTask: true,
                hydrating,
              },
              { actor, orgId, idempotencyKey: input.idempotencyKey },
            );
          }),
        ),
        taskLinkRemove: os.projects.github.taskLinkRemove.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('projects.github.link.remove', rest, { actor, orgId, idempotencyKey });
          }),
        ),
        syncLog: os.projects.github.syncLog.handler(projectsQuery('projects.github.sync_log')),
        aiPrSummary: os.projects.github.aiPrSummary.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectGithubPrSummarySource>(
              'projects.github.ai_pr_summary_source',
              { projectId: input.projectId, taskId: input.taskId },
              { actor, orgId },
            );
            return prepareProjectGithubPrSummary(
              projectGithubCoworker,
              orgId,
              actor.userId,
              source,
              input.language ?? 'vi',
            );
          }),
        ),
        aiIssueMatch: os.projects.github.aiIssueMatch.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectGithubIssueMatchSource>(
              'projects.github.ai_issue_match_source',
              { projectId: input.projectId, taskId: input.taskId },
              { actor, orgId },
            );
            const existingSet = new Set(source.existingLinkKeys);
            const candidateMap = new Map<string, ProjectGithubIssueMatchCandidateInput>();
            const pushCandidate = (c: {
              provider?: 'github' | 'gitlab' | 'bitbucket' | undefined;
              repoFullName: string;
              externalNumber: number;
              externalUrl: string;
              externalTitle: string;
              authorLogin: string | null;
              updatedAt: string | null;
            }) => {
              const dedupeKey = `${c.repoFullName.toLowerCase()}#${c.externalNumber}`;
              if (existingSet.has(dedupeKey) || candidateMap.has(dedupeKey)) return;
              if (candidateMap.size >= GITHUB_ISSUE_MATCH_CANDIDATES_MAX) return;
              candidateMap.set(dedupeKey, {
                candidateId: `${c.repoFullName}#${c.externalNumber}`,
                provider: c.provider ?? source.gitProvider ?? 'github',
                repoFullName: c.repoFullName,
                externalNumber: c.externalNumber,
                externalUrl: c.externalUrl,
                externalTitle: c.externalTitle,
                authorLogin: c.authorLogin,
                updatedAt: c.updatedAt,
                tainted: true,
              });
            };

            const canFetchLiveAppIssues = Boolean(
              source.githubEnabled &&
                source.provider === 'github_app' &&
                source.externalAccountId &&
                channels?.github?.hasAppCredentials,
            );
            if (canFetchLiveAppIssues) {
              const installationId = source.externalAccountId!;
              const reposToFetch = source.repos.slice(0, 5);
              const repoBatches = await Promise.allSettled(
                reposToFetch.map((repo) => channels!.github!.listOpenIssues({ kind: 'github_app', installationId }, repo.repoFullName, 20)),
              );
              const repoLists = repoBatches.map((s) => (s.status === 'fulfilled' ? s.value : []));
              const maxLen = Math.max(0, ...repoLists.map((list) => list.length));
              for (let idx = 0; idx < maxLen; idx += 1) {
                for (const list of repoLists) {
                  const item = list[idx];
                  if (!item) continue;
                  pushCandidate({
                    provider: 'github',
                    repoFullName: item.repoFullName,
                    externalNumber: item.number,
                    externalUrl: item.externalUrl,
                    externalTitle: item.externalTitle,
                    authorLogin: item.authorLogin,
                    updatedAt: item.updatedAt,
                  });
                }
              }
            }
            for (const cached of source.cachedIssues) {
              pushCandidate(cached);
            }

            return prepareProjectGithubIssueMatch(
              projectGithubCoworker,
              orgId,
              actor.userId,
              {
                language: input.language ?? 'vi',
                provider: source.gitProvider,
                projectName: source.projectName,
                task: {
                  id: source.taskId,
                  key: source.taskKey,
                  title: source.taskTitle,
                  description: source.taskDescription,
                  tainted: source.taskTainted,
                },
                candidates: [...candidateMap.values()],
              },
              {
                githubEnabled: source.githubEnabled,
                aiStopped: source.aiStopped,
                aiBudgetSpent: source.aiBudgetSpent,
                cachedOnly: source.githubEnabled && !canFetchLiveAppIssues,
              },
            );
          }),
        ),
        createIssue: os.projects.github.createIssue.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('projects.github.create_issue', rest, { actor, orgId, idempotencyKey });
          }),
        ),
      },
      portal: {
        linkList: os.projects.portal.linkList.handler(projectsQuery('projects.portal.link.list')),
        linkCreate: os.projects.portal.linkCreate.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            // Generate capability token & hash at the RPC edge so plaintext tokens are never stored in idempotency_key.
            const token = randomBytes(32).toString('base64url');
            const tokenHash = sha256Hex(token);
            const { link } = await runtime.execute<ProjectPortalLinkMutateResult>(
              'projects.portal.link.create',
              { ...input, tokenHash },
              { actor, orgId },
            );
            return { link, token, portalPath: `${PROJECT_PORTAL_PAGE_PREFIX}/${token}` };
          }),
        ),
        linkUpdate: os.projects.portal.linkUpdate.handler(projectsCommand('projects.portal.link.update')),
        linkRotate: os.projects.portal.linkRotate.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const token = randomBytes(32).toString('base64url');
            const tokenHash = sha256Hex(token);
            const { link } = await runtime.execute<ProjectPortalLinkMutateResult>(
              'projects.portal.link.rotate',
              { ...input, tokenHash },
              { actor, orgId },
            );
            return { link, token, portalPath: `${PROJECT_PORTAL_PAGE_PREFIX}/${token}` };
          }),
        ),
        linkRevoke: os.projects.portal.linkRevoke.handler(projectsCommand('projects.portal.link.revoke')),
        taskAdd: os.projects.portal.taskAdd.handler(projectsCommand('projects.portal.task.add')),
        taskUpdate: os.projects.portal.taskUpdate.handler(projectsCommand('projects.portal.task.update')),
        taskRemove: os.projects.portal.taskRemove.handler(projectsCommand('projects.portal.task.remove')),
        taskReorder: os.projects.portal.taskReorder.handler(projectsCommand('projects.portal.task.reorder')),
        feedbackList: os.projects.portal.feedbackList.handler(projectsQuery('projects.portal.feedback.list')),
        feedbackReply: os.projects.portal.feedbackReply.handler(projectsCommand('projects.portal.feedback.reply')),
        feedback: {
          shareToComms: os.projects.portal.feedback.shareToComms.handler(
            projectsCommand('projects.portal.feedback.share_to_comms'),
          ),
          convertToTask: os.projects.portal.feedback.convertToTask.handler(
            projectsCommand('projects.portal.feedback.convert_to_task'),
          ),
          resolve: os.projects.portal.feedback.resolve.handler(
            projectsCommand('projects.portal.feedback.resolve'),
          ),
          reopen: os.projects.portal.feedback.reopen.handler(
            projectsCommand('projects.portal.feedback.reopen'),
          ),
          digest: os.projects.portal.feedback.digest.handler(({ context, input }) =>
            inProjects(context, async (orgId, actor) => {
              const source = await runtime.query<ProjectPortalFeedbackDigestSource>(
                'projects.portal.feedback.digest_source',
                {
                  projectId: input.projectId,
                  ...(input.portalLinkId === undefined ? {} : { portalLinkId: input.portalLinkId }),
                },
                { actor, orgId },
              );
              return preparePortalFeedbackDigest(
                projectPortalCoworker,
                orgId,
                actor.userId,
                source,
                input.locale ?? 'vi',
              );
            }),
          ),
          draftReplyWithVy: os.projects.portal.feedback.draftReplyWithVy.handler(({ context, input }) =>
            inProjects(context, async (orgId, actor) => {
              const source = await runtime.query<ProjectPortalReplyDraftSource>(
                'projects.portal.feedback.reply_draft_source',
                {
                  projectId: input.projectId,
                  feedbackId: input.feedbackId,
                },
                { actor, orgId },
              );
              return preparePortalReplyDraft(
                projectPortalCoworker,
                orgId,
                actor.userId,
                source,
                {
                  tone: input.tone ?? 'polite',
                  locale: input.locale ?? 'vi',
                },
              );
            }),
          ),
        },
        updateSaveDraft: os.projects.portal.updateSaveDraft.handler(projectsCommand('projects.portal.update.save_draft')),
        updatePublish: os.projects.portal.updatePublish.handler(projectsCommand('projects.portal.update.publish')),
        updateDelete: os.projects.portal.updateDelete.handler(projectsCommand('projects.portal.update.delete')),
        updateDraftWithVy: os.projects.portal.updateDraftWithVy.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectPortalStatusDraftSource>(
              'projects.portal.status_draft_source',
              { portalLinkId: input.portalLinkId },
              { actor, orgId },
            );
            return preparePortalStatusDraft(
              projectPortalCoworker,
              orgId,
              actor.userId,
              source,
              input.language ?? 'vi',
              input.periodLabel,
            );
          }),
        ),
        docRequests: {
          list: os.projects.portal.docRequests.list.handler(projectsQuery('projects.portal.doc_request.list')),
          create: os.projects.portal.docRequests.create.handler(projectsCommand('projects.portal.doc_request.create')),
          review: os.projects.portal.docRequests.review.handler(projectsCommand('projects.portal.doc_request.review')),
          delete: os.projects.portal.docRequests.delete.handler(projectsCommand('projects.portal.doc_request.delete')),
          reminderDraft: os.projects.portal.docRequests.reminderDraft.handler(({ context, input }) =>
            inProjects(context, async (orgId, actor) => {
              const source = await runtime.query<ProjectPortalDocReminderSource>(
                'projects.portal.doc_request.reminder_source',
                {
                  projectId: input.projectId,
                  ...(input.portalLinkId ? { portalLinkId: input.portalLinkId } : {}),
                },
                { actor, orgId },
              );
              return preparePortalDocReminderDraft(
                projectPortalDocReminderCoworker,
                orgId,
                actor.userId,
                source,
                {
                  tone: input.tone ?? 'polite',
                  locale: input.locale ?? 'vi',
                },
              );
            }),
          ),
        },
        paymentBankOptions: os.projects.portal.paymentBankOptions.handler(
          projectsQuery('projects.portal.payment_bank_options'),
        ),
        csat: {
          list: os.projects.portal.csat.list.handler(projectsQuery('projects.portal.csat.list')),
          resolve: os.projects.portal.csat.resolve.handler(projectsCommand('projects.portal.csat.resolve')),
        },
        vyCashCsatDraft: os.projects.portal.vyCashCsatDraft.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectPortalCashCsatVySource>(
              'projects.portal.cash_csat_vy_source',
              input,
              { actor, orgId },
            );
            const financeEntitled =
              source.mode === 'payment_nudge' && source.payment
                ? await runtime.appEntitled(orgId, 'finance')
                : true;
            return prepareProjectPortalCashCsatDraft(
              projectPortalCashCsatCoworker,
              orgId,
              actor.userId,
              source,
              { financeEntitled },
            );
          }),
        ),
      },
      intakeForms: {
        list: os.projects.intakeForms.list.handler(projectsQuery('projects.intake_form.list')),
        create: os.projects.intakeForms.create.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) =>
            runtime.execute('projects.intake_form.create', input, { actor, orgId }),
          ),
        ),
        update: os.projects.intakeForms.update.handler(projectsCommand('projects.intake_form.update')),
        revoke: os.projects.intakeForms.revoke.handler(projectsCommand('projects.intake_form.revoke')),
      },
      calendarFeed: {
        get: os.projects.calendarFeed.get.handler(projectsQuery('projects.calendar_feed.get')),
        upsert: os.projects.calendarFeed.upsert.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) =>
            runtime.execute('projects.calendar_feed.upsert', input, { actor, orgId }),
          ),
        ),
        rotate: os.projects.calendarFeed.rotate.handler(({ context, input }) =>
          inProjects(context, (orgId, actor) =>
            runtime.execute('projects.calendar_feed.rotate', input, { actor, orgId }),
          ),
        ),
        revoke: os.projects.calendarFeed.revoke.handler(projectsCommand('projects.calendar_feed.revoke')),
      },
      deliveryAnalytics: os.projects.deliveryAnalytics.handler(projectsQuery('projects.project.delivery_analytics')),
      automationSlaSummary: os.projects.automationSlaSummary.handler(projectsQuery('projects.automation.sla_summary')),
      delivery: {
        insights: os.projects.delivery.insights.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectDeliveryInsightsSource>(
              'projects.project.delivery_insights_source',
              {
                projectId: input.projectId,
                ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }),
                ...(input.windowCycles === undefined ? {} : { windowCycles: input.windowCycles }),
              },
              { actor, orgId },
            );
            return prepareProjectDeliveryInsights(
              projectDeliveryInsightsCoworker,
              orgId,
              actor.userId,
              source,
              input.language ?? 'vi',
            );
          }),
        ),
      },
      automations: {
        rulesList: os.projects.automations.rulesList.handler(projectsQuery('projects.automation.rule.list')),
        simulate: os.projects.automations.simulate.handler(projectsQuery('projects.automation.simulate')),
        ruleCreate: os.projects.automations.ruleCreate.handler(projectsCommand('projects.automation.rule.create')),
        ruleUpdate: os.projects.automations.ruleUpdate.handler(projectsCommand('projects.automation.rule.update')),
        ruleDelete: os.projects.automations.ruleDelete.handler(projectsCommand('projects.automation.rule.delete')),
        recommendations: os.projects.automations.recommendations.handler(
          projectsQuery('projects.automation.recommendations'),
        ),
        runsList: os.projects.automations.runsList.handler(projectsQuery('projects.automation.runs.list')),
        runRetry: os.projects.automations.runRetry.handler(projectsCommand('projects.automation.run.retry')),
        proposalsList: os.projects.automations.proposalsList.handler(projectsQuery('projects.automation.proposal.list')),
        proposalCreate: os.projects.automations.proposalCreate.handler(projectsCommand('projects.automation.proposal.create')),
        proposalApprove: os.projects.automations.proposalApprove.handler(projectsCommand('projects.automation.proposal.approve')),
        proposalReject: os.projects.automations.proposalReject.handler(projectsCommand('projects.automation.proposal.reject')),
        proposalUpdateDraft: os.projects.automations.proposalUpdateDraft.handler(
          projectsCommand('projects.automation.proposal.update_draft'),
        ),
        proposalHydrateVy: os.projects.automations.proposalHydrateVy.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) =>
            hydrateProjectAutomationProposalWithVy({
              ai: projectAutomationCoworker,
              runtime,
              orgId,
              actor,
              projectId: input.projectId,
              proposalId: input.proposalId,
              language: input.locale ?? 'vi',
            }),
          ),
        ),
        draftRule: os.projects.automations.draftRule.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectAutomationDraftSource>(
              'projects.automation.draft_source',
              { projectId: input.projectId },
              { actor, orgId },
            );
            return prepareProjectAutomationRuleDraft(
              projectAutomationCoworker,
              orgId,
              actor.userId,
              source,
              input.prompt,
              input.language ?? 'vi',
            );
          }),
        ),
        vySuggest: os.projects.automations.vySuggest.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectAutomationVySuggestSource>(
              'projects.automation.vy_suggest_source',
              {
                projectId: input.projectId,
                ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
                ...(input.feedbackId === undefined ? {} : { feedbackId: input.feedbackId }),
                ...(input.cycleId === undefined ? {} : { cycleId: input.cycleId }),
                actionType: input.actionType,
              },
              { actor, orgId },
            );
            const result = await prepareProjectAutomationVySuggest(
              projectAutomationCoworker,
              orgId,
              actor.userId,
              source,
              input.language ?? 'vi',
            );
            if (result.ai !== 'used' || !result.suggestion || !input.saveProposal) {
              return result;
            }
            const s = result.suggestion;
            let payload: Record<string, unknown> = {};
            if (input.actionType === 'triage_suggest') {
              payload = {
                ...(input.taskId ? { taskId: input.taskId } : {}),
                priority: s.triage?.priority ?? null,
                issueType: s.triage?.issueType ?? null,
                labelIds: s.triage?.labelIds ?? [],
              };
            } else if (input.actionType === 'summarize_thread') {
              payload = {
                ...(input.taskId ? { taskId: input.taskId } : {}),
                summaryText: s.summaryText ?? '',
              };
            } else if (input.actionType === 'draft_subtasks') {
              payload = {
                ...(input.taskId ? { taskId: input.taskId } : {}),
                subtaskTitles: s.subtaskTitles ?? [],
              };
            } else if (input.actionType === 'draft_release_notes') {
              payload = {
                ...(source.portalLinkId ? { portalLinkId: source.portalLinkId } : {}),
                title: s.title && s.title.trim().length > 0 ? s.title : source.projectName,
                bodyMd: s.releaseNotesMd ?? '',
              };
            } else if (input.actionType === 'draft_portal_reply') {
              payload = {
                ...(input.feedbackId ? { feedbackId: input.feedbackId } : {}),
                replyBody: s.portalReplyBody ?? '',
              };
            }
            const created = await runtime.execute<{ proposal: ProjectAutomationProposalView }>(
              'projects.automation.proposal.create',
              {
                ...(input.taskId ? { taskId: input.taskId } : {}),
                projectId: input.projectId,
                actionType: input.actionType,
                title: s.title,
                reason: s.reason,
                payload,
              },
              { actor, orgId, idempotencyKey: input.idempotencyKey ?? randomUUID() },
            );
            return {
              ai: 'used' as const,
              suggestion: result.suggestion,
              savedProposal: created.proposal,
            };
          }),
        ),
      },
      messenger: {
        taskFromMessage: os.projects.messenger.taskFromMessage.handler(
          projectsCommand('projects.task.from_messenger_message'),
        ),
        cardPreview: os.projects.messenger.cardPreview.handler(projectsQuery('projects.messenger.card_preview')),
        threadActions: os.projects.messenger.threadActions.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectMessengerThreadActionsSource>(
              'projects.messenger.thread_actions_source',
              input,
              { actor, orgId },
            );
            return prepareProjectMessengerThreadActions(
              projectMessengerThreadActionsCoworker,
              orgId,
              actor.userId,
              source,
              input.language ?? source.language,
            );
          }),
        ),
      },
      changeOrders: {
        list: os.projects.changeOrders.list.handler(projectsQuery('projects.change_order.list')),
        get: os.projects.changeOrders.get.handler(projectsQuery('projects.change_order.get')),
        create: os.projects.changeOrders.create.handler(projectsCommand('projects.change_order.create')),
        update: os.projects.changeOrders.update.handler(projectsCommand('projects.change_order.update')),
        sendToPortal: os.projects.changeOrders.sendToPortal.handler(
          projectsCommand('projects.change_order.send_to_portal'),
        ),
        recordInternalDecision: os.projects.changeOrders.recordInternalDecision.handler(
          projectsCommand('projects.change_order.record_internal_decision'),
        ),
        apply: os.projects.changeOrders.apply.handler(projectsCommand('projects.change_order.apply')),
        cancel: os.projects.changeOrders.cancel.handler(projectsCommand('projects.change_order.cancel')),
        vyDraft: os.projects.changeOrders.vyDraft.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectChangeOrderDraftSource>(
              'projects.change_order.draft_source',
              { projectId: input.projectId, ...(input.locale ? { locale: input.locale } : {}) },
              { actor, orgId },
            );
            return prepareProjectChangeOrderDraft(
              projectChangeOrderDraftCoworker,
              orgId,
              actor.userId,
              source,
              input.locale ?? 'vi',
            );
          }),
        ),
        linkEsign: os.projects.changeOrders.linkEsign.handler(
          projectsCommand('projects.change_order.link_esign'),
        ),
        syncEsign: os.projects.changeOrders.syncEsign.handler(
          projectsCommand('projects.change_order.sync_esign'),
        ),
        esignStatus: os.projects.changeOrders.esignStatus.handler(
          projectsQuery('projects.change_order.esign_status'),
        ),
      },
      esignHandoff: {
        vyDraft: os.projects.esignHandoff.vyDraft.handler(({ context, input }) =>
          inProjects(context, async (orgId, actor) => {
            const source = await runtime.query<ProjectEsignHandoffVyDraftSource>(
              'projects.esign_handoff.vy_draft_source',
              input,
              { actor, orgId },
            );
            return prepareProjectEsignHandoffDraft(
              projectEsignHandoffCoworker,
              orgId,
              actor.userId,
              source,
            );
          }),
        ),
      },
    },
    sign: {
      envelope: {
        list: os.sign.envelope.list.handler(signQuery('sign.envelope.list')),
        pulse: os.sign.envelope.pulse.handler(signQuery('sign.envelope.pulse')),
        signer_progress: os.sign.envelope.signer_progress.handler(signQuery('sign.envelope.signer_progress')),
        field_responses: os.sign.envelope.field_responses.handler(signQuery('sign.envelope.field_responses')),
        get: os.sign.envelope.get.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            type SignEnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;
            const detail = await runtime.query<SignEnvelopeDetail>('sign.envelope.get', input, { actor, orgId });
            return {
              ...detail,
              envelope: {
                ...detail.envelope,
                pageDimensions: Array.isArray(detail.envelope.pageDimensions) ? detail.envelope.pageDimensions : null,
              },
            };
          }),
        ),
        events: os.sign.envelope.events.handler(signQuery('sign.envelope.events')),
        by_source: os.sign.envelope.by_source.handler(signQuery('sign.envelope.by_source')),
        lineage: os.sign.envelope.lineage.handler(signQuery('sign.envelope.lineage')),
        counterparty_lineage: os.sign.envelope.counterparty_lineage.handler(
          signQuery('sign.envelope.counterparty_lineage'),
        ),
        verify: os.sign.envelope.verify.handler(signQuery('sign.envelope.verify')),
        create: os.sign.envelope.create.handler(signCommand('sign.envelope.create')),
        archive_external: os.sign.envelope.archive_external.handler(signCommand('sign.envelope.archive_external')),
        create_followup: os.sign.envelope.create_followup.handler(signCommand('sign.envelope.create_followup')),
        create_revision: os.sign.envelope.create_revision.handler(signCommand('sign.envelope.create_revision')),
        duplicate: os.sign.envelope.duplicate.handler(signCommand('sign.envelope.duplicate')),
        update: os.sign.envelope.update.handler(signCommand('sign.envelope.update')),
        shared_summary_set: os.sign.envelope.shared_summary_set.handler(signCommand('sign.envelope.shared_summary_set')),
        send: os.sign.envelope.send.handler(signNoIdempotencyCommand('sign.envelope.send')),
        remind: os.sign.envelope.remind.handler(signCommand('sign.envelope.remind')),
        reminder_schedule_set: os.sign.envelope.reminder_schedule_set.handler(
          signCommand('sign.envelope.reminder_schedule_set'),
        ),
        schedule_send: os.sign.envelope.schedule_send.handler(signCommand('sign.envelope.schedule_send')),
        cancel_scheduled_send: os.sign.envelope.cancel_scheduled_send.handler(
          signCommand('sign.envelope.cancel_scheduled_send'),
        ),
        extendExpiry: os.sign.envelope.extendExpiry.handler(signCommand('sign.envelope.extend_expiry')),
        void: os.sign.envelope.void.handler(signCommand('sign.envelope.void')),
        acknowledge_decline: os.sign.envelope.acknowledge_decline.handler(signCommand('sign.envelope.acknowledge_decline')),
        folder_set: os.sign.envelope.folder_set.handler(signCommand('sign.envelope.folder_set')),
        star_set: os.sign.envelope.star_set.handler(signCommand('sign.envelope.star_set')),
        prep_pages: os.sign.envelope.prep_pages.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            if (!store || !extract) {
              throw new ORPCError('SERVICE_UNAVAILABLE', {
                status: 503,
                message: 'Dịch vụ xử lý và lưu trữ tệp PDF chưa được cấu hình',
              });
            }
            const source = await runtime.query<{
              envelopeId: string;
              documentId: string | null;
              docIndex: number;
              fileId: string;
              storageKey: string;
              generation: string;
              sha256: string;
              filename: string;
              expectedVersion: number;
              pageCount: number | null;
            }>(
              'sign.envelope.prep_pages_source',
              {
                envelopeId: input.envelopeId,
                ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
                pages: input.pages,
                ...(input.confirmDropAffectedFields !== undefined
                  ? { confirmDropAffectedFields: input.confirmDropAffectedFields }
                  : {}),
              },
              { actor, orgId },
            );

            let sourceBytes: Uint8Array;
            try {
              sourceBytes = await readVerified(
                store,
                {
                  key: source.storageKey,
                  sha256: source.sha256,
                  generation: source.generation,
                },
                EXTRACT_LIMITS.maxFileBytes,
              );
            } catch (error) {
              if (error instanceof BlobNotFoundError || error instanceof BlobIntegrityError) {
                throw new ORPCError('CONFLICT', {
                  status: 409,
                  message: 'Không thể đọc tệp PDF nguồn để chỉnh sửa trang',
                });
              }
              throw error;
            }

            const requestBytes = encodePdfTransformInput({
              pdfBase64: Buffer.from(sourceBytes).toString('base64'),
              pages: input.pages,
            });
            const transformed = await extract.extract('pdf_transform', requestBytes);
            if (!transformed.ok) {
              throw new ORPCError(transformed.code === 'too_large' ? 'PAYLOAD_TOO_LARGE' : 'UNPROCESSABLE_CONTENT', {
                status: transformed.code === 'too_large' ? 413 : 422,
                message: transformed.message,
              });
            }

            const outBytes = new Uint8Array(Buffer.from(transformed.pdfBase64, 'base64'));
            const computedSha256 = sha256Hex(outBytes);
            if (computedSha256 !== transformed.sha256 || outBytes.byteLength !== transformed.byteSize) {
              throw new ORPCError('INTERNAL_SERVER_ERROR', {
                status: 500,
                message: 'Kết quả chỉnh sửa PDF không khớp mã kiểm tra toàn vẹn',
              });
            }

            await runtime.execute(
              'kernel.file.upload.admit',
              { sizeBytes: outBytes.byteLength, sha256: transformed.sha256 },
              { actor, orgId },
            );
            const newStorageKey = fileKey(orgId, transformed.sha256);
            const generation = await putFile(store, newStorageKey, outBytes, 'application/pdf', transformed.sha256);
            const ingested = await runtime.execute<{ fileId: string }>(
              'kernel.file.ingest',
              {
                filename: source.filename,
                contentType: 'application/pdf',
                sizeBytes: outBytes.byteLength,
                sha256: transformed.sha256,
                storageKey: newStorageKey,
                generation,
                source: 'sign_document',
              },
              { actor, orgId },
            );

            const pageDimensions = transformed.inspect.pages.map((p) => ({
              page: p.page,
              widthPt: p.widthPt,
              heightPt: p.heightPt,
              rotation: p.rotation,
            }));
            const pageTexts = transformed.inspect.pages.map((p) => ({
              page: p.page,
              text: p.text,
            }));

            const queued = await runtime.execute<{
              envelopeId: string;
              documentId: string | null;
              fileId: string;
              sha256: string;
              pageCount: number;
              version: number;
              droppedFieldCount: number;
              remappedFieldCount: number;
            }>(
              'sign.envelope.prep_pages_request',
              {
                envelopeId: input.envelopeId,
                documentId: source.documentId,
                expectedVersion: source.expectedVersion,
                newFileId: ingested.fileId,
                newSha256: transformed.sha256,
                pages: input.pages,
                pageCount: transformed.inspect.pageCount,
                pageDimensions,
                detectedTags: transformed.inspect.detectedTags,
                pageTexts,
                confirmDropAffectedFields: input.confirmDropAffectedFields ?? false,
                actedByUserId: actor.userId,
                actedByLabel: `user:${actor.userId}`,
              },
              {
                actor,
                orgId,
                ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
              },
            );

            // Wait briefly for ludy_worker to commit sign.envelope.prep_pages from the outbox so the UI sees the updated PDF immediately.
            const deadline = Date.now() + 4000;
            while (Date.now() < deadline) {
              const latest = await runtime
                .query<{ envelope: { version: number; sourceFileId: string | null } }>(
                  'sign.envelope.get',
                  { envelopeId: input.envelopeId },
                  { actor, orgId },
                )
                .catch(() => null);
              if (latest && latest.envelope.version > source.expectedVersion) {
                return { ...queued, version: latest.envelope.version };
              }
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
            return queued;
          }),
        ),
        document: {
          add: os.sign.envelope.document.add.handler(signCommand('sign.envelope.document.add')),
          remove: os.sign.envelope.document.remove.handler(signCommand('sign.envelope.document.remove')),
          reorder: os.sign.envelope.document.reorder.handler(signCommand('sign.envelope.document.reorder')),
        },
        approval: {
          configure: os.sign.envelope.approval.configure.handler(signNoIdempotencyCommand('sign.envelope.approval.configure')),
          request: os.sign.envelope.approval.request.handler(signNoIdempotencyCommand('sign.envelope.approval.request')),
          decide: os.sign.envelope.approval.decide.handler(signNoIdempotencyCommand('sign.envelope.approval.decide')),
          withdraw: os.sign.envelope.approval.withdraw.handler(signNoIdempotencyCommand('sign.envelope.approval.withdraw')),
          reopen: os.sign.envelope.approval.reopen.handler(signNoIdempotencyCommand('sign.envelope.approval.reopen')),
          list: os.sign.envelope.approval.list.handler(signQuery('sign.envelope.approval.list')),
          brief: os.sign.envelope.approval.brief.handler(({ context, input }) =>
            inSign(context, (orgId, actor) =>
              generateSignApprovalBrief({
                ai: signCoworker,
                runtime,
                orgId,
                actor,
                envelopeId: input.envelopeId,
                ...(input.language ? { language: input.language } : {}),
                meter: aiMeter ? aiMeter(actor) : 'runtime',
                ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
              }),
            ),
          ),
        },
      },
      packet: {
        consistency_check: os.sign.packet.consistency_check.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            analyzeSignPacketConsistency({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              envelopeId: input.envelopeId,
              ...(input.documents ? { documents: input.documents } : {}),
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      signer: {
        add: os.sign.signer.add.handler(signCommand('sign.signer.add')),
        remove: os.sign.signer.remove.handler(signCommand('sign.signer.remove')),
        reorder: os.sign.signer.reorder.handler(signCommand('sign.signer.reorder')),
        create_link: os.sign.signer.create_link.handler(signNoIdempotencyCommand('sign.signer.create_link')),
        correct_recipient: os.sign.signer.correct_recipient.handler(signNoIdempotencyCommand('sign.signer.correct_recipient')),
        start_in_person: os.sign.signer.start_in_person.handler(signNoIdempotencyCommand('sign.signer.start_in_person')),
        in_person_status: os.sign.signer.in_person_status.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            if (!(await runtime.appOn(orgId, 'sign', { fresh: true }))) {
              throw new DomainError('MODULE_OFF', 404, 'Mô-đun Ký kết đang tắt cho tổ chức này');
            }
            return runtime.query<SignInPersonStatusOutput>('sign.signer.in_person_status', input, { actor, orgId });
          }),
        ),
        start_self_sign: os.sign.signer.start_self_sign.handler(signNoIdempotencyCommand('sign.signer.start_self_sign')),
        directory: os.sign.signer.directory.handler(signQuery('sign.signer.directory')),
      },
      field: {
        set: os.sign.field.set.handler(signCommand('sign.field.set')),
      },
      ai: {
        analyze: os.sign.ai.analyze.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            proposeEnvelopeAnalysis({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              envelopeId: input.envelopeId,
              ...(input.expectedSourceSha256 ? { expectedSourceSha256: input.expectedSourceSha256 } : {}),
              ...(input.pages ? { pages: input.pages } : {}),
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        get: os.sign.ai.get.handler(signQuery('sign.ai_analysis.get')),
        suggest_logic: os.sign.ai.suggest_logic.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            suggestEnvelopeFieldLogic({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              envelopeId: input.envelopeId,
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        post_seal_draft: os.sign.ai.post_seal_draft.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            draftEnvelopePostSealSummary({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              envelopeId: input.envelopeId,
              ...(input.language ? { language: input.language } : {}),
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        draft_invite: os.sign.ai.draft_invite.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            draftSignInviteMessage({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        intake_check: os.sign.ai.intake_check.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            checkSignIntake({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        folder_suggest: os.sign.ai.folder_suggest.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            suggestSignEnvelopeFolder({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        check_attachment_checklist: os.sign.ai.check_attachment_checklist.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            checkSignAttachmentChecklist({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        pipeline_pulse_brief: os.sign.ai.pipeline_pulse_brief.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            getSignPipelinePulseBrief({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        installment_extract: os.sign.ai.installment_extract.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            extractSignInstallments({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        installment_reminder_draft: os.sign.ai.installment_reminder_draft.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            draftSignInstallmentReminder({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      installment: {
        list: os.sign.installment.list.handler(({ context, input }) =>
          inSign(context, (orgId, actor) => runtime.query('sign.installment.list', input, { actor, orgId })),
        ),
        portfolio_list: os.sign.installment.portfolio_list.handler(({ context, input }) =>
          inSign(context, (orgId, actor) => runtime.query('sign.installment.portfolio_list', input, { actor, orgId })),
        ),
        replace: os.sign.installment.replace.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            runtime.execute('sign.installment.replace', input, {
              actor,
              orgId,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            }),
          ),
        ),
        mark_paid: os.sign.installment.mark_paid.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            runtime.execute('sign.installment.mark_paid', input, {
              actor,
              orgId,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            }),
          ),
        ),
        waive: os.sign.installment.waive.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            runtime.execute('sign.installment.waive', input, {
              actor,
              orgId,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            }),
          ),
        ),
        set_auto_remind: os.sign.installment.set_auto_remind.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            runtime.execute('sign.installment.set_auto_remind', input, {
              actor,
              orgId,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            }),
          ),
        ),
        send_reminder: os.sign.installment.send_reminder.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            runtime.execute('sign.installment.send_reminder', input, {
              actor,
              orgId,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            }),
          ),
        ),
      },
      acceptance: {
        draft_summary: os.sign.acceptance.draft_summary.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            draftProjectAcceptanceSummary({
              ai: signAcceptanceCoworker,
              runtime,
              orgId,
              actor,
              projectId: input.projectId,
              ...(input.language ? { language: input.language } : {}),
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      diff: {
        compare: os.sign.diff.compare.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            compareSignPdfVersions({
              ai: signDiffCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      drafter: {
        proposeClauses: os.sign.drafter.proposeClauses.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            proposeSignContractDraftClauses({
              ai: signDrafterCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        renderPdf: os.sign.drafter.renderPdf.handler(signQuery('sign.drafter.render_pdf')),
        renderFollowupPdf: os.sign.drafter.renderFollowupPdf.handler(signQuery('sign.drafter.render_followup_pdf')),
        proposeFollowup: os.sign.drafter.proposeFollowup.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            proposeSignFollowupDraft({
              ai: signDrafterCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        prefillFromBrief: os.sign.drafter.prefillFromBrief.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            prefillSignStarterFromBrief({
              ai: signDrafterCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      template: {
        starterCatalog: os.sign.template.starterCatalog.handler(({ context }) =>
          inSign(context, async (orgId) => {
            if (!(await runtime.appOn(orgId, 'sign', { fresh: true }))) {
              throw new DomainError('MODULE_OFF', 404, 'Mô-đun Ký kết đang tắt cho tổ chức này');
            }
            return [...STARTER_TEMPLATE_CATALOG];
          }),
        ),
        installStarter: os.sign.template.installStarter.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            if (!(await runtime.appOn(orgId, 'sign', { fresh: true }))) {
              throw new DomainError('MODULE_OFF', 404, 'Mô-đun Ký kết đang tắt cho tổ chức này');
            }
            const org = await runtime.query<{
              name: string;
              role: string;
              taxCode: string | null;
              address: string | null;
              members?: Array<{ userId: string; displayName: string | null; role: string }>;
            }>('kernel.org.get', {}, { actor, orgId });

            // Explicitly enforce SIGN_WRITERS (owner/admin/member, matching sign.template.create)
            // before any blob upload, file ingestion, or template write.
            if (org.role !== 'owner' && org.role !== 'admin' && org.role !== 'member') {
              throw new DomainError('SIGN_FORBIDDEN', 403, 'Chỉ thành viên có quyền ghi mới cài đặt được mẫu hợp đồng');
            }
            if (!store) {
              throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Chưa cấu hình kho lưu trữ tệp cho mẫu hợp đồng');
            }

            const callerMember = org.members?.find((m) => m.userId === actor.userId);
            const ownerMember = org.members?.find((m) => m.role === 'owner');
            const orgRepresentative = callerMember?.displayName ?? ownerMember?.displayName ?? null;

            const baseVars = buildDeterministicStarterVariables({
              kind: input.kind,
              orgName: org.name,
              orgTaxCode: org.taxCode,
              orgAddress: org.address,
              orgRepresentative,
            });

            const cleanOpt = (value: string | null | undefined, maxLen: number): string | null => {
              if (value === null || value === undefined) return null;
              const cleaned = neutralizeContractInputText(value).slice(0, maxLen);
              return cleaned.length > 0 ? cleaned : null;
            };

            const partyAInput = input.variables?.partyA;
            const partyBInput = input.variables?.partyB;
            const rawClauses = input.customClauses ?? input.variables?.customClauses ?? [];
            const sanitizedCustomClauses = rawClauses
              .map((c) => ({
                heading: neutralizeContractInputText(c.heading).slice(0, 200),
                body: neutralizeContractInputText(c.body).slice(0, 3000),
                proposedByAi: Boolean(c.proposedByAi),
              }))
              .filter((c) => c.heading.length > 0 && c.body.length > 0);

            const cleanPartyAName = partyAInput?.name ? neutralizeContractInputText(partyAInput.name).slice(0, 200) : '';
            const cleanPartyBName = partyBInput?.name
              ? neutralizeContractInputText(partyBInput.name).slice(0, 200)
              : input.recipientName
                ? neutralizeContractInputText(input.recipientName).slice(0, 200)
                : '';
            const cleanScope = input.variables?.scopeSummary
              ? neutralizeContractInputText(input.variables.scopeSummary).slice(0, 3000)
              : '';

            const mergedVars = {
              ...baseVars,
              contractNumber:
                input.variables?.contractNumber !== undefined
                  ? cleanOpt(input.variables.contractNumber, 80)
                  : baseVars.contractNumber,
              partyA: {
                ...baseVars.partyA,
                ...(cleanPartyAName ? { name: cleanPartyAName } : {}),
                ...(partyAInput?.taxCode !== undefined ? { taxCode: cleanOpt(partyAInput.taxCode, 32) } : {}),
                ...(partyAInput?.address !== undefined ? { address: cleanOpt(partyAInput.address, 300) } : {}),
                ...(partyAInput?.representative !== undefined
                  ? { representative: cleanOpt(partyAInput.representative, 160) }
                  : {}),
                ...(partyAInput?.roleTitle !== undefined ? { roleTitle: cleanOpt(partyAInput.roleTitle, 120) } : {}),
              },
              partyB: {
                ...baseVars.partyB,
                ...(cleanPartyBName ? { name: cleanPartyBName } : {}),
                ...(partyBInput?.taxCode !== undefined ? { taxCode: cleanOpt(partyBInput.taxCode, 32) } : {}),
                ...(partyBInput?.address !== undefined ? { address: cleanOpt(partyBInput.address, 300) } : {}),
                ...(partyBInput?.representative !== undefined
                  ? { representative: cleanOpt(partyBInput.representative, 160) }
                  : {}),
                ...(partyBInput?.roleTitle !== undefined ? { roleTitle: cleanOpt(partyBInput.roleTitle, 120) } : {}),
              },
              scopeSummary: cleanScope || baseVars.scopeSummary,
              contractValue:
                input.variables?.contractValue !== undefined ? input.variables.contractValue : baseVars.contractValue,
              currency: input.variables?.currency ?? baseVars.currency,
              effectiveDate: input.variables?.effectiveDate ?? baseVars.effectiveDate,
              expiryDate: input.variables?.expiryDate !== undefined ? input.variables.expiryDate : baseVars.expiryDate,
              customClauses: sanitizedCustomClauses,
            };

            const meta = STARTER_CONTRACT_TEMPLATES[input.kind];
            const catalogEntry = STARTER_TEMPLATE_CATALOG.find((item) => item.kind === input.kind);
            const rendered = renderStarterContractPdf(mergedVars);
            const templateTitle =
              (input.title ? neutralizeContractInputText(input.title).slice(0, 300) : '') || rendered.title || meta.labelVi;

            const storageKey = fileKey(orgId, rendered.sha256);
            // Per-org daily upload cap (#7263): admit before writing the rendered starter PDF blob.
            await runtime.execute(
              'kernel.file.upload.admit',
              { sizeBytes: rendered.bytes.byteLength, sha256: rendered.sha256 },
              { actor, orgId },
            );
            const generation = await putFile(store, storageKey, rendered.bytes, 'application/pdf', rendered.sha256);
            const ingested = await runtime.execute<{ fileId: string }>(
              'kernel.file.ingest',
              {
                filename: rendered.filename,
                contentType: 'application/pdf',
                sizeBytes: rendered.bytes.byteLength,
                sha256: rendered.sha256,
                storageKey,
                generation,
                source: 'sign_document',
              },
              { actor, orgId },
            );

            const created = await runtime.execute<{
              templateId: string;
              status: string;
              inspectStatus: string;
              version: number;
            }>(
              'sign.template.create',
              {
                title: templateTitle,
                description: catalogEntry?.descriptionVi ?? meta.labelVi,
                routingMode: 'parallel',
                sourceFileId: ingested.fileId,
                copyRolesAndFields: false,
                status: 'draft',
              },
              { actor, orgId },
            );

            const rolesRes = await runtime.execute<{
              templateId: string;
              version: number;
              roles: Array<{ id: string; roleKey: string }>;
            }>(
              'sign.template.roles_set',
              {
                templateId: created.templateId,
                routingMode: 'parallel',
                roles: [
                  {
                    roleKey: 'r1',
                    signerRole: 'signer',
                    roleLabel: meta.partyARoleVi,
                    routingOrder: 1,
                    deliveryMode: 'link',
                    requireEmailOtp: false,
                  },
                  {
                    roleKey: 'r2',
                    signerRole: 'signer',
                    roleLabel: meta.partyBRoleVi,
                    routingOrder: 2,
                    deliveryMode: 'link',
                    requireEmailOtp: false,
                  },
                ],
              },
              { actor, orgId },
            );

            const fieldsRes = await runtime.execute<{
              templateId: string;
              fieldCount: number;
              version: number;
            }>(
              'sign.template.fields_set',
              {
                templateId: created.templateId,
                fields: rendered.preplacedFields.map((f) => ({
                  roleKey: f.roleKey,
                  docIndex: 1,
                  fieldType: f.fieldType,
                  pageNumber: f.pageNumber,
                  xNorm: f.xNorm,
                  yNorm: f.yNorm,
                  wNorm: f.wNorm,
                  hNorm: f.hNorm,
                  label: f.label,
                  required: f.required,
                  ...(f.fontSizePt !== undefined ? { fontSizePt: f.fontSizePt } : {}),
                })),
              },
              { actor, orgId },
            );

            let envelopeId: string | undefined;
            if (input.createDraftEnvelope) {
              const partyASignerName = mergedVars.partyA.representative?.trim() || mergedVars.partyA.name;
              const partyBSignerName =
                input.recipientName?.trim() || mergedVars.partyB.representative?.trim() || mergedVars.partyB.name;
              const instantiated = await runtime.execute<{
                envelopeId: string;
                status: 'draft' | 'sent';
                version: number;
              }>(
                'sign.template.instantiate',
                {
                  templateId: created.templateId,
                  title: templateTitle,
                  sourceKind: 'standalone',
                  autoSend: false,
                  recipients: [
                    {
                      roleKey: 'r1',
                      name: partyASignerName.slice(0, 200),
                      deliveryMode: 'link',
                      requireEmailOtp: false,
                    },
                    {
                      roleKey: 'r2',
                      name: partyBSignerName.slice(0, 200),
                      ...(input.recipientEmail ? { email: input.recipientEmail } : {}),
                      deliveryMode: 'link',
                      requireEmailOtp: false,
                    },
                  ],
                },
                { actor, orgId },
              );
              envelopeId = instantiated.envelopeId;
            }

            return {
              templateId: created.templateId,
              sourceFileId: ingested.fileId,
              version: fieldsRes.version,
              rolesCount: rolesRes.roles.length,
              fieldsCount: fieldsRes.fieldCount,
              pageCount: rendered.pageCount,
              ...(envelopeId ? { envelopeId } : {}),
            };
          }),
        ),
        list: os.sign.template.list.handler(signQuery('sign.template.list')),
        get: os.sign.template.get.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            type SignTemplateDetail = z.infer<typeof zSignTemplateDetail>;
            const detail = await runtime.query<SignTemplateDetail>('sign.template.get', input, { actor, orgId });
            return {
              ...detail,
              template: {
                ...detail.template,
                pageDimensions: Array.isArray(detail.template.pageDimensions) ? detail.template.pageDimensions : null,
              },
            };
          }),
        ),
        create: os.sign.template.create.handler(signCommand('sign.template.create')),
        update: os.sign.template.update.handler(signCommand('sign.template.update')),
        shared_summary_set: os.sign.template.shared_summary_set.handler(signCommand('sign.template.shared_summary_set')),
        roles_set: os.sign.template.roles_set.handler(signCommand('sign.template.roles_set')),
        fields_set: os.sign.template.fields_set.handler(signCommand('sign.template.fields_set')),
        archive: os.sign.template.archive.handler(signCommand('sign.template.archive')),
        approvers_set: os.sign.template.approvers_set.handler(signNoIdempotencyCommand('sign.template.approvers_set')),
        instantiate: os.sign.template.instantiate.handler(signNoIdempotencyCommand('sign.template.instantiate')),
        prefill: os.sign.template.prefill.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            prefillSignTemplateVariables({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        direct_link_set: os.sign.template.direct_link_set.handler(signNoIdempotencyCommand('sign.template.direct_link_set')),
        direct_link_rotate: os.sign.template.direct_link_rotate.handler(signNoIdempotencyCommand('sign.template.direct_link_rotate')),
        suggest_fields: os.sign.template.suggest_fields.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            suggestSignTemplateFields({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        document: {
          add: os.sign.template.document.add.handler(signCommand('sign.template.document.add')),
          remove: os.sign.template.document.remove.handler(signCommand('sign.template.document.remove')),
          reorder: os.sign.template.document.reorder.handler(signCommand('sign.template.document.reorder')),
        },
      },
      ca: {
        settings: os.sign.ca.settings.handler(({ context }) =>
          inSign(context, (orgId, actor) => runtime.query<SignCaSettingsResult>('sign.ca.settings', {}, { actor, orgId })),
        ),
        save_connection: os.sign.ca.save_connection.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới cấu hình được chữ ký số');
            assertSignCaProviderAllowed(input.provider);
            const certRef = input.certRef?.trim() || (input.provider === 'sandbox' ? 'sandbox-default' : `${input.provider}-default`);
            if (input.provider === 'sandbox') {
              return runtime.execute<SignCaConnectionRecord>(
                'sign.ca.connection.save',
                {
                  provider: 'sandbox',
                  label: input.label,
                  certRef,
                  status: input.status,
                  keyId: 'sandbox-local',
                  secretEnvelope: 'sandbox-offline',
                },
                { actor, orgId },
              );
            }
            if (input.status === 'disabled') {
              return runtime.execute<SignCaConnectionRecord>(
                'sign.ca.connection.save',
                {
                  provider: input.provider,
                  label: input.label,
                  certRef,
                  status: 'disabled',
                  keyId: 'disabled',
                  secretEnvelope: 'disabled',
                },
                { actor, orgId },
              );
            }
            if (!input.credentials || input.credentials.provider !== input.provider) {
              throw new DomainError('SIGN_CA_CREDENTIALS_REQUIRED', 422, 'Provider credentials matching the selected CA are required');
            }
            if (!channels?.broker) {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Credential broker is not configured');
            }
            const lookup = await runtime.query<{ id: string | null }>(
              'sign.ca.connection.lookup_id',
              { provider: input.provider },
              { actor, orgId },
            );
            const targetId = lookup.id ?? randomUUID();
            const { provider: _providerTag, ...credentialFields } = input.credentials;
            const sealed = channels.broker.seal(JSON.stringify(credentialFields), {
              orgId,
              provider: `sign_ca:${input.provider}`,
              externalAccountId: targetId,
            });
            return runtime.execute<SignCaConnectionRecord>(
              'sign.ca.connection.save',
              {
                id: targetId,
                provider: input.provider,
                label: input.label,
                certRef,
                status: input.status,
                keyId: sealed.keyId,
                secretEnvelope: sealed.envelope.toString('base64'),
              },
              { actor, orgId },
            );
          }),
        ),
        disable_connection: os.sign.ca.disable_connection.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới tắt được kết nối chữ ký số');
            return runtime.execute<SignCaConnectionRecord>('sign.ca.connection.disable', input, { actor, orgId });
          }),
        ),
        test_connection: os.sign.ca.test_connection.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối chữ ký số');
            const settings = await runtime.query<SignCaSettingsResult>('sign.ca.settings', {}, { actor, orgId });
            const conn = settings.connections.find((c) => c.id === input.connectionId);
            if (!conn) {
              throw new DomainError('SIGN_CA_CONNECTION_NOT_FOUND', 404, 'CA connection not found');
            }
            assertSignCaProviderAllowed(conn.provider);
            if (conn.provider !== 'sandbox') {
              throw new DomainError(
                'SIGN_CA_PROVIDER_NOT_READY',
                503,
                'Live CA connection checks run through the background worker once #62 is enabled',
              );
            }
            const state = await createSandboxCaAdapter().adapter.testConnection(SANDBOX_CA_SECRET);
            return runtime.execute<SignCaConnectionRecord>(
              'sign.ca.connection.record_test',
              { connectionId: conn.id, state },
              { actor, orgId },
            );
          }),
        ),
        list_requests: os.sign.ca.list_requests.handler(signQuery('sign.ca.requests.by_envelope')),
        initiate_request: os.sign.ca.initiate_request.handler(signCommand('sign.ca.request.initiate')),
      },
      obligation: {
        get: os.sign.obligation.get.handler(signQuery('sign.obligation.get')),
        renewals_list: os.sign.obligation.renewals_list.handler(signQuery('sign.obligation.renewals_list')),
        renewal_brief: os.sign.obligation.renewal_brief.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            getSignRenewalBrief({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        extract: os.sign.obligation.extract.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            proposeEnvelopeObligations({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              envelopeId: input.envelopeId,
              ...(input.pages ? { pages: input.pages } : {}),
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        upsert: os.sign.obligation.upsert.handler(signCommand('sign.obligation.upsert')),
        dismiss_proposal: os.sign.obligation.dismiss_proposal.handler(signCommand('sign.obligation.dismiss_proposal')),
        complete_item: os.sign.obligation.complete_item.handler(signCommand('sign.obligation.complete_item')),
      },
      member_signature: {
        list: os.sign.member_signature.list.handler(signQuery('sign.member_signature.list')),
        upsert: os.sign.member_signature.upsert.handler(signCommand('sign.member_signature.upsert')),
        delete: os.sign.member_signature.delete.handler(signCommand('sign.member_signature.delete')),
        check_kit: os.sign.member_signature.check_kit.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            checkSignSignatureKit({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      stamp: {
        list: os.sign.stamp.list.handler(signQuery('sign.stamp.list')),
        create: os.sign.stamp.create.handler(signCommand('sign.stamp.create')),
        archive: os.sign.stamp.archive.handler(signCommand('sign.stamp.archive')),
      },
      vault: {
        search: os.sign.vault.search.handler(signQuery('sign.vault.search')),
        portfolio_summary: os.sign.vault.portfolio_summary.handler(signQuery('sign.vault.portfolio_summary')),
        ask: os.sign.vault.ask.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            askSignVault({
              ai: signVaultCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      webhook: {
        list: os.sign.webhook.list.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được webhook ký kết');
            const listed = await runtime.query<SignWebhookListResult>('sign.webhook.list', input, { actor, orgId });
            return {
              ...listed,
              brokerAvailable: Boolean(channels?.broker) && channels?.broker.id !== 'none',
            };
          }),
        ),
        deliveries: os.sign.webhook.deliveries.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được lịch sử gửi webhook ký kết');
            return runtime.query<SignWebhookDeliveriesResult>('sign.webhook.deliveries', input, { actor, orgId });
          }),
        ),
        create: os.sign.webhook.create.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới tạo được webhook ký kết');
            const broker = channels?.broker;
            if (!broker || broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            }
            await assertWakeHostPublic(input.url, channels?.wakeResolve);
            const webhookId = randomUUID();
            const made = makeSignWebhookSecret(broker, orgId, webhookId);
            const webhook = await runtime.execute<SignWebhookRecord>(
              'sign.webhook.create',
              {
                id: webhookId,
                url: input.url,
                events: input.events,
                enabled: input.enabled,
                keyId: made.credential.keyId,
                secretEnvelope: made.credential.secretEnvelope,
                secretHint: made.credential.secretHint,
              },
              { actor, orgId },
            );
            return {
              webhook,
              secret: webhook.secretHint === made.credential.secretHint ? made.secret : null,
            };
          }),
        ),
        update: os.sign.webhook.update.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới cập nhật được webhook ký kết');
            await assertWakeHostPublic(input.url, channels?.wakeResolve);
            const { idempotencyKey, ...rest } = input;
            return runtime.execute<SignWebhookRecord>(
              'sign.webhook.update',
              rest,
              { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) },
            );
          }),
        ),
        rotate_secret: os.sign.webhook.rotate_secret.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xoay được khóa bí mật webhook ký kết');
            const broker = channels?.broker;
            if (!broker || broker.id === 'none') {
              throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
            }
            const made = makeSignWebhookSecret(broker, orgId, input.webhookId);
            const webhook = await runtime.execute<SignWebhookRecord>(
              'sign.webhook.rotate_secret',
              {
                webhookId: input.webhookId,
                keyId: made.credential.keyId,
                secretEnvelope: made.credential.secretEnvelope,
                secretHint: made.credential.secretHint,
              },
              { actor, orgId },
            );
            return {
              webhook,
              secret: webhook.secretHint === made.credential.secretHint ? made.secret : null,
            };
          }),
        ),
        delete: os.sign.webhook.delete.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xóa được webhook ký kết');
            const { idempotencyKey, ...rest } = input;
            return runtime.execute<SignWebhookDeleteResult>(
              'sign.webhook.delete',
              rest,
              { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) },
            );
          }),
        ),
        ping: os.sign.webhook.ping.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới gửi thử được webhook ký kết');
            const { idempotencyKey, ...rest } = input;
            return runtime.execute<SignWebhookPingResult>(
              'sign.webhook.ping',
              rest,
              { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) },
            );
          }),
        ),
      },
      playbook: {
        rules_list: os.sign.playbook.rules_list.handler(signQuery('sign.playbook.rules_list')),
        rule_upsert: os.sign.playbook.rule_upsert.handler(signCommand('sign.playbook.rule_upsert')),
        rule_delete: os.sign.playbook.rule_delete.handler(signCommand('sign.playbook.rule_delete')),
        seed_defaults: os.sign.playbook.seed_defaults.handler(signCommand('sign.playbook.seed_defaults')),
        get: os.sign.playbook.get.handler(signQuery('sign.playbook.get')),
        evaluate: os.sign.playbook.evaluate.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            evaluateEnvelopePlaybook({
              ai: signPlaybookCoworker,
              runtime,
              orgId,
              actor,
              envelopeId: input.envelopeId,
              useAi: input.useAi,
              ...(input.pages ? { pages: input.pages } : {}),
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
              meter: 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
        override_finding: os.sign.playbook.override_finding.handler(signCommand('sign.playbook.override_finding')),
      },
      kyc: {
        list: os.sign.kyc.list.handler(signQuery('sign.kyc.list')),
        run_deterministic: os.sign.kyc.run_deterministic.handler(signCommand('sign.kyc.run_deterministic')),
        analyze: os.sign.kyc.analyze.handler(({ context, input }) =>
          inSign(context, (orgId, actor) => {
            const nonEmptyPages = input.attachmentPages?.filter((p) => p.text.trim().length > 0);
            return proposeEnvelopeKycCheck({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              envelopeId: input.envelopeId,
              fieldId: input.fieldId,
              ...(input.expectedEntityName !== undefined ? { expectedEntityName: input.expectedEntityName } : {}),
              ...(input.expectedTaxCode !== undefined ? { expectedTaxCode: input.expectedTaxCode } : {}),
              ...(input.expectedSignerName !== undefined ? { expectedSignerName: input.expectedSignerName } : {}),
              ...(nonEmptyPages && nonEmptyPages.length > 0 ? { attachmentPages: nonEmptyPages } : {}),
              inspectAttachmentPages: async (source) =>
                source.storedTextPreview && source.storedTextPreview.trim().length > 0
                  ? [{ page: 1, text: source.storedTextPreview }]
                  : [],
              ...(store ? { store } : {}),
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            });
          }),
        ),
        confirm: os.sign.kyc.confirm.handler(signCommand('sign.kyc.confirm')),
      },
      api_keys: {
        list: os.sign.api_keys.list.handler(({ context }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được khóa API eSign');
            return runtime.query<SignApiKeyListResult>('sign.api_key.list', {}, { actor, orgId });
          }),
        ),
        create: os.sign.api_keys.create.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới tạo được khóa API eSign');
            const secret = `ludy_sk_${randomBytes(32).toString('base64url')}`;
            const keyPrefix = secret.slice(0, 16);
            const keySha256 = sha256Hex(secret);
            const apiKey = await runtime.execute<SignApiKeyRecord>(
              'sign.api_key.create',
              {
                name: input.name,
                keyPrefix,
                keySha256,
                scopes: input.scopes,
                expiresAt: input.expiresAt ?? null,
              },
              { actor, orgId },
            );
            return { apiKey, secret };
          }),
        ),
        revoke: os.sign.api_keys.revoke.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới thu hồi được khóa API eSign');
            return runtime.execute<SignApiKeyRecord>('sign.api_key.revoke', input, {
              actor,
              orgId,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            });
          }),
        ),
      },
      depositProfile: {
        get: os.sign.depositProfile.get.handler(signQuery('sign.deposit_profile.get')),
        upsert: os.sign.depositProfile.upsert.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới cấu hình được tài khoản VietQR ký kết');
            const { vietqrPngBase64, ...rest } = input;
            if (vietqrPngBase64 !== undefined) {
              const validated = validateSignaturePngBase64(vietqrPngBase64);
              if (!store) {
                throw new DomainError('SIGN_DEPOSIT_QR_FILE_INVALID', 503, 'Chưa cấu hình kho lưu trữ tệp cho ảnh VietQR');
              }
              const bytes = new Uint8Array(Buffer.from(validated.base64, 'base64'));
              const sha256 = sha256Hex(bytes);
              const storageKey = fileKey(orgId, sha256);
              // Per-org daily upload cap (#7263): admit before writing the VietQR PNG blob.
              await runtime.execute(
                'kernel.file.upload.admit',
                { sizeBytes: bytes.byteLength, sha256 },
                { actor, orgId },
              );
              const generation = await putFile(store, storageKey, bytes, 'image/png', sha256);
              const ingested = await runtime.execute<{ fileId: string }>(
                'kernel.file.ingest',
                {
                  filename: 'vietqr.png',
                  contentType: 'image/png',
                  sizeBytes: bytes.byteLength,
                  sha256,
                  storageKey,
                  generation,
                  source: 'sign_deposit_qr',
                },
                { actor, orgId },
              );
              return runtime.execute<SignDepositProfileContract>(
                'sign.deposit_profile.upsert',
                { ...rest, vietqrFileId: ingested.fileId },
                { actor, orgId },
              );
            }
            return runtime.execute<SignDepositProfileContract>('sign.deposit_profile.upsert', rest, { actor, orgId });
          }),
        ),
        clear: os.sign.depositProfile.clear.handler(signNoIdempotencyCommand('sign.deposit_profile.clear')),
      },
      branding: {
        get: os.sign.branding.get.handler(({ context }) =>
          inSign(context, (orgId, actor) => runtime.query('sign.branding.get', {}, { actor, orgId })),
        ),
        save: os.sign.branding.save.handler(signCommand('sign.branding.save')),
        reset: os.sign.branding.reset.handler(signCommand('sign.branding.reset')),
      },
      folder: {
        list: os.sign.folder.list.handler(({ context }) =>
          inSign(context, (orgId, actor) => runtime.query('sign.folder.list', {}, { actor, orgId })),
        ),
        create: os.sign.folder.create.handler(signCommand('sign.folder.create')),
        rename: os.sign.folder.rename.handler(signCommand('sign.folder.rename')),
        delete: os.sign.folder.delete.handler(signCommand('sign.folder.delete')),
      },
      clause_snippet: {
        list: os.sign.clause_snippet.list.handler(signQuery('sign.clause_snippet.list')),
        upsert: os.sign.clause_snippet.upsert.handler(signCommand('sign.clause_snippet.upsert')),
        delete: os.sign.clause_snippet.delete.handler(signCommand('sign.clause_snippet.delete')),
        seed_defaults: os.sign.clause_snippet.seed_defaults.handler(signCommand('sign.clause_snippet.seed_defaults')),
      },
      reminderSettings: {
        get: os.sign.reminderSettings.get.handler(({ context }) =>
          inSign(context, (orgId, actor) => runtime.query('sign.reminder_settings.get', {}, { actor, orgId })),
        ),
        save: os.sign.reminderSettings.save.handler(signCommand('sign.reminder_settings.save')),
        reset: os.sign.reminderSettings.reset.handler(signCommand('sign.reminder_settings.reset')),
      },
      messagingSettings: {
        get: os.sign.messagingSettings.get.handler(({ context }) =>
          inSign(context, (orgId, actor) => runtime.query('sign.messaging_settings.get', {}, { actor, orgId })),
        ),
        save: os.sign.messagingSettings.save.handler(({ context, input }) =>
          inSign(context, async (orgId, actor) => {
            await requireOwnerOrAdmin(context, 'Chỉ chủ sở hữu hoặc quản trị viên mới thay đổi được cấu hình Zalo ZNS / SMS');
            if (input.smsWebhookUrl) {
              await assertWakeHostPublic(input.smsWebhookUrl, channels?.wakeResolve);
            }
            const { smsWebhookSecret, idempotencyKey, ...rest } = input;
            let sealedPatch: {
              smsCredentialKeyId?: string;
              smsCredentialEnvelopeBase64?: string;
              smsCredentialHint?: string;
            } = {};
            if (smsWebhookSecret) {
              const broker = channels?.broker;
              if (!broker || broker.id === 'none') {
                throw new DomainError(
                  'BROKER_NOT_CONFIGURED',
                  503,
                  'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
                );
              }
              const sealed = sealSignSmsWebhookSecret(broker, orgId, smsWebhookSecret);
              sealedPatch = {
                smsCredentialKeyId: sealed.keyId,
                smsCredentialEnvelopeBase64: sealed.envelopeBase64,
                smsCredentialHint: sealed.hint,
              };
            }
            return runtime.execute(
              'sign.messaging_settings.save',
              {
                ...rest,
                ...sealedPatch,
              },
              { actor, orgId, ...(idempotencyKey ? { idempotencyKey } : {}) },
            );
          }),
        ),
      },
      messaging: {
        push_notice: os.sign.messaging.push_notice.handler(signCommand('sign.envelope.push_notice')),
      },
      deposit: {
        set: os.sign.deposit.set.handler(signNoIdempotencyCommand('sign.envelope.deposit.set')),
        clear: os.sign.deposit.clear.handler(signNoIdempotencyCommand('sign.envelope.deposit.clear')),
      },
      dossier: {
        readiness: os.sign.dossier.readiness.handler(signQuery('sign.dossier.readiness')),
        ai_readiness: os.sign.dossier.ai_readiness.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            analyzeSignAuditReadiness({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      comment: {
        list: os.sign.comment.list.handler(signQuery('sign.comment.list')),
        reply: os.sign.comment.reply.handler(signCommand('sign.comment.reply')),
        resolve: os.sign.comment.resolve.handler(signCommand('sign.comment.resolve')),
        draft_reply: os.sign.comment.draft_reply.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            draftSignCommentReply({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      bulk: {
        create: os.sign.bulk.create.handler(signCommand('sign.bulk.create')),
        cancel: os.sign.bulk.cancel.handler(signCommand('sign.bulk.cancel')),
        retry_failed: os.sign.bulk.retry_failed.handler(signCommand('sign.bulk.retry_failed')),
        mint_link: os.sign.bulk.mint_link.handler(signNoIdempotencyCommand('sign.bulk.mint_link')),
        list: os.sign.bulk.list.handler(signQuery('sign.bulk.list')),
        get: os.sign.bulk.get.handler(signQuery('sign.bulk.get')),
        check_list: os.sign.bulk.check_list.handler(({ context, input }) =>
          inSign(context, (orgId, actor) =>
            checkSignBulkList({
              ai: signCoworker,
              runtime,
              orgId,
              actor,
              input,
              meter: aiMeter ? aiMeter(actor) : 'runtime',
              ...(aiPrice ? { meterOptions: { price: aiPrice } } : {}),
            }),
          ),
        ),
      },
      analytics: {
        summary: os.sign.analytics.summary.handler(signQuery('sign.analytics.summary')),
      },
      driveImport: {
        start: os.sign.driveImport.start.handler(({ context, input }) =>
          inSign(context, (orgId, actor) => {
            if (context.user.extension) {
              throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
            }
            return handleSignDriveImportStart({ runtime, store, orgId, actor, fileId: input.fileId });
          }),
        ),
        status: os.sign.driveImport.status.handler(({ context, input }) =>
          inSign(context, (orgId, actor) => {
            if (context.user.extension) {
              throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
            }
            return handleSignDriveImportStatus({ runtime, store, orgId, actor, jobId: input.jobId });
          }),
        ),
      },
    },
    analytics: {
      overview: {
        get: os.analytics.overview.get.handler(analyticsNoIdempotencyCommand('analytics.overview.get')),
        series: os.analytics.overview.series.handler(analyticsQuery('analytics.overview.series')),
      },
      source: {
        list: os.analytics.source.list.handler(analyticsNoIdempotencyCommand('analytics.source.list')),
        create: os.analytics.source.create.handler(analyticsCommand('analytics.source.create')),
      },
      metric: {
        importCsv: os.analytics.metric.importCsv.handler(analyticsCommand('analytics.metric.import_csv')),
      },
      bigquery: {
        usage: os.analytics.bigquery.usage.handler(({ context, input }) =>
          inAnalytics(context, (orgId, actor) => runtime.execute('analytics.bigquery.usage', input, { actor, orgId })),
        ),
        budgetSet: os.analytics.bigquery.budgetSet.handler(({ context, input }) =>
          inAnalytics(context, (orgId, actor) => {
            const { idempotencyKey, ...rest } = input;
            return runtime.execute('analytics.bigquery.budget.set', rest, {
              actor,
              orgId,
              ...(idempotencyKey ? { idempotencyKey } : {}),
            });
          }),
        ),
        query: os.analytics.bigquery.query.handler(({ context, input }) =>
          inAnalytics(context, (orgId, actor) =>
            executeBigQueryLiveQuery({
              runtime,
              client: channels?.analyticsBigQueryClient ?? unconfiguredBigQueryClient,
              orgId,
              actor,
              input,
            }),
          ),
        ),
      },
    },
    messenger: {
      channelList: os.messenger.channelList.handler(messengerQuery('messenger.channel.list')),
      channelGet: os.messenger.channelGet.handler(messengerQuery('messenger.channel.get')),
      channelCreate: os.messenger.channelCreate.handler(messengerCommand('messenger.channel.create')),
      channelUpdate: os.messenger.channelUpdate.handler(messengerCommand('messenger.channel.update')),
      channelArchive: os.messenger.channelArchive.handler(messengerCommand('messenger.channel.archive')),
      dmOpen: os.messenger.dmOpen.handler(messengerCommand('messenger.dm.open')),
      memberList: os.messenger.memberList.handler(messengerQuery('messenger.member.list')),
      memberAdd: os.messenger.memberAdd.handler(messengerCommand('messenger.member.add')),
      memberRemove: os.messenger.memberRemove.handler(messengerCommand('messenger.member.remove')),
      messageList: os.messenger.messageList.handler(messengerQuery('messenger.message.list')),
      messageGet: os.messenger.messageGet.handler(messengerQuery('messenger.message.get')),
      messageSend: os.messenger.messageSend.handler(({ context, input }) =>
        inMessenger(context, async (orgId, actor) => {
          const { idempotencyKey, ...rest } = input;
          const result = await runtime.execute<MessengerMessageSendResult>('messenger.message.send', rest, {
            actor,
            orgId,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
          if (!result.deduplicated && result.vyDispatch.status === 'queued') {
            const vyDispatch = await dispatchMessengerVyMention({
              runtime,
              orgId,
              actor,
              channelId: result.message.channelId,
              parentMessageId: result.message.parentMessageId,
              triggerMessageId: result.message.id,
              body: result.message.body,
              aiEnabled,
              responder: channels?.messengerVyResponder ?? null,
              budget: messengerVyBudget,
            });
            return { ...result, vyDispatch };
          }
          return result;
        }),
      ),
      messageEdit: os.messenger.messageEdit.handler(messengerCommand('messenger.message.edit')),
      messageDelete: os.messenger.messageDelete.handler(messengerCommand('messenger.message.delete')),
      reactionToggle: os.messenger.reactionToggle.handler(messengerCommand('messenger.reaction.toggle')),
      readMark: os.messenger.readMark.handler(messengerCommand('messenger.read.mark')),
    },
  });

  return new RPCHandler(router, { plugins: [new ResponseHeadersPlugin()] });
}
