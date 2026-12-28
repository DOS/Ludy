// The composition root (plan Decision 12, ADR-0030). createKernel takes the configuration and one adapter per port
// and starts the server roles; it builds no adapter itself. main.ts wires the open-source defaults from
// configuration (defaultAdapters); a Ludy Cloud entrypoint wires its own adapters into the same factory.
import { hostname } from 'node:os';
import pg from 'pg';
import { serve } from '@hono/node-server';
import type { Server } from 'node:http';
import { configureUploadTimeouts } from './upload-timeouts.ts';
import type { HashAnchorProvider } from '@ludy/sign';
import { resolveHashAnchorProviderFromConfig, setSignHashAnchorProvider } from './sign-anchor.ts';
import { memberMeter } from './ai-meter.ts';
import { createMeetingsBriefWriter, createMeetingsSummaryWriter, summaryModelPort, type ModelPort } from './member-vy-ports.ts';
import { calendarHolidayOverridesFor, calendarLayerProviders, managedCalendarEventsFor } from './calendar-layers.ts';
import {
  AdsAutopilotNoteWriter,
  AdsCampaignWriter,
  AdsCreativeWriter,
  ConversationWriter,
  DyBundleWriter,
  EmailReplyOptOutWriter,
  EmailWriter,
  InboxReader,
  InvoiceExtractor,
  NOOP_AGENT_PROVISIONING_PORT,
  NOOP_EXTERNAL_AGENT_CHAT_PORT,
  SchedulingReader,
  SignAiReader,
  SocialWriter,
  TodayWriter,
  WeeklyWriter,
  createAgentProvisioningHttpClient,
  createFlowAiWriter,
  createProjectTriageThreadAi,
  createVyRoutineWriter,
  generateMessengerVyReplyText,
  createExternalAgentConnectorsHttpClient,
  createExternalAgentHttpClient,
  NOOP_EXTERNAL_AGENT_CONNECTORS_PORT,
  type AgentProvisioningPort,
  type ExternalAgentChatPort,
  type ExternalAgentConnectorsPort,
  type FlowAiRunner,
  type InvoiceReader,
  type VyRoutineWriter,
} from '@ludy/agent';
import {
  BlueskyPublisher,
  TELEGRAM_HOOK_KEY_INFO,
  TelegramConversations,
  TelegramPublisher,
  DiscordPublisher,
  MastodonPublisher,
  WordPressPublisher,
  FacebookPageConnector,
  FacebookPagePublisher,
  InstagramConnector,
  InstagramPublisher,
  SandboxPublisher,
  LinkedInConnector,
  LinkedInPageConnector,
  LinkedInPagePublisher,
  TikTokConnector,
  TikTokPublisher,
  TikTokRefresher,
  YouTubeConnector,
  YouTubePublisher,
  YouTubeRefresher,
  GoogleBusinessConnector,
  CalDavAdapter,
  GoogleCalendarAdapter,
  MicrosoftCalendarAdapter,
  type CalendarAdapter,
  GoogleBusinessPublisher,
  GoogleBusinessRefresher,
  LinkedInPublisher,
  XConnector,
  XPublisher,
  XRefresher,
  PinterestConnector,
  PinterestPublisher,
  PinterestRefresher,
  ThreadsConnector,
  ThreadsPublisher,
  ThreadsRefresher,
  ZaloOaConnector,
  ZaloOaPublisher,
  ZaloOaRefresher,
  Graph,
  TikTokShopConversations,
  WhatsAppConversations,
  CHANNEL_OPTIONS_CALL_TIMEOUT_MS,
  OAuthHubClient as BaseOAuthHubClient,
  OAuthHubRefresher,
  SocialOAuthHubConnector,
  isOAuthHubAdsProvider,
  isOAuthHubSocialProvider,
  meetingPlatformAdapters,
  withOAuthHubPublisher,
  type OAuthHubSocialProviderId,
  type ConversationAdapter,
  type OAuthConnector,
  type Publisher,
  type Refresher,
  createGhnShippingAdapter,
  createGhtkShippingAdapter,
  createViettelPostShippingAdapter,
} from '@ludy/channel';
import { createExtractClient } from '@ludy/extract-contract';
import { MEETING_PLATFORM_VIDEO_MAX_BYTES, type ModuleManifest } from '@ludy/kernel-contract';
import { assertRlsEnforced, assertSystemContextAccess, createDb, createPool, singleCell, type CellResolver, type Db } from '@ludy/db';
import {
  SELF_HOST_BILLING_SNAPSHOT,
  TaxLookupLimiter,
  buildKernelCommands,
  createEntitlementsReader,
  kernelManifest,
  kernelQueries,
  offTaxLookupProvider,
  setMeetingPlatformVideoImport,
  setMessageIdDomain,
  type EntitlementsReader,
  type OverviewContribution,
  type PartyTaxLookupOptions,
  type TaxLookupProvider,
} from '@ludy/kernel';
import {
  DomainError,
  LocalDiskStore,
  egressFetch,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  type BlobStore,
  readVerified,
  type CommandDef,
  type CredentialBroker,
  type QueryDef,
  type RuntimeOptions,
  type SessionStatusSource,
} from '@ludy/kernel-runtime';
import { financeAgentPrograms, financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import { socialAgentPrograms, socialCommands, socialManifest, socialOverviewContributions, socialQueries } from '@ludy/mod-social';
import { crmAgentPrograms, crmCommands, crmManifest, crmQueries } from '@ludy/mod-crm';
import { hrCommands, hrManifest, hrQueries } from '@ludy/mod-hr';
import { notesCommands, notesManifest, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsManifest, projectsQueries, setProjectsGithubAppInfo, setProjectsGithubBrokerAvailable } from '@ludy/mod-projects';
import { createBitbucketClient, createGithubClient, createGitlabClient } from '@ludy/github';
import { createBitbucketTransport, createGitlabTransport, githubTransport } from './github-transport.ts';
import { adsBusy, adsCommands, adsManifest, adsQueries } from '@ludy/mod-ads';
import { analyticsCommands, analyticsManifest, analyticsQueries } from '@ludy/mod-analytics';
import { messengerCommands, messengerManifest, messengerQueries, setMessengerWebhookBrokerAvailable } from '@ludy/mod-messenger';
import { mailCommands, mailManifest, mailQueries } from '@ludy/mod-mail';
import { buildEmailCommands, configureEmail, emailManifest, emailQueries, setEmailWebhookBrokerAvailable } from '@ludy/mod-email';
import { meetingsBusy, meetingsCommands, meetingsManifest, meetingsQueries, setBotEnabled, setBotRtmsEnabled, setMeetingVideoImport, setSummaryEnabled, setTranscribeBroker, setTranscribeEnabled, setTranslationTargets } from '@ludy/mod-meetings';
import {
  setSignCaBrokerAvailable,
  setSignLiveCaEnabled,
  setSignWebhookBrokerAvailable,
  signAiCommands,
  signAiQueries,
  buildSignCommands,
  signManifest,
  signQueries,
} from '@ludy/mod-sign';
import { GoogleAdsConnector, GoogleWriteConnector, LinkedInAdsConnector, MetaAdsConnector, MetaWriteConnector, OAuthHubClient, OAuthHubConnector, TikTokAdsConnector, TikTokWriteConnector, XAdsConnector, XAdsRefresher, XWriteConnector, XWriteRefresher, adActivators, adLaunchWriters, adManagers, adPausers, adPlatforms, adRevokers, adStateReaders, type AdActivator, type AdManager, type AdPauser, type AdPlatform, type AdRevoker, type AdStateReader, type LaunchWriter, type LaunchWritersOptions, type OAuthHubAdapterOption, type OAuthHubProviderId } from '@ludy/ad-platform';
import { createMisaEInvoiceProvider, createSandboxEInvoiceProvider, misaBlockers, type EInvoiceProvider } from '@ludy/einvoice';
import { misaTransport } from './einvoice-transport.ts';
import { createAmisClient, type AmisCallbackKey, type AmisClient, type AmisTransport } from '@ludy/misa-amis';
import { amisTransport } from './misa-amis-transport.ts';
import { probeAmisTransport } from './integration-probe.ts';
import { createSandboxMarketplaceProvider, isMarketplaceAdapter, sandboxMarketplaceStockWriter, type MarketplaceProvider, type MarketplaceStockWriter } from '@ludy/mod-finance';
import { LAZADA_HOSTS, lazadaCaller, lazadaMarketplace } from './marketplace-lazada.ts';
import { lazadaFinance } from './marketplace-lazada-finance.ts';
import { withLazadaIncome, withShopeeIncome } from './marketplace-income-leg.ts';
import { withLazadaAuthorize } from './marketplace-lazada-authorize.ts';
import { isMarketplacePushAdapter } from './marketplace-push.ts';
import { createAuthenticator, type Authenticate } from './auth.ts';
import {
  ENTITLEMENT_CACHE_MAX,
  createHttpBillingAdapter,
  normalizeCanonicalOrgId,
  type BillingSnapshot,
  type BillingSnapshotResult,
} from './billing-http.ts';
import { startBillingInvalidateListener } from './billing-invalidate.ts';
import { AVAILABLE_MODULES, appUrl, assertExportKey, assertSplitRoles, extractConcurrency, isLocalUrl, usageLimits, zaloMediaHostsOf, type Config, type ModuleId } from './config.ts';
import { resolveContextTokenKey } from './context-token-key.ts';
import { registerRuntimeExtractClient } from './hr-id-ocr.ts';
import { createCredentialBroker, noCredentialBroker } from './credentials.ts';
import { mediaAudioExtractorFor } from './meetings-extract.ts';
import { mediaMeasurerFor } from './meetings-measure.ts';
import { createMeetingHubCreator, type MeetingHubCreator } from './meetings-hub-provider.ts';
import { rebindExports as rebindOrgExports } from './export-rebind.ts';
import { numberReseedCommand, runRestoreReport } from './restore-report.ts';
import { exportSealer } from './export-seal.ts';
import { webhookTarget, type WebhookTarget } from './alert.ts';
import type { SecurityThresholds } from './security-signals.ts';
import { orgPurgeCommand, runOrgPurge } from './org-purge.ts';
import { replayShreds, runMeetingsRetention, sweepMeetingMedia } from './meetings-retention.ts';
import { countTelegramWebhookRekeyLeft, rekeyTelegramWebhooks as runTelegramWebhookRekey } from './conversations-worker.ts';
import { runUserDisable } from './user-disable.ts';
import { ConcurrencyLimiter, Semaphore } from './concurrency.ts';
import { createOauthServer } from './oauth-server.ts';
import { createHttpApp, type StreamDeps } from './http.ts';
import { mergeAppPreviousCutover, resolveMetaPreviousPolicies } from './meta-previous-signatures.ts';
import {
  LudyMailGmailConnector,
  LudyMailImapSmtpConnector,
  LudyMailOutlookConnector,
  LudyMailSandboxConnector,
  createDnsRecordReader,
  createMailboxProvisioningAdapter,
  type MailboxProvisioningAdapter,
} from '@ludy/mail';
import type { MailAiTriageFn, MailProvidersBundle } from './mail-worker.ts';
import { createMailAiPort } from './mail-ai.ts';
import { createLogProvider, createMailer, messageIdDomain, type MailProvider } from './mail.ts';
import { MAIL_TEMPLATES } from './mail-templates.ts';
import { createSessionRevoker, createSessionStatusSource, type SessionRevoker } from './sessions.ts';
import { createArchiveStore, createBlobStore } from './storage.ts';
import type { SocialDrafter } from './rpc.ts';
import { StreamHub, createDbTicketStore, createPgNotificationSource } from './stream.ts';
import { createPexels } from './stock-photos.ts';
import { createMediaUrls } from './media-urls.ts';
import { createTaxCodeLookup } from './tax-lookup.ts';
import { bindPartyTaxLookupAdapter, createGuardedCassoTaxLookupProvider } from './tax-lookup-casso.ts';
import { createPortalSync } from './portal-sync.ts';
import { createTaxPortalClient, testPortalAllowed } from './tax-portal.ts';
import { setInboundAuthservId } from './inbound.ts';
import { assertUnsubscribeKeySeparation, parseUnsubscribeKeyRing, setUnsubscribeKeyRing } from './email-unsubscribe-tokens.ts';
import { startWorker, workerApplicationName } from './worker.ts';
import { configureOpsAlerts, flushOpsAlerts } from './ops-alert.ts';
import { createZoomRtmsDoorbell } from './zoom-rtms-doorbell.ts';
import { endBotSession, ringBotSession } from './zoom-rtms-bot.ts';

// How long a stop waits for the queued operational alerts to post (#1993).
const STOP_FLUSH_MS = 5_000;
import { createPushSender, loadVapidKeys } from './web-push.ts';
import type { NativePushOutcome, NativePushPayload, NativePushSender, NativePushTarget } from './native-push.ts';
export type { NativePushOutcome, NativePushPayload, NativePushSender, NativePushTarget };
import { WORKER_LAG_EXIT_MS, WORKER_LAG_SUSTAIN_MS, startLagWatchdog } from './back-pressure.ts';
import { allowlistedFetch, bankFeedHostedProviders, bankFeedProviders, type BankFeedProvider } from '@ludy/bank-feed';
import {
  TINGEE_COLLECTION_PRODUCTION_HOST,
  TINGEE_COLLECTION_UAT_HOST,
  tingeePaymentCollection,
  type PaymentCollectionProvider,
} from '@ludy/payment-collection';
import {
  TINGEE_DISBURSEMENT_HOSTS,
  TINGEE_DISBURSEMENT_UAT_HOST,
  createSandboxDisbursementProvider,
  createTingeeDisbursementProvider,
  type PaymentDisbursementProvider,
} from '@ludy/payment-disbursement';
import { hostBoundFetch } from './marketplace-adapter-kit.ts';
import { LAZADA_TOKEN_HOSTS, LazadaRefresher } from './marketplace-lazada-token.ts';
import { partnerAppRefresher, resolvePartnerSecret, withPartnerApp, type PartnerApp } from './marketplace-partner-app.ts';
import { SHOPEE_HOSTS, shopeeCaller } from './marketplace-shopee.ts';
import { shopeeAuthorizeUrl, shopeePartnerAuthorizeUrl, withShopeeAuthorize } from './marketplace-shopee-authorize.ts';
import { shopeeFinance } from './marketplace-shopee-finance.ts';
import { shopeeMarketplace } from './marketplace-shopee-orders.ts';
import { SHOPEE_TOKEN_HOSTS, ShopeeRefresher } from './marketplace-shopee-token.ts';
import { TIKTOK_TOKEN_HOSTS, TiktokRefresher } from './marketplace-tiktok-token.ts';
import { TIKTOK_HOSTS, tiktokCaller } from './marketplace-tiktok.ts';
import { tiktokMarketplace } from './marketplace-tiktok-orders.ts';
import { withTiktokAuthorize } from './marketplace-tiktok-authorize.ts';
import { createLazadaStockWriter } from './marketplace-lazada-stock.ts';
import { createShopeeStockWriter } from './marketplace-shopee-stock.ts';
import { withPartnerAppStockWriter } from './marketplace-stock-http.ts';
import { createTiktokStockWriter } from './marketplace-tiktok-stock.ts';

// Identity (ADR-0027, ADR-0028): who the caller is and whether their session still holds. When
// sessions.liveCheckForR3 is true, the authenticator must set confirmLive on each user, or every R3 command fails
// closed with 503.
export interface IdentityPort {
  // Checked in the transaction of every user request; never "no check" in a server.
  readonly sessions: SessionStatusSource;
  // The API's request authenticator, bound to the API role's database.
  authenticator(db: Db): Authenticate;
  // Upstream sign-out after a Ludy-side revoke; null keeps revocation in Ludy only.
  readonly revoker: SessionRevoker | null;
}

export type { CredentialBroker } from '@ludy/kernel-runtime';
export { noCredentialBroker } from './credentials.ts';

// A connector to an outside system (e-invoice issuing, banks). The core ships none; Ludy Cloud adds its own.
export interface Connector {
  readonly id: string;
}

// Which module entitlements an org holds (plan Decision 10). Self-host grants every module.
// The contract the per-org app gate relies on (ADR-0053): answer the keys the org holds, `full` for every app, and [] for an org with no plan,
// which holds no app but kernel. Throw (or time out, 3 seconds) only when the service itself is unavailable: the runtime then fails open to the
// last answer it had for the org, `full` when it has none, so a failing port must never be how an org is told it holds nothing. The runtime
// caches an answer for a minute per org and asks once at a time per org; the function should be cheap and safe to call often.
export type { BillingSnapshot, BillingSnapshotResult };

export interface Billing {
  entitlements(orgId: string): Promise<readonly string[]>;
  snapshot?(orgId: string): Promise<BillingSnapshotResult>;
  invalidate?(orgId: string): void;
}

export interface KernelAdapters {
  identity: IdentityPort;
  // The AI invoice reader; null runs without AI (e-invoice XML still works, PDF and images do not).
  ai: InvoiceReader | null;
  // Drafts Social posts (Social plan S7) through the same endpoint; null runs without AI drafting.
  writer?: (Pick<SocialWriter, 'draft' | 'rewrite'> & Partial<Pick<SocialWriter, 'hashtags' | 'describeImage' | 'ideas' | 'summary' | 'triageListening' | 'suggestLabels' | 'analyzeInboxBottlenecks' | 'mineFaqSuggestions' | 'mineCommentRuleSuggestions' | 'draftLandingPage' | 'draftLandingCatalogCopy' | 'draftLandingFlashCopy' | 'draftCampaignQrCopy' | 'draftMarketingCampaignKit' | 'summarizeMarketingCampaignRoi' | 'analyzeAdsConversionHealth' | 'draftAdsAutopilotCampaign' | 'analyzeAdsOptimization' | 'draftPromoCopy' | 'draftTestimonialQuote' | 'suggestLandingTestimonials' | 'draftWorkshopPromo'>>) | null;
  // Drafts and rewrites Email campaigns, drip sequences, signup form copy, dynamic segment filters, and sequence funnel summaries (Email plan E9, #546, #8770, #8944, #8946, #10762); null runs without AI drafting.
  emailWriter?: (Pick<EmailWriter, 'draft' | 'rewrite'> & Partial<Pick<EmailWriter, 'draftSequence' | 'suggestSignupFormCopy' | 'draftSegmentFilter' | 'summarizeCampaign' | 'rephraseSendTimeExplanation' | 'summarizeSequenceFunnel' | 'recommendJourneys' | 'draftJourneyStepCopy'>>) | null;
  // Reads the days and times a client's message asks for (#1440) through the same endpoint; null: suggestions give
  // the next free slots only.
  scheduler?: Pick<SchedulingReader, 'read'> | null;
  // Dy's event-driven pre-staged action bundle writer (#9313) and 2-way rep mailbox extractor (#13111); null uses deterministic fallbacks with zero model calls.
  dyBundleWriter?: (Pick<DyBundleWriter, 'generate'> & Partial<Pick<DyBundleWriter, 'extractMailboxNextStep'>>) | null;
  // Uy's campaign reply opt-out classifier (#9834); null uses deterministic keyword detection only.
  emailReplyOptOutWriter?: Pick<EmailReplyOptOutWriter, 'classify'> | null;
  // Vy's reply drafts for the conversation core (CV8, #2310) and Dy's attachment summaries (#9833) through the same endpoint; null runs without AI.
  conversationWriter?: (Pick<ConversationWriter, 'draft'> & Partial<Pick<ConversationWriter, 'summarizeAttachment' | 'mineFaqSuggestions' | 'mineCommentRuleSuggestions'>>) | null;
  // Vy's daily brief on Home (#2383) through the same endpoint; null: Home shows the plain template.
  today?: Pick<TodayWriter, 'brief'> | null;
  // Vy's "Tuần này" on Home (#3257) through the same endpoint; null: Home shows the template built from the figures.
  weekly?: Pick<WeeklyWriter, 'weekly'> | null;
  // The AI coworker's campaign drafts for running ads (W1b, #2295) through the same endpoint; null: no draft is made and a request says so (AI_OFF).
  adsCampaignWriter?: Pick<AdsCampaignWriter, 'draft'> | null;
  // Uy's metered Vietnamese commentary for Uy Autopilot guardrail actions (#13209, Wave K4); null uses deterministic Vietnamese notes with zero model calls.
  adsAutopilotNoteWriter?: Pick<AdsAutopilotNoteWriter, 'comment'> | null;
  // Vy Routines Mode A metered Vietnamese synthesis writer (#13418, Refs #13366); null falls back deterministically with zero model calls.
  vyRoutineWriter?: (VyRoutineWriter & { triageMail?: MailAiTriageFn | undefined }) | null;
  // Ludy Flows zero-tool structured AI step runner (#13534, Refs #13365); null falls back deterministically with zero model calls.
  flowAiRunner?: FlowAiRunner | null;
  // Creative Asset Studio generator (Wave K2, #13207): generates visuals and 3 copy variants via AI; null falls back deterministically to branded templates.
  adsCreativeWriter?: Pick<AdsCreativeWriter, 'generate'> | null;
  // The Inbox's suggested intent and likely contacts (CV3, #2306) through the same endpoint; null: no suggestion, the inbox as it is.
  // The model behind the recorder's Vy summary of a meeting (#2580); the route is on only with MEETINGS_SUMMARY=on as well.
  summaryModel?: ModelPort | null;
  // Vy's eSign field placement, risky clause review, obligation extraction, playbook checks, and signer KYC attachment check (#3351, #3821, #4442, #4443); null runs manual signing without AI.
  signAi?:
    | (Pick<SignAiReader, 'proposeFields' | 'summarizeRiskClauses'> &
        Partial<
          Pick<
            SignAiReader,
            'summarizeVersionDiff'
            | 'proposeContractClauses'
            | 'extractObligations'
            | 'answerVaultQuestion'
            | 'checkPlaybook'
            | 'checkKycAttachment'
            | 'checkBulkList'
          >
        >)
    | null;
  inboxReader?: (Pick<InboxReader, 'intents' | 'rank' | 'rankCompanies'> & Partial<Pick<InboxReader, 'reminderWords' | 'followupWords' | 'meetingReminderWords' | 'overviewSentence' | 'monthCloseNote' | 'monthEndSummary' | 'taxCalendarBrief' | 'yearEndNote' | 'householdQttNote' | 'expenseVarianceNotes' | 'unusualEntriesNotes' | 'quarterSummaryNotes' | 'citEstimateNote' | 'openingInvoiceDraft' | 'advanceSettleProposal' | 'classifyIntakeDocument' | 'suggestExportTemplate' | 'draftLyAction' | 'cashForecastSentence' | 'budgetAlertSentence' | 'recurringSalesBrief' | 'vatLateSentence' | 'vatWorkingNote' | 'payrollMatchSentence' | 'signDepositMatchSentence' | 'marketplaceLineSentence' | 'marketplaceFeeNotes' | 'marketplaceProposalNote' | 'originalDifferenceNote' | 'marketplaceColumns' | 'supplierPayableLineSentence' | 'bankCandidatesLineSentence' | 'bankLineAccount' | 'misaCheckLineSentence' | 'misaAmisBlockerNotes' | 'stockSurplusNote' | 'stockCostingExplain' | 'stockTransferSuggest' | 'stockExpiryAlert' | 'marketplaceStockAnomaly' | 'einvoiceRateExplanation' | 'einvoiceReasonSuggestion' | 'stockMatch' | 'reorderText' | 'einvoiceDraft' | 'quoteLines' | 'chatOrderDraft' | 'crmFollowupWords' | 'retainerRenewalWords' | 'meetingBrief' | 'meetingResearch' | 'extractContactProfile' | 'projectWeeklyStatus' | 'projectCycleSummary' | 'roadmapDedupe' | 'roadmapChangelogDraft' | 'portalStatusDraft' | 'projectPortalFeedbackDigest' | 'projectPortalReplyDraft' | 'projectPortalDocReminderDraft' | 'projectEsignHandoffDraft' | 'projectClientDeliveryBrief' | 'meetingPortalUpdateDraft' | 'roadmapSignalMatch' | 'projectTriageAssist' | 'projectIssueTriageSuggest' | 'projectAutomationRuleDraft' | 'projectAutomationVySuggest' | 'projectWorkloadRebalanceAssist' | 'projectDeliveryInsights' | 'projectPortfolioExecutiveBrief' | 'projectOkrRiskBrief' | 'projectCashGapBrief' | 'projectRetainerAdvisor' | 'projectMarginAudit' | 'projectRetainerMonthEndBrief' | 'notesWikiSopAudit' | 'teamworkMobileDailyBrief' | 'projectHandoverClientSummary' | 'projectHandoverRetroDraft' | 'projectBulkTriageSuggest' | 'projectSopAdvisor' | 'projectExpenseCostAudit' | 'projectTimeBillingAudit' | 'projectChangeOrderDraft' | 'projectCrmKickoffPlan' | 'projectMessengerThreadActions' | 'payrollPrepare' | 'payrollFlag' | 'payrollExplain' | 'payrollDiffExplain' | 'laborCheck' | 'recruitingBrief' | 'attendanceAnomalies' | 'cvExtract' | 'hrProbationSummary' | 'hrRequestDraft' | 'hrPolicyQa' | 'hrAddendumCheck' | 'hrContractRenewalCheck' | 'hrOkrCheckinDraft' | 'shiftCoverageSuggest' | 'hrExecutiveDigest' | 'hrRaiseImpactSummary' | 'absenceCoverageSummary' | 'hrPayslipDeliverySummary' | 'hrSalaryAdvanceSummary' | 'hrCertificateComplianceSummary' | 'hrEmployeeDocumentChecklistSummary' | 'hrRecognitionDisciplineSummary' | 'hrApprovalTriage' | 'hrCandidateEmailDraft' | 'hrReviewDraft' | 'hrPitFinalizationSummary' | 'hrContractorPayoutCheck' | 'hrPreboardingReadiness' | 'hrShiftScheduleCheck' | 'hrTimesheetFreezeCheck' | 'hrPayrollVarianceDigest' | 'hrPayrollGlReconcileExplain' | 'hrPayrollPitAnnualExplain' | 'hrPayrollBhxhReconcileExplain' | 'hrOffboardingExplain' | 'hrContractConversionAudit' | 'hrSelfPayslipVarianceExplain' | 'hrPayrollCloseAudit' | 'hrTeamManagerCoverageAdvise' | 'hrStaffExpenseBrief' | 'hrCommissionBrief' | 'hrBudgetBrief' | 'hrGlobalPayrollBrief' | 'hrGuidedPayrollBrief' | 'hrJobPayChangeBrief' | 'hrPerformanceCompBrief' | 'hrLeaveCalendarBrief' | 'hrAttendanceWorkbenchBrief' | 'hrRecruitingPipelineBrief' | 'signAcceptanceDraft' | 'projectPortalCashCsatDraft' | 'projectPortalNotificationDraft' | 'projectWorkOrderBriefDraft' | 'projectWorkOrderSubmissionAudit' | 'projectCostControlAudit' | 'projectBoqAdvisor' | 'projectWarrantyAdvisor' | 'projectProofAdvisor' | 'projectSiteLogAdvisor' | 'projectSubcontractAdvisor' | 'projectMaterialReceiptAdvisor' | 'projectPunchHandoverAdvisor' | 'projectEquipmentAdvisor' | 'projectDrawingAdvisor' | 'projectImportAssist' | 'projectVoiceCapture'>>) | null;
  storage: BlobStore;
  // Outbound mail (member invites, issue #129); the default logs that nothing was sent.
  mail?: MailProvider;
  broker?: CredentialBroker;
  connectors?: readonly Connector[];
  billing?: Billing;
  // Open mobile native push sender (#4883); unset on self-host so native push stays disabled with no vendor SDKs or secrets.
  nativePush?: NativePushSender | null;
  // Pluggable enterprise tax-code lookup for parties (#4988, TC1); unset resolves from TAX_LOOKUP_PROVIDER (default off).
  partyTaxLookup?: PartyTaxLookupOptions | null;
  // External AI coworker chat port (#5682); defaults to NOOP_EXTERNAL_AGENT_CHAT_PORT when AGENT_GATEWAY_URL is unset.
  externalAgentChat?: ExternalAgentChatPort | null;
  // External AI agent connectors bridge port (#11756); defaults to NOOP_EXTERNAL_AGENT_CONNECTORS_PORT when AGENT_GATEWAY_URL is unset.
  externalAgentConnectors?: ExternalAgentConnectorsPort | null;
  // Org provisioning port (#7278): creates an org's default Vy at the agent gateway and ends it when the entitlement is disabled; defaults to NOOP_AGENT_PROVISIONING_PORT (no call) when AGENT_GATEWAY_URL is unset.
  agentProvisioning?: AgentProvisioningPort | null;
  // Post-seal eSign hash anchor provider (ADR-0069, #9230): defaults to NoopHashAnchorProvider ('none') when SIGN_HASH_ANCHOR_PROVIDER is unset.
  signHashAnchor?: HashAnchorProvider | null;
}

export type ResolvedAdapters = Required<KernelAdapters>;

export type ServerRole = 'api' | 'worker' | 'all';

export interface Kernel {
  readonly config: Config;
  // The modules this deployment registers (LUDY_MODULES; kernel always).
  readonly modules: readonly ModuleId[];
  readonly adapters: Readonly<ResolvedAdapters>;
  // Starts the role's servers and resolves to a function that stops them in reverse order.
  start(role: ServerRole): Promise<() => Promise<void>>;
  // After a restore into a new bucket: re-records each org's export with the restored object versions, as the worker
  // (issue #351, export-rebind.ts). Resolves to the exit code.
  rebindExports(orgIds: readonly string[]): Promise<number>;
  // The operator blocks (true) or unblocks a user account, as the worker (issue #985, user-disable.ts). Resolves to the
  // exit code.
  setUserStatus(disabled: boolean, argv: readonly string[]): Promise<number>;
  // The operator purges an offboarded org by its deletion map and closes it, as the worker (issue #1024,
  // org-purge.ts). Resolves to the exit code.
  purgeOrg(argv: readonly string[]): Promise<number>;
  // After a restore: what the WORM archive holds that the database lacks, and with --reseed the number series raised
  // above it, as the worker (issue #2007, restore-report.ts). Resolves to the exit code.
  restoreReport(argv: readonly string[]): Promise<number>;
  // After a restore (#2579): deletes again the meetings the shred references name, re-runs the retention and removes the objects that leaves; 0 or 1.
  shredReplay(): Promise<number>;
  // After a CREDENTIAL_KEY rotation (#3150 item 1): re-registers live Telegram webhooks under the current credential key; 0 or 1.
  rekeyTelegramWebhooks(): Promise<number>;
}

// No-op defaults for the optional ports: nothing can be bound, no connector is installed, every module is on.
export const selfHostBilling: Billing = {
  entitlements: async () => ['full'],
  snapshot: async () => ({ kind: 'self_host' }),
  invalidate: () => {},
};

// Wraps a Billing port for direct HTTP route callers (public sign links, v1 APIs, HR careers, bot exchange)
// that do not run through Runtime.entitlementsOf(): on outage, falls back to snapshot()'s stale last-known-good
// modules (and retains the last-known modules even past 24h to match Runtime's ADR-0053 behavior, never widening
// a restricted org to ['full']), or ['full'] on cold start, while Runtime itself keeps the raw throwing port.
export function failOpenHttpBilling(billing: Billing): Billing {
  const lastKnown = new Map<string, readonly string[]>();
  const remember = (key: string, modules: readonly string[]) => {
    if (!lastKnown.has(key) && lastKnown.size >= ENTITLEMENT_CACHE_MAX) {
      const oldest = lastKnown.keys().next().value;
      if (oldest !== undefined) lastKnown.delete(oldest);
    }
    lastKnown.set(key, modules);
  };
  const keyOf = (orgId: string) => normalizeCanonicalOrgId(orgId) ?? orgId;

  if (!billing.snapshot) {
    return {
      async entitlements(orgId: string): Promise<readonly string[]> {
        const key = keyOf(orgId);
        try {
          const modules = await billing.entitlements(orgId);
          remember(key, modules);
          return modules;
        } catch {
          return lastKnown.get(key) ?? ['full'];
        }
      },
      invalidate: (orgId: string) => {
        // Keep lastKnown as outage fallback (never widen a restricted org to ['full'] on post-invalidate outage).
        billing.invalidate?.(orgId);
      },
    };
  }
  const snapshotPort = billing.snapshot.bind(billing);
  return {
    async entitlements(orgId: string): Promise<readonly string[]> {
      const key = keyOf(orgId);
      const result = await snapshotPort(orgId);
      if (result.kind === 'fresh' || result.kind === 'stale') {
        remember(key, result.snapshot.modules);
        return result.snapshot.modules;
      }
      if (result.kind === 'unavailable') {
        return lastKnown.get(key) ?? ['full'];
      }
      return ['full'];
    },
    snapshot: snapshotPort,
    invalidate: (orgId: string) => {
      // Keep lastKnown as outage fallback (never widen a restricted org to ['full'] on post-invalidate outage).
      billing.invalidate?.(orgId);
    },
  };
}

const REQUIRED = ['identity', 'ai', 'storage'] as const;

export interface ModuleDefinitions {
  commands: CommandDef<any, any>[];
  queries: QueryDef<any, any>[];
}

// The figures each module adds to the multi-client home (#1261); a module without any is left out.
const OVERVIEW_CONTRIBUTIONS: Partial<Record<ModuleId, readonly OverviewContribution[]>> = { social: socialOverviewContributions };

// The overview contributions of the modules LUDY_MODULES enables, which kernel.org.overview runs in each org.
export function overviewContributions(config: Pick<Config, 'LUDY_MODULES'>): OverviewContribution[] {
  return config.LUDY_MODULES.flatMap((module) => OVERVIEW_CONTRIBUTIONS[module] ?? []);
}

// Transcription of meetings is on only with MEETINGS_TRANSCRIBE=on and a provider (#2578, M4b); the module works with it off.
export function transcribeEnabled(config: Pick<Config, 'MEETINGS_TRANSCRIBE' | 'TRANSCRIBE_BASE_URL' | 'TRANSCRIBE_MODEL'>): boolean {
  return config.MEETINGS_TRANSCRIBE === 'on' && Boolean(config.TRANSCRIBE_BASE_URL) && Boolean(config.TRANSCRIBE_MODEL);
}

// Reuse AI_API_KEY for transcription only when TRANSCRIBE_API_KEY is unset and both base URLs share the exact same origin (#7037).
export function resolveTranscribeApiKey(
  config: Pick<Config, 'TRANSCRIBE_API_KEY' | 'TRANSCRIBE_BASE_URL' | 'AI_API_KEY' | 'AI_BASE_URL'>,
): string | null {
  if (config.TRANSCRIBE_API_KEY) return config.TRANSCRIBE_API_KEY;
  if (!config.AI_API_KEY || !config.TRANSCRIBE_BASE_URL || !config.AI_BASE_URL) return null;
  try {
    const transcribeUrl = new URL(config.TRANSCRIBE_BASE_URL);
    const aiUrl = new URL(config.AI_BASE_URL);
    if (transcribeUrl.origin === 'null' || transcribeUrl.origin !== aiUrl.origin) return null;
    return config.AI_API_KEY;
  } catch {
    return null;
  }
}

// The meeting bot may be started only with MEETINGS_BOT=on (ADR-0052 L4b, #6080); off by default.
export function botEnabled(config: Pick<Config, 'MEETINGS_BOT'>): boolean {
  return config.MEETINGS_BOT === 'on';
}

// The recorder's Vy may summarize a meeting only with MEETINGS_SUMMARY=on (#2580, M6); the module works with it off.
export function summaryEnabled(config: Pick<Config, 'MEETINGS_SUMMARY'>): boolean {
  return config.MEETINGS_SUMMARY === 'on';
}

// The commands and queries of the modules LUDY_MODULES enables (plan Decision 12, ADR-0031). A module left out has
// none registered, so its commands answer COMMAND_NOT_FOUND, a ctx.query into it answers not_installed (with the
// absentModules buildRuntime passes), and the
// routes and jobs that ask Runtime.installed() are not registered either.
// `billing` answers the org's entitlements for kernel.org.apps (ADR-0053); self-host grants every module.
export function defaultPartyTaxLookupProvider(
  config: Pick<Config, 'TAX_LOOKUP_PROVIDER' | 'CASSO_CLIENT_ID' | 'CASSO_CLIENT_SECRET'>,
): TaxLookupProvider {
  if (config.TAX_LOOKUP_PROVIDER === 'casso' && config.CASSO_CLIENT_ID && config.CASSO_CLIENT_SECRET) {
    return createGuardedCassoTaxLookupProvider({ appId: config.CASSO_CLIENT_ID, appSecret: config.CASSO_CLIENT_SECRET });
  }
  return offTaxLookupProvider;
}

export function moduleDefinitions(
  config: Config,
  billing: Billing = selfHostBilling,
  homeLayoutReader?: EntitlementsReader,
): ModuleDefinitions {
  // Mail a module queues (the scheduled report, #704) gets the deployment's Message-ID domain too.
  setMessageIdDomain(messageIdDomain(config));
  setInboundAuthservId(config.INBOUND_AUTHSERV_ID);
  // Whether the recorder may start a transcription here (#2578, M4b): MEETINGS_TRANSCRIBE=on with a provider.
  setTranscribeEnabled(transcribeEnabled(config));
  // The worker takes a transcription job only with the credential key (a broker); without it the start is refused with its own code instead of queueing a job nobody works (#2863).
  setTranscribeBroker(Boolean(config.CREDENTIAL_KEY ?? config.CREDENTIAL_KEY_FILE));
  setSummaryEnabled(summaryEnabled(config));
  // The meeting bot (ADR-0052 L4b, #6080): meetings.bot.start refuses unless MEETINGS_BOT=on.
  setBotEnabled(botEnabled(config));
  // With the Zoom RTMS switch on, meetings.bot.start answers without a grant: the stream's own grant is made when an agent launches it (#7112).
  setBotRtmsEnabled(config.MEETINGS_BOT_ZOOM_RTMS === 'on');
  // The sending provider's SPF include and the default sender, for the Email module's sender domains (email plan 3.4, #540).
  configureEmail({
    spfInclude: config.MAIL_SPF_INCLUDE,
    deploymentFrom: config.SMTP_FROM,
    complaintsSupported:
      config.MAIL_PROVIDER === 'resend' ||
      config.MAIL_PROVIDER === 'ses' ||
      (config.MAIL_PROVIDER === 'postmark' &&
        (Boolean(config.POSTMARK_WEBHOOK_SECRET) ||
          Boolean(config.POSTMARK_WEBHOOK_BASIC_USER && config.POSTMARK_WEBHOOK_BASIC_PASS))),
    brandName: config.BRAND_NAME,
    defaultMonthlySendCap: config.EMAIL_DEFAULT_MONTHLY_SEND_CAP,
    requireVerifiedApiDomain: !isLocalUrl(config.PUBLIC_URL) || config.MAIL_PROVIDER !== 'smtp',
    mailProvider: config.MAIL_PROVIDER === 'smtp' && !config.SMTP_HOST ? 'log' : config.MAIL_PROVIDER,
    publicUrl: appUrl(config),
  });
  // The translation languages besides vi and en this deployment offers (#3186): none unless MEETINGS_TRANSLATION_LANGUAGES names them.
  setTranslationTargets(config.MEETINGS_TRANSLATION_LANGUAGES);
  // A platform's video-only recording can be imported only where crove-media can take its audio out (C2a, #3306): MEDIA_URL.
  setMeetingVideoImport(Boolean(config.MEDIA_URL));
  setMeetingPlatformVideoImport(config.MEDIA_URL ? Math.min(MEETING_PLATFORM_VIDEO_MAX_BYTES, config.MEDIA_MAX_INPUT_BYTES ?? Number.POSITIVE_INFINITY) : null);
  setSignLiveCaEnabled(config.SIGN_LIVE_CA_ENABLED === 'true');
  const hasCredentialKey = Boolean(config.CREDENTIAL_KEY ?? config.CREDENTIAL_KEY_FILE);
  setSignCaBrokerAvailable(hasCredentialKey);
  setSignWebhookBrokerAvailable(hasCredentialKey);
  setEmailWebhookBrokerAvailable(hasCredentialKey);
  setMessengerWebhookBrokerAvailable(hasCredentialKey);
  setProjectsGithubBrokerAvailable(hasCredentialKey);
  setProjectsGithubAppInfo({
    configured: Boolean(
      config.GITHUB_APP_ID &&
        config.GITHUB_APP_PRIVATE_KEY &&
        config.GITHUB_APP_CLIENT_ID &&
        config.GITHUB_APP_CLIENT_SECRET &&
        config.GITHUB_APP_WEBHOOK_SECRET,
    ),
    slug: config.GITHUB_APP_SLUG ?? null,
  });
  const billingSnapshotReader = billing.snapshot
    ? (orgId: string) => billing.snapshot!(orgId)
    : undefined;
  const billingSnapshot = billingSnapshotReader ?? SELF_HOST_BILLING_SNAPSHOT;
  const all: Record<ModuleId, () => ModuleDefinitions> = {
    kernel: () => {
      // Share one 60s ADR-0053 entitlement reader cache between homeLayoutGetQuery and homeLayoutSaveCommand.
      const homeLayoutEntitlementsReader =
        homeLayoutReader ?? createEntitlementsReader((orgId) => billing.entitlements(orgId));
      const calendarManagedEvents = managedCalendarEventsFor(config.LUDY_MODULES);
      return {
        commands: buildKernelCommands({
          orgCreateLimits: { perDay: config.ORG_CREATE_LIMIT_PER_DAY, total: config.ORG_CREATE_LIMIT_TOTAL },
          inboundRotateLimits: { perDay: config.INBOUND_ROTATE_LIMIT_PER_DAY, total: config.INBOUND_ROTATE_LIMIT_TOTAL },
          uploadBeginLimits: { perMinute: config.UPLOAD_BEGIN_LIMIT_PER_MINUTE },
          uploadBytesPerDay: String(config.ORG_LIMIT_UPLOAD_MB_PER_DAY * 1024 * 1024),
          inviteLimits: { perRecipientPerDay: config.INVITE_LIMIT_PER_RECIPIENT_PER_DAY },
          messageIdDomain: messageIdDomain(config),
          shippedModules: AVAILABLE_MODULES,
          appBusy: { meetings: meetingsBusy, ads: adsBusy },
          apps: {
            deployment: config.LUDY_MODULES,
            entitlements: homeLayoutEntitlementsReader,
            entitlementsReader: homeLayoutEntitlementsReader,
          },
          billingSnapshot,
          billingCommercial: Boolean(config.BILLING_ENTITLEMENTS_URL),
          youtubeOrgDailyBudget: config.CHANNEL_YOUTUBE_ORG_DAILY_BUDGET,
          publicOrigin: config.PUBLIC_URL,
          calendarManagedEvents,
        }),
        queries: kernelQueries({
          inboundDomain: config.INBOUND_DOMAIN ?? null,
          overview: overviewContributions(config),
          calendarLayers: calendarLayerProviders(config.LUDY_MODULES),
          ...(calendarHolidayOverridesFor(config.LUDY_MODULES) !== undefined
            ? { calendarHolidayOverrides: calendarHolidayOverridesFor(config.LUDY_MODULES) }
            : {}),
          calendarManagedEvents,
          apps: {
            shipped: AVAILABLE_MODULES,
            deployment: config.LUDY_MODULES,
            entitlements: homeLayoutEntitlementsReader,
            entitlementsReader: homeLayoutEntitlementsReader,
          },
          youtubeOrgDailyBudget: config.CHANNEL_YOUTUBE_ORG_DAILY_BUDGET,
          billingSnapshot,
          aiPriceCurrency: config.aiPriceCurrency,
        }),
      };
    },
    finance: () => ({ commands: financeCommands, queries: financeQueries }),
    social: () => ({ commands: socialCommands, queries: socialQueries }),
    ads: () => ({ commands: adsCommands, queries: adsQueries }),
    email: () => ({ commands: buildEmailCommands({ billingSnapshot: billingSnapshotReader }), queries: emailQueries }),
    crm: () => ({ commands: crmCommands, queries: crmQueries }),
    notes: () => ({ commands: notesCommands, queries: notesQueries }),
    meetings: () => ({ commands: meetingsCommands, queries: meetingsQueries }),
    projects: () => ({ commands: projectsCommands, queries: projectsQueries }),
    sign: () => ({ commands: [...buildSignCommands({ billingSnapshot: billingSnapshotReader }), ...signAiCommands], queries: [...signQueries, ...signAiQueries] }),
    hr: () => ({ commands: hrCommands, queries: hrQueries }),
    analytics: () => ({ commands: analyticsCommands, queries: [...analyticsQueries] }),
    messenger: () => ({ commands: messengerCommands, queries: [...messengerQueries] }),
    mail: () => ({ commands: mailCommands, queries: [...mailQueries] }),
  };
  const enabled = config.LUDY_MODULES.map((module) => all[module]());
  return { commands: enabled.flatMap((m) => m.commands), queries: enabled.flatMap((m) => m.queries) };
}

// The context token key from the config or its file (#1822), as a runtime option: none leaves the option out, so the
// runtime falls back to LUDY_CONTEXT_TOKEN_KEY in the environment.
function contextTokenKeyOption(config: Config): { contextTokenKey?: string } {
  const key = resolveContextTokenKey(config, { create: false });
  return key === undefined ? {} : { contextTokenKey: key };
}

// Fails the API's boot without a context token key, or with one the database does not hold (#1822): the database lets
// ludy_app enter a user's context only with a token signed by it, so every user request would fail. The database
// answers only whether a token's signature verifies.
async function assertContextTokenKey(runtime: ReturnType<typeof serverRuntime>): Promise<void> {
  if (!runtime.hasContextTokenKey) {
    throw new Error(
      'LUDY_CONTEXT_TOKEN_KEY (or LUDY_CONTEXT_TOKEN_KEY_FILE, which the migrate step creates) is required: the database lets the API enter a ' +
        "user's context only with a token signed by it (docs/runbooks/context-token-key.md)",
    );
  }
  if (!(await runtime.contextTokenKeyInstalled())) {
    throw new Error('LUDY_CONTEXT_TOKEN_KEY is not the key the database holds: run the migrate step with it first');
  }
}

// The manifests of the modules LUDY_MODULES enables (plan §5.2). The runtime checks every command's declared writes
// against their tables when the command registers (#1710), so P04 rests on the manifests' column classes.
const MODULE_MANIFESTS: Record<ModuleId, ModuleManifest> = {
  kernel: kernelManifest,
  finance: financeManifest,
  social: socialManifest,
  ads: adsManifest,
  email: emailManifest,
  crm: crmManifest,
  notes: notesManifest,
  meetings: meetingsManifest,
  projects: projectsManifest,
  sign: signManifest,
  hr: hrManifest,
  analytics: analyticsManifest,
  messenger: messengerManifest,
  mail: mailManifest,
};

export function moduleManifests(config: Pick<Config, 'LUDY_MODULES'>): ModuleManifest[] {
  return config.LUDY_MODULES.map((module) => MODULE_MANIFESTS[module]);
}

// The runtime of every server role, and the only place the server constructs one: the enabled modules' commands and
// queries, registered on a runtime given their manifests, so every declared write, and any command registered on it
// later (the org purge), is checked against them (P04, #1710). apps/kernel/test/invariant/command-writes.test.ts holds
// the server to both.
// The vault of the per-subject keys: HKDF-derived from the credential key and from CREDENTIAL_KEY_PREVIOUS the same way, so values sealed before a rotation still open.
function subjectVaultOf(config: Config): SubjectVault | null {
  const keys = createCredentialBroker(config).deriveKeys?.(SUBJECT_WRAP_INFO) ?? [];
  if (keys.length === 0) return null;
  const vault = new SubjectVault(keys);
  // The vault keeps its own copies: the derived buffers are wiped.
  for (const k of keys) k.key.fill(0);
  return vault;
}

// `billing` answers the org's entitlements to the per-org app gate (ADR-0053): the runtime is always given its function, so a caller cannot
// leave the gate without one (it would hold every app for every org); self-host's port grants `full`.
export function serverRuntime(
  cells: CellResolver,
  config: Config,
  options: Omit<RuntimeOptions, 'absentModules' | 'manifests' | 'entitlements'> & {
    billing?: Billing;
    homeLayoutEntitlementsReader?: EntitlementsReader;
    partyTaxLookup?: PartyTaxLookupOptions | null;
  },
): Runtime {
  const { billing, homeLayoutEntitlementsReader, partyTaxLookup, ...runtimeOptions } = options;
  // Modules this build ships that LUDY_MODULES leaves out (ADR-0031).
  const absentModules = AVAILABLE_MODULES.filter((module) => !config.LUDY_MODULES.includes(module));
  const runtime = new Runtime(cells, {
    // The key of the sensitive-read audit hash: derived from the credential key (environment or key file, never the database), none without one.
    readAuditKey: createCredentialBroker(config).derive?.('crove.audit.read.v1') ?? null,
    // The roots of ctx.keyedHash (#3113): derived from every credential key this deployment opens (newest first), never from the database; the per-purpose and per-org keys come from them inside
    // the runtime, and the key id lets a stored hash be told from one made after a rotation.
    keyedHashRoots: createCredentialBroker(config).deriveKeys?.('crove.keyed-hash.root.v1') ?? [],
    ...runtimeOptions,
    // ctx.query into one of them answers not_installed; any other unknown query is QUERY_NOT_FOUND.
    absentModules,
    // The per-org app gate asks the billing port which apps the org holds (ADR-0053). After the spread: no caller's option replaces it.
    entitlements: (orgId) => (billing ?? selfHostBilling).entitlements(orgId),
    // The subject keys (ADR-0017): wrap keys derived from every credential key this deployment opens, none without one.
    subjectVault: subjectVaultOf(config),
    // Every declared write must name a manifest table with that manifest's column classes (P04, #1710).
    manifests: moduleManifests(config).map((manifest) => manifest.tables),
  }).register(moduleDefinitions(config, billing, homeLayoutEntitlementsReader));
  // A command registry that does not fit together (a reviser naming no proposal command, two revisers for one
  // command) fails the boot (#216). Revisers of commands in modules this deployment leaves out are not checked.
  runtime.validate({ absentModules });
  if (partyTaxLookup) {
    bindPartyTaxLookupAdapter(runtime, partyTaxLookup);
  }
  return runtime;
}

type OAuthHubEnvConfig = Partial<
  Pick<
    Config,
    | 'CHANNEL_OAUTH_HUB_URL'
    | 'CHANNEL_OAUTH_HUB_API_KEY'
    | 'CHANNEL_OAUTH_HUB_PROVIDERS'
    | 'CHANNEL_OAUTH_HUB_APP_ID'
    | 'CHANNEL_OAUTH_HUB_APP_HEADER'
    | 'CHANNEL_META_GRAPH_VERSION'
    | 'CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN'
  >
>;

function buildOAuthHubHttpClient(config: OAuthHubEnvConfig): BaseOAuthHubClient | null {
  const baseUrl = config.CHANNEL_OAUTH_HUB_URL;
  const apiKey = config.CHANNEL_OAUTH_HUB_API_KEY;
  if (!baseUrl || !apiKey) return null;
  return new BaseOAuthHubClient({
    baseUrl,
    apiKey,
    ...(config.CHANNEL_OAUTH_HUB_APP_ID ? { appId: config.CHANNEL_OAUTH_HUB_APP_ID } : {}),
    ...(config.CHANNEL_OAUTH_HUB_APP_HEADER ? { appHeader: config.CHANNEL_OAUTH_HUB_APP_HEADER } : {}),
  });
}

// External OAuth hub configuration for Ads adapters (ADR-0025, #8077): returns null whenever the hub is unset or
// lists no Ads providers so standalone deployments keep direct OAuth unchanged.
export function oauthHubConfig(config: OAuthHubEnvConfig): OAuthHubAdapterOption | null {
  const baseUrl = config.CHANNEL_OAUTH_HUB_URL;
  const apiKey = config.CHANNEL_OAUTH_HUB_API_KEY;
  const providers: readonly OAuthHubProviderId[] = (config.CHANNEL_OAUTH_HUB_PROVIDERS ?? []).filter(isOAuthHubAdsProvider);
  if (!baseUrl || !apiKey || providers.length === 0) return null;
  const client = new OAuthHubClient({
    baseUrl,
    apiKey,
    ...(config.CHANNEL_OAUTH_HUB_APP_ID ? { appId: config.CHANNEL_OAUTH_HUB_APP_ID } : {}),
    ...(config.CHANNEL_OAUTH_HUB_APP_HEADER ? { appHeader: config.CHANNEL_OAUTH_HUB_APP_HEADER } : {}),
  });
  return {
    client,
    providers,
    ...(config.CHANNEL_META_GRAPH_VERSION ? { graphVersion: config.CHANNEL_META_GRAPH_VERSION } : {}),
    ...(config.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN ? { googleDeveloperToken: config.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN } : {}),
  };
}

// External OAuth hub configuration for Social channels (#9255).
export function oauthHubSocialConfig(
  config: OAuthHubEnvConfig,
): { client: BaseOAuthHubClient; providers: readonly OAuthHubSocialProviderId[]; graphVersion?: string } | null {
  const client = buildOAuthHubHttpClient(config);
  const providers: readonly OAuthHubSocialProviderId[] = (config.CHANNEL_OAUTH_HUB_PROVIDERS ?? []).filter(isOAuthHubSocialProvider);
  if (!client || providers.length === 0) return null;
  return {
    client,
    providers,
    ...(config.CHANNEL_META_GRAPH_VERSION ? { graphVersion: config.CHANNEL_META_GRAPH_VERSION } : {}),
  };
}

const DEFAULT_SOCIAL_HUB_HORIZON_SECONDS: Partial<Record<OAuthHubSocialProviderId, number>> = {
  youtube: 15 * 60,
  x: 30 * 60,
  tiktok: 2 * 3600,
  threads: 7 * 86_400,
};

function buildSocialHubTarget(provider: OAuthHubSocialProviderId, config: ChannelConfig): Publisher {
  switch (provider) {
    case 'facebook_page':
      return new FacebookPagePublisher({
        hubBacked: true,
        ...(config.CHANNEL_META_GRAPH_VERSION ? { graphVersion: config.CHANNEL_META_GRAPH_VERSION } : {}),
      });
    case 'instagram':
      return new InstagramPublisher({
        hubBacked: true,
        ...(config.CHANNEL_META_GRAPH_VERSION ? { graphVersion: config.CHANNEL_META_GRAPH_VERSION } : {}),
      });
    case 'zalo_oa':
      return new ZaloOaPublisher({ hubBacked: true, ...(config.BRAND_NAME ? { defaultAuthor: config.BRAND_NAME } : {}) });
    case 'threads':
      return new ThreadsPublisher();
    case 'linkedin':
      return new LinkedInPublisher({ analytics: config.CHANNEL_LINKEDIN_ANALYTICS === 'true' });
    case 'linkedin_page':
      return new LinkedInPagePublisher();
    case 'tiktok':
      return new TikTokPublisher({
        hubBacked: true,
        videoList: config.CHANNEL_TIKTOK_VIDEO_LIST === 'true',
        inbox: config.CHANNEL_TIKTOK_INBOX === 'true',
      });
    case 'youtube':
      return new YouTubePublisher({ hubBacked: true });
    case 'x':
      return new XPublisher({ hubBacked: true }, undefined, {}, { metrics: config.CHANNEL_X_METRICS === 'true' });
  }
}

// OAuth connectors of the providers this deployment has app credentials for (Social plan S6); a provider without
// them is not offered.
type ChannelConfig = Pick<Config, 'CHANNEL_SANDBOX' | 'CHANNEL_BLUESKY' | 'CHANNEL_TELEGRAM' | 'CHANNEL_MASTODON' | 'CHANNEL_DISCORD' | 'CHANNEL_WORDPRESS' | 'CHANNEL_THREADS_APP_ID' | 'CHANNEL_THREADS_APP_SECRET' | 'CHANNEL_LINKEDIN_CLIENT_ID' | 'CHANNEL_LINKEDIN_CLIENT_SECRET' | 'CHANNEL_GOOGLE_CLIENT_ID' | 'CHANNEL_GOOGLE_CLIENT_SECRET' | 'CHANNEL_GOOGLE_BUSINESS' | 'CHANNEL_TIKTOK_CLIENT_KEY' | 'CHANNEL_TIKTOK_CLIENT_SECRET' | 'CHANNEL_TIKTOK_VIDEO_LIST' | 'CHANNEL_TIKTOK_INBOX' | 'CHANNEL_X_CLIENT_ID' | 'CHANNEL_X_CLIENT_SECRET' | 'CHANNEL_PINTEREST_APP_ID' | 'CHANNEL_PINTEREST_APP_SECRET' | 'CHANNEL_META_APP_ID' | 'CHANNEL_META_APP_SECRET' | 'CHANNEL_META_ADS_APP_ID' | 'CHANNEL_META_ADS_APP_SECRET' | 'CHANNEL_META_ADS_WRITE_APP_ID' | 'CHANNEL_META_ADS_WRITE_APP_SECRET' | 'CHANNEL_META_GRAPH_VERSION' | 'CHANNEL_ZALO_APP_ID' | 'CHANNEL_ZALO_APP_SECRET' | 'MARKETPLACE_PROVIDERS'> &
  Partial<Pick<Config, 'MARKETPLACE_INCOME_PROVIDERS' | 'MARKETPLACE_LAZADA_APP_KEY' | 'MARKETPLACE_LAZADA_APP_SECRET' | 'MARKETPLACE_TIKTOK_APP_KEY' | 'MARKETPLACE_TIKTOK_APP_SECRET' | 'MARKETPLACE_TIKTOK_SERVICE_ID' | 'MARKETPLACE_SHOPEE_PARTNER_ID' | 'MARKETPLACE_SHOPEE_PARTNER_KEY' | 'CHANNEL_INSTAGRAM_APP_ID' | 'CHANNEL_INSTAGRAM_APP_SECRET' | 'CHANNEL_GOOGLE_ADS_CLIENT_ID' | 'CHANNEL_GOOGLE_ADS_CLIENT_SECRET' | 'CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID' | 'CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET' | 'CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN' | 'CHANNEL_LINKEDIN_ADS_CLIENT_ID' | 'CHANNEL_LINKEDIN_ADS_CLIENT_SECRET' | 'CHANNEL_TIKTOK_ADS_APP_ID' | 'CHANNEL_TIKTOK_ADS_APP_SECRET' | 'CHANNEL_TIKTOK_ADS_WRITE_APP_ID' | 'CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET' | 'CHANNEL_X_ADS_CLIENT_ID' | 'CHANNEL_X_ADS_CLIENT_SECRET' | 'CHANNEL_X_ADS_WRITE_CLIENT_ID' | 'CHANNEL_X_ADS_WRITE_CLIENT_SECRET' | 'CHANNEL_X_METRICS' | 'CHANNEL_LINKEDIN_ANALYTICS' | 'CHANNEL_LINKEDIN_ORGANIZATIONS' | 'CHANNEL_LINKEDIN_PAGE_CLIENT_ID' | 'CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET' | 'BRAND_NAME'>> &
  OAuthHubEnvConfig;
// The LinkedIn app, for Company Pages too once it has the Community Management API (#1077).
// The Company Pages app: its own when set (LinkedIn grants the Community Management API only to an app with no other
// product), the member app otherwise.
const linkedinPagesApp = (config: Pick<Config, 'CHANNEL_LINKEDIN_CLIENT_ID' | 'CHANNEL_LINKEDIN_CLIENT_SECRET'> & Partial<Pick<Config, 'CHANNEL_LINKEDIN_ORGANIZATIONS' | 'CHANNEL_LINKEDIN_PAGE_CLIENT_ID' | 'CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET'>>) => {
  if (config.CHANNEL_LINKEDIN_ORGANIZATIONS !== 'true') return null;
  if (config.CHANNEL_LINKEDIN_PAGE_CLIENT_ID && config.CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET) return { clientId: config.CHANNEL_LINKEDIN_PAGE_CLIENT_ID, clientSecret: config.CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET };
  return config.CHANNEL_LINKEDIN_CLIENT_ID && config.CHANNEL_LINKEDIN_CLIENT_SECRET ? { clientId: config.CHANNEL_LINKEDIN_CLIENT_ID, clientSecret: config.CHANNEL_LINKEDIN_CLIENT_SECRET } : null;
};
const xApp = (config: Pick<Config, 'CHANNEL_X_CLIENT_ID' | 'CHANNEL_X_CLIENT_SECRET'>) => (config.CHANNEL_X_CLIENT_ID && config.CHANNEL_X_CLIENT_SECRET ? { clientId: config.CHANNEL_X_CLIENT_ID, clientSecret: config.CHANNEL_X_CLIENT_SECRET } : null);
const pinterestApp = (config: Pick<Config, 'CHANNEL_PINTEREST_APP_ID' | 'CHANNEL_PINTEREST_APP_SECRET'>) =>
  config.CHANNEL_PINTEREST_APP_ID && config.CHANNEL_PINTEREST_APP_SECRET ? { appId: config.CHANNEL_PINTEREST_APP_ID, appSecret: config.CHANNEL_PINTEREST_APP_SECRET } : null;
const zaloApp = (config: Pick<Config, 'CHANNEL_ZALO_APP_ID' | 'CHANNEL_ZALO_APP_SECRET'>) => (config.CHANNEL_ZALO_APP_ID && config.CHANNEL_ZALO_APP_SECRET ? { appId: config.CHANNEL_ZALO_APP_ID, appSecret: config.CHANNEL_ZALO_APP_SECRET } : null);
// The Meta app of the WhatsApp product (#3131): its secret proves the Graph calls and checks the webhook. Unset: WhatsApp is not offered. The connect form is
// offered only with the verify token too (the webhook route needs both), so a number is never connected where no customer's message could arrive.
type WhatsAppConfig = Partial<Pick<Config, 'CHANNEL_WHATSAPP_APP_SECRET' | 'CHANNEL_META_GRAPH_VERSION'>>;
export const whatsappApp = (config: WhatsAppConfig) => (config.CHANNEL_WHATSAPP_APP_SECRET ? { appSecret: config.CHANNEL_WHATSAPP_APP_SECRET, graphVersion: config.CHANNEL_META_GRAPH_VERSION } : null);
type ConversationAdapterConfig = WhatsAppConfig &
  Partial<Pick<Config, 'MARKETPLACE_PROVIDERS' | 'MARKETPLACE_TIKTOK_APP_KEY' | 'MARKETPLACE_TIKTOK_APP_SECRET' | 'MARKETPLACE_TIKTOK_SERVICE_ID'>>;
// The conversation adapters of channels that never publish (so have no Publisher), by provider id: the worker sends their replies, polls history, and fetches their images.
export function channelConversationAdapters(config: ConversationAdapterConfig): Record<string, ConversationAdapter> {
  const adapters: Record<string, ConversationAdapter> = {};
  const whatsapp = whatsappApp(config);
  if (whatsapp) adapters.whatsapp = new WhatsAppConversations(new Graph(whatsapp.appSecret, whatsapp.graphVersion));
  // TikTok Shop buyer chat (#8186): reuses Ludy's TikTok Shop partner app authorization over open-api.tiktokglobalshop.com (bound via hostBoundFetch).
  if (config.MARKETPLACE_PROVIDERS?.split(',').some((id) => id.trim() === 'tiktok_shop')) {
    const partner = tiktokPartnerApp(config);
    adapters.tiktok_shop = new TikTokShopConversations({
      fetch: hostBoundFetch(TIKTOK_HOSTS),
      ...(partner
        ? {
            resolveSecret: (secret: string) => {
              const resolved = resolvePartnerSecret(secret, partner);
              return 'problem' in resolved ? null : resolved.secret;
            },
          }
        : {}),
    });
  }
  return adapters;
}

// The meeting platforms a deployment has (Meetings C1 to C4): the offline sandbox when the channel sandbox is on, Zoom only when the deployment has its own Zoom OAuth app, Teams only when it has its own
// Microsoft Entra app, and Google Meet only when it has a Google OAuth client for it (all off by default).
export function meetingPlatformsOf(config: Pick<Config, 'CHANNEL_SANDBOX' | 'ZOOM_OAUTH_CLIENT_ID' | 'ZOOM_OAUTH_CLIENT_SECRET' | 'TEAMS_OAUTH_CLIENT_ID' | 'TEAMS_OAUTH_CLIENT_SECRET' | 'MEETINGS_GOOGLE_CLIENT_ID' | 'MEETINGS_GOOGLE_CLIENT_SECRET' | 'MEETINGS_GOOGLE_PICKER_API_KEY' | 'MEETINGS_GOOGLE_PICKER_APP_ID'>) {
  return meetingPlatformAdapters({
    sandbox: config.CHANNEL_SANDBOX === 'true',
    ...(config.MEETINGS_GOOGLE_CLIENT_ID && config.MEETINGS_GOOGLE_CLIENT_SECRET ? { google: { clientId: config.MEETINGS_GOOGLE_CLIENT_ID, clientSecret: config.MEETINGS_GOOGLE_CLIENT_SECRET } } : {}),
    // The Picker route (#3174): the Google adapter also offers and reads a recording of a conference with no transcript, only where the operator set the Picker's key and app id.
    googleRecordings: Boolean(config.MEETINGS_GOOGLE_PICKER_API_KEY && config.MEETINGS_GOOGLE_PICKER_APP_ID && config.MEETINGS_GOOGLE_CLIENT_ID),
    ...(config.ZOOM_OAUTH_CLIENT_ID && config.ZOOM_OAUTH_CLIENT_SECRET ? { zoom: { clientId: config.ZOOM_OAUTH_CLIENT_ID, clientSecret: config.ZOOM_OAUTH_CLIENT_SECRET } } : {}),
    ...(config.TEAMS_OAUTH_CLIENT_ID && config.TEAMS_OAUTH_CLIENT_SECRET ? { teams: { clientId: config.TEAMS_OAUTH_CLIENT_ID, clientSecret: config.TEAMS_OAUTH_CLIENT_SECRET } } : {}),
  });
}

// The outside calendar providers this deployment has an OAuth app for (#2123), by OAuth provider id; one without
// credentials is not offered, and with none the connect buttons are hidden.
export function calendarAdapters(config: Pick<Config, 'CALENDAR_GOOGLE_CLIENT_ID' | 'CALENDAR_GOOGLE_CLIENT_SECRET' | 'CALENDAR_MICROSOFT_CLIENT_ID' | 'CALENDAR_MICROSOFT_CLIENT_SECRET' | 'CALENDAR_MICROSOFT_TENANT'>, sealing = false): Partial<Record<string, CalendarAdapter>> {
  const adapters: Partial<Record<string, CalendarAdapter>> = {};
  // CalDAV (C6d, #2126) needs no OAuth app, only a way to seal the member's app password, so it is offered whenever the deployment can. The server address is the member's, so every request goes through
  // the egress guard: public addresses only, https, the default port, no redirect followed, a deadline and a size cap (the adapter also enforces its own deadline per call, per busy read and per connect).
  if (sealing) adapters.caldav = new CalDavAdapter(egressFetch({ timeoutMs: 20_000, maxBytes: 4_000_000, overLimit: 'fail', httpsOnly: true, maxRedirects: 0 }));
  if (config.CALENDAR_GOOGLE_CLIENT_ID && config.CALENDAR_GOOGLE_CLIENT_SECRET) adapters.google_calendar = new GoogleCalendarAdapter({ clientId: config.CALENDAR_GOOGLE_CLIENT_ID, clientSecret: config.CALENDAR_GOOGLE_CLIENT_SECRET });
  if (config.CALENDAR_MICROSOFT_CLIENT_ID && config.CALENDAR_MICROSOFT_CLIENT_SECRET) {
    adapters.microsoft_calendar = new MicrosoftCalendarAdapter({ clientId: config.CALENDAR_MICROSOFT_CLIENT_ID, clientSecret: config.CALENDAR_MICROSOFT_CLIENT_SECRET, ...(config.CALENDAR_MICROSOFT_TENANT ? { tenant: config.CALENDAR_MICROSOFT_TENANT } : {}) });
  }
  return adapters;
}

// The ad platforms this deployment offers (ADR-0040): the offline sandbox when ADS_SANDBOX is on, Meta when the deployment
// has its ad app (#2218). Each is bound to its own hosts; the worker reads through them, and the API only asks which exist.
// Whether the deployment's write Meta app is the read ads app or the Pages app (the same id): with one app a person's reading tokens can
// change campaigns once they grant the permission, so switching running ads off closes every Meta reading connection; with an app of its own
// (a public deployment requires one) they cannot, and only the recorded scopes close. No write app means no write connection to make.
export function metaWriteAppShared(config: Pick<Config, 'CHANNEL_META_ADS_WRITE_APP_ID' | 'CHANNEL_META_ADS_APP_ID' | 'CHANNEL_META_APP_ID'> & Partial<Pick<Config, 'CHANNEL_INSTAGRAM_APP_ID'>>): boolean {
  const write = config.CHANNEL_META_ADS_WRITE_APP_ID;
  return Boolean(write) && (write === config.CHANNEL_META_ADS_APP_ID || write === config.CHANNEL_META_APP_ID || write === config.CHANNEL_INSTAGRAM_APP_ID);
}

export function googleWriteAppShared(
  config: Partial<Pick<Config, 'CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID' | 'CHANNEL_GOOGLE_ADS_CLIENT_ID' | 'CHANNEL_GOOGLE_CLIENT_ID' | 'CALENDAR_GOOGLE_CLIENT_ID'>>,
): boolean {
  const write = config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID;
  return Boolean(write) && (write === config.CHANNEL_GOOGLE_ADS_CLIENT_ID || write === config.CHANNEL_GOOGLE_CLIENT_ID || write === config.CALENDAR_GOOGLE_CLIENT_ID);
}

export function tiktokWriteAppShared(
  config: Partial<Pick<Config, 'CHANNEL_TIKTOK_ADS_WRITE_APP_ID' | 'CHANNEL_TIKTOK_ADS_APP_ID' | 'CHANNEL_TIKTOK_CLIENT_KEY'>>,
): boolean {
  const write = config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID;
  return Boolean(write) && (write === config.CHANNEL_TIKTOK_ADS_APP_ID || write === config.CHANNEL_TIKTOK_CLIENT_KEY);
}

export function xWriteAppShared(
  config: Partial<Pick<Config, 'CHANNEL_X_ADS_WRITE_CLIENT_ID' | 'CHANNEL_X_ADS_CLIENT_ID' | 'CHANNEL_X_CLIENT_ID'>>,
): boolean {
  const write = config.CHANNEL_X_ADS_WRITE_CLIENT_ID;
  return Boolean(write) && (write === config.CHANNEL_X_ADS_CLIENT_ID || write === config.CHANNEL_X_CLIENT_ID);
}

// Per-provider map of write providers whose OAuth app is shared with a read/Pages app (ADR-0043 point 4):
// switching running ads off closes clean reading connections only for providers marked true here.
export function adsWriteAppsShared(
  config: Pick<Config, 'CHANNEL_META_ADS_WRITE_APP_ID' | 'CHANNEL_META_ADS_APP_ID' | 'CHANNEL_META_APP_ID'> &
    Partial<
      Pick<
        Config,
        | 'CHANNEL_INSTAGRAM_APP_ID'
        | 'CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID'
        | 'CHANNEL_GOOGLE_ADS_CLIENT_ID'
        | 'CHANNEL_GOOGLE_CLIENT_ID'
        | 'CALENDAR_GOOGLE_CLIENT_ID'
        | 'CHANNEL_TIKTOK_ADS_WRITE_APP_ID'
        | 'CHANNEL_TIKTOK_ADS_APP_ID'
        | 'CHANNEL_TIKTOK_CLIENT_KEY'
        | 'CHANNEL_X_ADS_WRITE_CLIENT_ID'
        | 'CHANNEL_X_ADS_CLIENT_ID'
        | 'CHANNEL_X_CLIENT_ID'
      >
    > &
    OAuthHubEnvConfig,
): Readonly<Record<string, boolean>> {
  const hubActive = Boolean(config.CHANNEL_OAUTH_HUB_URL && config.CHANNEL_OAUTH_HUB_API_KEY);
  const hubProviders = new Set<string>(hubActive ? (config.CHANNEL_OAUTH_HUB_PROVIDERS ?? []) : []);
  // Hub-only deployments leave direct write env vars unset so the *WriteAppShared helpers return false,
  // while hybrid deployments with direct credentials configured still report true if direct apps are shared.
  return {
    metawrite_ads: metaWriteAppShared(config),
    ...(hubProviders.has('googlewrite_ads') || config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID
      ? { googlewrite_ads: googleWriteAppShared(config) }
      : {}),
    ...(hubProviders.has('tiktokwrite_ads') || config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID
      ? { tiktokwrite_ads: tiktokWriteAppShared(config) }
      : {}),
    ...(hubProviders.has('xwrite_ads') || config.CHANNEL_X_ADS_WRITE_CLIENT_ID
      ? { xwrite_ads: xWriteAppShared(config) }
      : {}),
  };
}

// The Meta app Instagram connects and publishes through (#2212): its own pair when set, else the Pages app's, so a deployment with one app
// is unchanged. Facebook Pages keep the Pages app either way.
export function instagramMetaApp(config: Pick<Config, 'CHANNEL_META_APP_ID' | 'CHANNEL_META_APP_SECRET'> & Partial<Pick<Config, 'CHANNEL_INSTAGRAM_APP_ID' | 'CHANNEL_INSTAGRAM_APP_SECRET'>>): { appId: string; appSecret: string } | undefined {
  if (config.CHANNEL_INSTAGRAM_APP_ID && config.CHANNEL_INSTAGRAM_APP_SECRET) return { appId: config.CHANNEL_INSTAGRAM_APP_ID, appSecret: config.CHANNEL_INSTAGRAM_APP_SECRET };
  if (config.CHANNEL_META_APP_ID && config.CHANNEL_META_APP_SECRET) return { appId: config.CHANNEL_META_APP_ID, appSecret: config.CHANNEL_META_APP_SECRET };
  return undefined;
}

// The secrets Meta may sign a Page or Instagram webhook notice or a data deletion request with: the Pages app's and, when it is another
// app, the Instagram app's (plus each app's previous secret during/after a rotation, #2776). The first is the primary one; none means neither app is configured.
export function metaConversationSecrets(
  config: Pick<Config, 'CHANNEL_META_APP_ID' | 'CHANNEL_META_APP_SECRET'> &
    Partial<Pick<Config, 'CHANNEL_META_APP_SECRET_PREVIOUS' | 'CHANNEL_INSTAGRAM_APP_ID' | 'CHANNEL_INSTAGRAM_APP_SECRET' | 'CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS'>>,
): { primary: string; primaryPrevious?: string; instagram?: string; instagramPrevious?: string } | undefined {
  const pages = config.CHANNEL_META_APP_ID && config.CHANNEL_META_APP_SECRET ? config.CHANNEL_META_APP_SECRET : undefined;
  const pagesPrevious = pages ? config.CHANNEL_META_APP_SECRET_PREVIOUS : undefined;
  const instagram = config.CHANNEL_INSTAGRAM_APP_ID && config.CHANNEL_INSTAGRAM_APP_SECRET ? config.CHANNEL_INSTAGRAM_APP_SECRET : undefined;
  const instagramPrevious = instagram ? config.CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS : undefined;
  if (pages) {
    if (instagram && instagram !== pages) {
      return {
        primary: pages,
        ...(pagesPrevious ? { primaryPrevious: pagesPrevious } : {}),
        instagram,
        ...(instagramPrevious ? { instagramPrevious } : {}),
      };
    }
    const primaryPrevious = pagesPrevious ?? instagramPrevious;
    return { primary: pages, ...(primaryPrevious ? { primaryPrevious } : {}) };
  }
  if (instagram) {
    const primaryPrevious = instagramPrevious ?? config.CHANNEL_META_APP_SECRET_PREVIOUS;
    return { primary: instagram, ...(primaryPrevious ? { primaryPrevious } : {}) };
  }
  return undefined;
}

// The e-invoice providers this deployment offers, by adapter id (ADR-0044 point 7): the offline sandbox when EINVOICE_SANDBOX is on, and each real adapter EINVOICE_PROVIDERS names.
// `misa` (#2503) is built but off: naming it is refused until the issues in MISA_GATES are done and written in the issue (misaBlockers), here and in loadConfig. An id this build
// does not know is left out, so a typo offers nothing.
// The real bank feed adapters this deployment offers (ADR-0039, #2045, S2 of #5492, Wave 26-2 #12947): Tingee, SePay, Wise, Stripe, Plaid, and GoCardless. The sandbox is not here (bankFeedProviders).
export function bankFeedHostedOf(
  config: Pick<
    Config,
    | 'BANK_FEED_TINGEE'
    | 'BANK_FEED_TINGEE_UAT'
    | 'BANK_FEED_SEPAY'
    | 'BANK_FEED_SEPAY_SANDBOX'
    | 'BANK_FEED_WISE'
    | 'BANK_FEED_WISE_SANDBOX'
    | 'BANK_FEED_STRIPE'
    | 'BANK_FEED_PLAID'
    | 'BANK_FEED_PLAID_SANDBOX'
    | 'BANK_FEED_PLAID_CLIENT_ID'
    | 'BANK_FEED_PLAID_SECRET'
    | 'BANK_FEED_GOCARDLESS'
    | 'BANK_FEED_GOCARDLESS_SECRET_ID'
    | 'BANK_FEED_GOCARDLESS_SECRET_KEY'
  >,
): Readonly<Record<string, BankFeedProvider>> {
  return bankFeedHostedProviders({
    tingee: config.BANK_FEED_TINGEE === 'true',
    uat: config.BANK_FEED_TINGEE_UAT === 'true',
    sepay: config.BANK_FEED_SEPAY === 'true',
    sepaySandbox: config.BANK_FEED_SEPAY_SANDBOX === 'true',
    wise: config.BANK_FEED_WISE === 'true',
    wiseSandbox: config.BANK_FEED_WISE_SANDBOX === 'true',
    stripe: config.BANK_FEED_STRIPE === 'true',
    plaid: config.BANK_FEED_PLAID === 'true',
    plaidSandbox: config.BANK_FEED_PLAID_SANDBOX === 'true',
    plaidClientId: config.BANK_FEED_PLAID_CLIENT_ID,
    plaidSecret: config.BANK_FEED_PLAID_SECRET,
    gocardless: config.BANK_FEED_GOCARDLESS === 'true',
    gocardlessSecretId: config.BANK_FEED_GOCARDLESS_SECRET_ID,
    gocardlessSecretKey: config.BANK_FEED_GOCARDLESS_SECRET_KEY,
  });
}

export function paymentCollectionHostedOf(
  config: Pick<Config, 'BANK_FEED_TINGEE' | 'BANK_FEED_TINGEE_UAT'>,
): Readonly<Record<string, PaymentCollectionProvider>> {
  if (config.BANK_FEED_TINGEE !== 'true') return {};
  const host = config.BANK_FEED_TINGEE_UAT === 'true' ? TINGEE_COLLECTION_UAT_HOST : TINGEE_COLLECTION_PRODUCTION_HOST;
  return {
    tingee: tingeePaymentCollection({ fetch: allowlistedFetch([host]), host }),
  };
}

export function einvoiceProvidersOf(config: Pick<Config, 'EINVOICE_SANDBOX' | 'EINVOICE_PROVIDERS'>, transport = misaTransport()): Readonly<Record<string, EInvoiceProvider>> {
  const out: Record<string, EInvoiceProvider> = {};
  if (config.EINVOICE_SANDBOX === 'true') out.sandbox = createSandboxEInvoiceProvider().provider;
  for (const raw of config.EINVOICE_PROVIDERS.split(',')) {
    if (raw.trim() !== 'misa') continue;
    const blockers = misaBlockers();
    if (blockers.length > 0) throw new Error(`EINVOICE_PROVIDERS=misa is refused until ${blockers.map((b) => `#${b.issue}`).join(' and ')} are done and written in issue #2503`);
    out.misa = createMisaEInvoiceProvider({ transport });
  }
  return out;
}

// The MISA AMIS Kế toán client (#3854, S2b): there only where the deployment holds the integrator's ClientID, over the transport the egress guard binds to developer.misa.vn. The ClientID stays in the
// client's closure (it is also the callback's HMAC key); no answer, log or audit row carries it.
export function misaAmisClientOf(config: Pick<Config, 'MISA_AMIS_CLIENT_ID'>, transport: AmisTransport = amisTransport()): AmisClient | undefined {
  return config.MISA_AMIS_CLIENT_ID ? createAmisClient({ clientId: config.MISA_AMIS_CLIENT_ID, transport }) : undefined;
}

// The MISA ASP client (#4111, S2 of #4103): the same adapter on ASP's paths, there only where the deployment holds the ClientID for that product; the same transport, so the same egress guard and host.
// It answers `unsupported` for what ASP does not have, before any token or send. The connection test, the catalogue check (#4152) and the push job (#4113) use it.
// The ClientIDs this deployment holds, one per product, for the callback route (#4113): MISA AMIS and MISA ASP post to one address, each signing with its own.
export function misaCallbackKeys(config: Pick<Config, 'MISA_AMIS_CLIENT_ID' | 'MISA_ASP_CLIENT_ID'>): AmisCallbackKey[] {
  return [...(config.MISA_AMIS_CLIENT_ID ? [{ product: 'amis' as const, clientId: config.MISA_AMIS_CLIENT_ID }] : []), ...(config.MISA_ASP_CLIENT_ID ? [{ product: 'asp' as const, clientId: config.MISA_ASP_CLIENT_ID }] : [])];
}

export function misaAspClientOf(config: Pick<Config, 'MISA_ASP_CLIENT_ID'>, transport: AmisTransport = amisTransport()): AmisClient | undefined {
  return config.MISA_ASP_CLIENT_ID ? createAmisClient({ clientId: config.MISA_ASP_CLIENT_ID, product: 'asp', transport }) : undefined;
}

// The marketplace providers this deployment offers, by adapter id (ADR-0045 point 7, #2519): the ones MARKETPLACE_PROVIDERS names. `sandbox` is the offline provider. A real adapter is
// added here with its own entry when it is built; an id this build does not know is left out, so a typo offers nothing.
// Ludy's own Lazada partner app (#5491): the deployment's key and secret, both or neither (config.ts refuses one without the other). The key is the app's public id (the consent page's `client_id`); the connection's
// secret never holds the app secret, the worker's wrapper (marketplace-partner-app.ts) adds it for each call and strips it from everything that is sealed.
export function lazadaPartnerApp(config: Partial<Pick<Config, 'MARKETPLACE_LAZADA_APP_KEY' | 'MARKETPLACE_LAZADA_APP_SECRET'>>): PartnerApp | null {
  const key = config.MARKETPLACE_LAZADA_APP_KEY;
  const secret = config.MARKETPLACE_LAZADA_APP_SECRET;
  return key && secret ? { publicField: 'appKey', publicId: key, fill: { appKey: key, appSecret: secret } } : null;
}

// The adapters whose app-level push is on (MARKETPLACE_APP_PUSH): a list of adapter ids; unset is `lazada` only, empty is none. A listed id this build does not know is left out.
const appPushAdaptersOf = (config: Partial<Pick<Config, 'MARKETPLACE_APP_PUSH'>>): ReadonlySet<string> =>
  new Set(
    (config.MARKETPLACE_APP_PUSH ?? 'lazada')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );

// The adapters this deployment takes app-level pushes for on Ludy's OWN partner app, with the app (#5491): an adapter that is offered (named in MARKETPLACE_PROVIDERS), has its app's pair set AND is listed in
// MARKETPLACE_APP_PUSH (unset: `lazada` only). The API verifies the pushes of the app's one callback address with it (slices 4 and 5), the worker resolves a partner connection's push with it and the providers
// list offers the push card only for these; neither ever returns, logs or stores the app's secret. A listed adapter with no app set, or an app set for an adapter not listed, is off.
export function marketplacePartnerAppsOf(
  config: Pick<Config, 'MARKETPLACE_PROVIDERS'> &
    Partial<Pick<Config, 'MARKETPLACE_APP_PUSH' | 'MARKETPLACE_LAZADA_APP_KEY' | 'MARKETPLACE_LAZADA_APP_SECRET' | 'MARKETPLACE_TIKTOK_APP_KEY' | 'MARKETPLACE_TIKTOK_APP_SECRET' | 'MARKETPLACE_TIKTOK_SERVICE_ID' | 'MARKETPLACE_SHOPEE_PARTNER_ID' | 'MARKETPLACE_SHOPEE_PARTNER_KEY'>>,
): Readonly<Record<string, PartnerApp>> {
  const out: Record<string, PartnerApp> = {};
  const named = new Set(config.MARKETPLACE_PROVIDERS.split(',').map((id) => id.trim()));
  const listed = appPushAdaptersOf(config);
  const lazada = lazadaPartnerApp(config);
  if (lazada && named.has('lazada') && listed.has('lazada')) out.lazada = lazada;
  // TikTok Shop and Shopee (#5491, slice 5): the same gating, and each only when it is listed in MARKETPLACE_APP_PUSH.
  const tiktok = tiktokPartnerApp(config);
  if (tiktok && named.has('tiktok_shop') && listed.has('tiktok_shop')) out.tiktok_shop = tiktok;
  const shopee = shopeePartnerApp(config);
  if (shopee && named.has('shopee') && listed.has('shopee')) out.shopee = shopee;
  return out;
}

// Ludy's own TikTok Shop partner app (#5491, slice 2): the deployment's app key, secret and Service ID, all or none (config.ts refuses a part). The Service ID is the public id (the consent page's `service_id`, kept in
// the clear beside the connection); the app key and secret are the deployment's and are filled in by the worker's wrapper for each call and stripped from everything that is sealed.
export function tiktokPartnerApp(config: Partial<Pick<Config, 'MARKETPLACE_TIKTOK_APP_KEY' | 'MARKETPLACE_TIKTOK_APP_SECRET' | 'MARKETPLACE_TIKTOK_SERVICE_ID'>>): PartnerApp | null {
  const key = config.MARKETPLACE_TIKTOK_APP_KEY;
  const secret = config.MARKETPLACE_TIKTOK_APP_SECRET;
  const serviceId = config.MARKETPLACE_TIKTOK_SERVICE_ID;
  return key && secret && serviceId ? { publicField: 'serviceId', publicId: serviceId, fill: { appKey: key, appSecret: secret, serviceId } } : null;
}

// Ludy's own Shopee partner app (#5491, slice 3): the deployment's partner id and key, both or neither (config.ts refuses one without the other). The partner id is the public id (the consent page's `partner_id`, kept in the
// clear beside the connection); the key is filled in by the worker's wrapper for each call and stripped from everything that is sealed. The API never signs anything with it: the newer consent address needs no signature.
export function shopeePartnerApp(config: Partial<Pick<Config, 'MARKETPLACE_SHOPEE_PARTNER_ID' | 'MARKETPLACE_SHOPEE_PARTNER_KEY'>>): PartnerApp | null {
  const id = config.MARKETPLACE_SHOPEE_PARTNER_ID;
  const key = config.MARKETPLACE_SHOPEE_PARTNER_KEY;
  return id && key ? { publicField: 'partnerId', publicId: id, fill: { partnerId: id, partnerKey: key } } : null;
}

export function marketplaceProvidersOf(
  config: Pick<Config, 'MARKETPLACE_PROVIDERS'> & Partial<Pick<Config, 'MARKETPLACE_INCOME_PROVIDERS' | 'MARKETPLACE_LAZADA_APP_KEY' | 'MARKETPLACE_LAZADA_APP_SECRET' | 'MARKETPLACE_TIKTOK_APP_KEY' | 'MARKETPLACE_TIKTOK_APP_SECRET' | 'MARKETPLACE_TIKTOK_SERVICE_ID' | 'MARKETPLACE_SHOPEE_PARTNER_ID' | 'MARKETPLACE_SHOPEE_PARTNER_KEY'>>,
): Readonly<Record<string, MarketplaceProvider>> {
  const incomeEnabled = new Set(
    (config.MARKETPLACE_INCOME_PROVIDERS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const out: Record<string, MarketplaceProvider> = {};
  for (const raw of config.MARKETPLACE_PROVIDERS.split(',')) {
    const id = raw.trim();
    if (id === 'sandbox' && isMarketplaceAdapter(id)) out[id] = createSandboxMarketplaceProvider();
    // TikTok Shop (#2524, S2 = #4269): named by the deployment, never on its own. The provider and the shop-list call share one signed caller bound to the API host; the token calls go through a fetch bound to
    // the token host, inside the wrapper (the token URL carries the app secret and never leaves the token module).
    if (id === 'tiktok_shop' && isMarketplaceAdapter(id)) {
      const options = { fetch: hostBoundFetch(TIKTOK_HOSTS) };
      const caller = tiktokCaller(options);
      const authorized = withTiktokAuthorize(tiktokMarketplace(options, caller), { tokenFetch: hostBoundFetch(TIKTOK_TOKEN_HOSTS), caller });
      // Ludy's own partner app (#5491, slice 2): with the deployment's app set, the seller types nothing, the connection seals a mark and the Service ID, and the worker fills the deployment's key and secret in for each call.
      const partner = tiktokPartnerApp(config);
      out[id] = partner ? withPartnerApp(authorized, partner) : authorized;
    }
    // Shopee (#2524, S2 wiring = #5471): named by the deployment, never on its own. The provider and the shop-info call share one signed caller bound to the API host; the token calls go through a fetch bound to the
    // token host, inside the wrapper. The income leg (#4302) is gated behind MARKETPLACE_INCOME_PROVIDERS like Lazada's, until the live check (#2522). NAMING `shopee` ALSO TURNS ON ITS PUSH ROUTE
    // (POST /api/marketplace/shopee/webhook/<hookKey>, #4346): `marketplacePush.adapters` is built from the providers offered here, so a deployment that offers Shopee has the route.
    if (id === 'shopee' && isMarketplaceAdapter(id)) {
      const options = { fetch: hostBoundFetch(SHOPEE_HOSTS) };
      const caller = shopeeCaller(options);
      const base = shopeeMarketplace(options, caller);
      const provider = incomeEnabled.has(id) ? withShopeeIncome(base, options, shopeeFinance(options, caller)) : base;
      const authorized = withShopeeAuthorize(provider, { tokenFetch: hostBoundFetch(SHOPEE_TOKEN_HOSTS), caller });
      // Ludy's own partner app (#5491, slice 3): with the deployment's partner id and key set, the seller types nothing and signs nothing in the browser (the key never reaches it), the connection seals a mark and the
      // partner id, and the worker fills the key in for each call. The consent address is Shopee's newer one, which needs no signature; the shop comes from the return.
      const partner = shopeePartnerApp(config);
      // The consent address is chosen PER CONNECTION by the public id it keeps in the clear (`appKey`): a connection on the deployment's app gets the newer unsigned address; one the seller made with their own app (before the
      // deployment set its app) keeps the legacy address that their browser signs (#5491 follow-up).
      out[id] = partner
        ? { ...withPartnerApp(authorized, partner), authorizeUrl: (input) => (input.appKey === partner.publicId ? shopeePartnerAuthorizeUrl(input) : shopeeAuthorizeUrl(input)) }
        : authorized;
    }
    // Lazada (#2524, S2 = #4238): named by the deployment, never on its own. Its calls are bound to the hosts the adapter names; the seller's own App Key and Secret are sealed per connection.
    // The income leg (#4302, #4306) is gated behind MARKETPLACE_INCOME_PROVIDERS until the live settlement check passes on a real Lazada shop (#2522).
    if (id === 'lazada' && isMarketplaceAdapter(id)) {
      const options = { fetch: hostBoundFetch(LAZADA_HOSTS) };
      const caller = lazadaCaller(options);
      const base = lazadaMarketplace(options, caller);
      const provider = incomeEnabled.has(id) ? withLazadaIncome(base, options, lazadaFinance(options, caller)) : base;
      const authorized = withLazadaAuthorize(provider, { tokenFetch: hostBoundFetch(LAZADA_TOKEN_HOSTS) });
      // Ludy's own partner app (#5491): with the deployment's key and secret set, the seller types no key, the connection seals no app secret and the worker fills the deployment's in for each call. Without
      // them nothing changes (the seller's own App Key and Secret are sealed per connection).
      const partner = lazadaPartnerApp(config);
      out[id] = partner ? withPartnerApp(authorized, partner) : authorized;
    }
  }
  return out;
}

// Dedicated write-only stock writers (#7360, #7361, Build 14e-1/14e-2): off by default (MARKETPLACE_STOCK_WRITEBACK_PROVIDERS='').
// Real platform writers (shopee, tiktok_shop, lazada) are registered ONLY when BOTH explicitly listed in
// MARKETPLACE_STOCK_WRITEBACK_PROVIDERS AND their partner app env credentials are configured.
export function marketplaceStockWritersOf(
  config: Partial<
    Pick<
      Config,
      | 'MARKETPLACE_STOCK_WRITEBACK_PROVIDERS'
      | 'MARKETPLACE_SHOPEE_PARTNER_ID'
      | 'MARKETPLACE_SHOPEE_PARTNER_KEY'
      | 'MARKETPLACE_TIKTOK_APP_KEY'
      | 'MARKETPLACE_TIKTOK_APP_SECRET'
      | 'MARKETPLACE_TIKTOK_SERVICE_ID'
      | 'MARKETPLACE_LAZADA_APP_KEY'
      | 'MARKETPLACE_LAZADA_APP_SECRET'
    >
  >,
): Readonly<Record<string, MarketplaceStockWriter>> {
  const out: Record<string, MarketplaceStockWriter> = {};
  for (const raw of (config.MARKETPLACE_STOCK_WRITEBACK_PROVIDERS ?? '').split(',')) {
    const id = raw.trim();
    if (id === 'sandbox' && isMarketplaceAdapter(id)) out[id] = sandboxMarketplaceStockWriter;
    if (id === 'shopee' && isMarketplaceAdapter(id)) {
      const partner = shopeePartnerApp(config);
      if (partner) out[id] = withPartnerAppStockWriter(createShopeeStockWriter(), partner);
    }
    if (id === 'tiktok_shop' && isMarketplaceAdapter(id)) {
      const partner = tiktokPartnerApp(config);
      if (partner) out[id] = withPartnerAppStockWriter(createTiktokStockWriter(), partner);
    }
    if (id === 'lazada' && isMarketplaceAdapter(id)) {
      const partner = lazadaPartnerApp(config);
      if (partner) out[id] = withPartnerAppStockWriter(createLazadaStockWriter(), partner);
    }
  }
  return out;
}

export function adPlatformsOf(
  config: Pick<Config, 'ADS_SANDBOX' | 'CHANNEL_META_ADS_APP_ID' | 'CHANNEL_META_ADS_APP_SECRET' | 'CHANNEL_META_GRAPH_VERSION'> &
    Partial<Pick<Config, 'CHANNEL_GOOGLE_ADS_CLIENT_ID' | 'CHANNEL_GOOGLE_ADS_CLIENT_SECRET' | 'CHANNEL_LINKEDIN_ADS_CLIENT_ID' | 'CHANNEL_LINKEDIN_ADS_CLIENT_SECRET' | 'CHANNEL_TIKTOK_ADS_APP_ID' | 'CHANNEL_TIKTOK_ADS_APP_SECRET' | 'CHANNEL_X_ADS_CLIENT_ID' | 'CHANNEL_X_ADS_CLIENT_SECRET'>> &
    OAuthHubEnvConfig,
): Readonly<Record<string, AdPlatform>> {
  const oauthHub = oauthHubConfig(config);
  return adPlatforms({
    sandbox: config.ADS_SANDBOX === 'true',
    ...(config.CHANNEL_META_ADS_APP_ID && config.CHANNEL_META_ADS_APP_SECRET ? { meta: { appSecret: config.CHANNEL_META_ADS_APP_SECRET, graphVersion: config.CHANNEL_META_GRAPH_VERSION } } : {}),
    ...(config.CHANNEL_GOOGLE_ADS_CLIENT_ID && config.CHANNEL_GOOGLE_ADS_CLIENT_SECRET ? { google: { clientId: config.CHANNEL_GOOGLE_ADS_CLIENT_ID, clientSecret: config.CHANNEL_GOOGLE_ADS_CLIENT_SECRET } } : {}),
    ...(config.CHANNEL_LINKEDIN_ADS_CLIENT_ID && config.CHANNEL_LINKEDIN_ADS_CLIENT_SECRET ? { linkedin: { clientId: config.CHANNEL_LINKEDIN_ADS_CLIENT_ID, clientSecret: config.CHANNEL_LINKEDIN_ADS_CLIENT_SECRET } } : {}),
    ...(config.CHANNEL_TIKTOK_ADS_APP_ID && config.CHANNEL_TIKTOK_ADS_APP_SECRET ? { tiktok: { appId: config.CHANNEL_TIKTOK_ADS_APP_ID, appSecret: config.CHANNEL_TIKTOK_ADS_APP_SECRET } } : {}),
    ...(config.CHANNEL_X_ADS_CLIENT_ID && config.CHANNEL_X_ADS_CLIENT_SECRET ? { x: { clientId: config.CHANNEL_X_ADS_CLIENT_ID, clientSecret: config.CHANNEL_X_ADS_CLIENT_SECRET } } : {}),
    ...(oauthHub ? { oauthHub } : {}),
  });
}

type GoogleWriteConfig = Partial<Pick<Config, 'CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID' | 'CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET' | 'CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN'>>;
const googleWriteCredentials = (config: GoogleWriteConfig) =>
  config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID && config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET && config.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN
    ? {
        clientId: config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID,
        clientSecret: config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET,
        developerToken: config.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN,
      }
    : undefined;

type TikTokWriteConfig = Partial<Pick<Config, 'CHANNEL_TIKTOK_ADS_WRITE_APP_ID' | 'CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET'>>;

const tiktokWriteCredentials = (config: TikTokWriteConfig) =>
  config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID && config.CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET
    ? { appId: config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID, appSecret: config.CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET }
    : undefined;

type XWriteConfig = Partial<Pick<Config, 'CHANNEL_X_ADS_WRITE_CLIENT_ID' | 'CHANNEL_X_ADS_WRITE_CLIENT_SECRET'>>;

const xWriteCredentials = (config: XWriteConfig) =>
  config.CHANNEL_X_ADS_WRITE_CLIENT_ID && config.CHANNEL_X_ADS_WRITE_CLIENT_SECRET
    ? { clientId: config.CHANNEL_X_ADS_WRITE_CLIENT_ID, clientSecret: config.CHANNEL_X_ADS_WRITE_CLIENT_SECRET }
    : undefined;

// The one call of an ad platform's writer that removes the app's permissions at the platform, by the provider id of the connection whose token is held (#2296,
// W2-1, ADR-0043 point 4): the narrowed view the revoke sweep is given, never the writer. A write token is proved with the secret of the write app and a read
// token that holds a spend permission with the secret of the read ads app, each the app that issued it.
export function adRevokersOf(config: Pick<Config, 'ADS_SANDBOX' | 'CHANNEL_META_ADS_APP_SECRET' | 'CHANNEL_META_ADS_WRITE_APP_SECRET' | 'CHANNEL_META_GRAPH_VERSION'> & GoogleWriteConfig & TikTokWriteConfig & XWriteConfig & OAuthHubEnvConfig): Readonly<Record<string, AdRevoker>> {
  const google = googleWriteCredentials(config);
  const tiktok = tiktokWriteCredentials(config);
  const x = xWriteCredentials(config);
  const oauthHub = oauthHubConfig(config);
  return adRevokers({
    sandbox: config.ADS_SANDBOX === 'true',
    meta: {
      ...(config.CHANNEL_META_ADS_WRITE_APP_SECRET ? { writeAppSecret: config.CHANNEL_META_ADS_WRITE_APP_SECRET } : {}),
      ...(config.CHANNEL_META_ADS_APP_SECRET ? { readAppSecret: config.CHANNEL_META_ADS_APP_SECRET } : {}),
      ...(config.CHANNEL_META_GRAPH_VERSION ? { graphVersion: config.CHANNEL_META_GRAPH_VERSION } : {}),
    },
    ...(google ? { google } : {}),
    ...(tiktok ? { tiktok: { writeAppId: tiktok.appId, writeAppSecret: tiktok.appSecret } } : {}),
    ...(x ? { x } : {}),
    ...(oauthHub ? { oauthHub } : {}),
  });
}

type AdsLiveWriteConfig = Pick<Config, 'ADS_SANDBOX' | 'ADS_LIVE_LAUNCH' | 'CHANNEL_META_ADS_WRITE_APP_SECRET' | 'CHANNEL_META_GRAPH_VERSION'> & GoogleWriteConfig & TikTokWriteConfig & XWriteConfig & OAuthHubEnvConfig;

function adLiveWriteOptions(config: AdsLiveWriteConfig): LaunchWritersOptions {
  if (config.ADS_LIVE_LAUNCH !== 'true') return { sandbox: config.ADS_SANDBOX === 'true' };
  const google = googleWriteCredentials(config);
  const tiktok = tiktokWriteCredentials(config);
  const x = xWriteCredentials(config);
  const oauthHub = oauthHubConfig(config);
  return {
    sandbox: config.ADS_SANDBOX === 'true',
    ...(config.CHANNEL_META_ADS_WRITE_APP_SECRET
      ? { meta: { writeAppSecret: config.CHANNEL_META_ADS_WRITE_APP_SECRET, ...(config.CHANNEL_META_GRAPH_VERSION ? { graphVersion: config.CHANNEL_META_GRAPH_VERSION } : {}) } }
      : {}),
    ...(google ? { google } : {}),
    ...(tiktok ? { tiktok } : {}),
    ...(x ? { x } : {}),
    ...(oauthHub ? { oauthHub } : {}),
  };
}

// The calls of a launch of an ad platform's writer, by the provider id of the write connection (#2296, W2-3, ADR-0043 points 2 to 5): the narrowed view the launch
// job is given, never the writer. The offline sandbox's when ADS_SANDBOX is on; Meta's, Google's, TikTok's, and X's only when the deployment has their write credentials AND ADS_LIVE_LAUNCH is on
// (default off, refused on a public deployment): with it off a launch on a live account stays queued, untouched. Every object the job creates is paused.
export function adWritersOf(config: AdsLiveWriteConfig): Readonly<Record<string, LaunchWriter>> {
  return adLaunchWriters(adLiveWriteOptions(config));
}

// The pause of what a stopped launch made, by the provider id of the write connection (#2296, W2-4a, ADR-0043 points 4 and 7a): the narrowed view the pause job is
// given, never the writer. The same providers as the launch writers (the offline sandbox's when ADS_SANDBOX is on; live platforms only where ADS_LIVE_LAUNCH is on, since
// without it nothing was ever launched there), and it can do one thing: find the objects that carry a launch's tag and set them PAUSED.
export function adPausersOf(config: AdsLiveWriteConfig): Readonly<Record<string, AdPauser>> {
  return adPausers(adLiveWriteOptions(config));
}

// The activators the worker is given (W2-4b), by provider: the frozen view of `activate` and `readStatus`, apart from the writers. The same providers and the same switch
// as the launch writers (the offline sandbox's when ADS_SANDBOX is on; live platforms only where ADS_LIVE_LAUNCH is on, which a public deployment refuses).
export function adActivatorsOf(config: AdsLiveWriteConfig): Readonly<Record<string, AdActivator>> {
  return adActivators(adLiveWriteOptions(config));
}

// The managers the worker is given (#3835, W4), by provider: the frozen view that changes a live launch's objects (a status, the ad set's budget and end time) and reads them back,
// apart from the writers, the pausers and the activators. The same providers and the same switch as the launch writers (the offline sandbox's when ADS_SANDBOX is on; live platforms only
// where ADS_LIVE_LAUNCH is on, which a public deployment refuses).
export function adManagersOf(config: AdsLiveWriteConfig): Readonly<Record<string, AdManager>> {
  return adManagers(adLiveWriteOptions(config));
}

// The state readers the worker is given (#3301), by provider: the frozen view of `readStates` and nothing else, apart from the writers, built with the same providers and the same
// switch as them (the offline sandbox's when ADS_SANDBOX is on; live platforms only where ADS_LIVE_LAUNCH is on, since without it nothing was ever launched there).
export function adStateReadersOf(config: AdsLiveWriteConfig): Readonly<Record<string, AdStateReader>> {
  return adStateReaders(adLiveWriteOptions(config));
}

export function channelConnectors(config: Omit<ChannelConfig, 'CHANNEL_SANDBOX'>): Partial<Record<string, OAuthConnector>> {
  const connectors: Partial<Record<string, OAuthConnector>> = {};
  if (config.CHANNEL_META_APP_ID && config.CHANNEL_META_APP_SECRET) {
    const app = { appId: config.CHANNEL_META_APP_ID, appSecret: config.CHANNEL_META_APP_SECRET, graphVersion: config.CHANNEL_META_GRAPH_VERSION };
    connectors.facebook_page = new FacebookPageConnector(app);
  }
  // Instagram professional accounts linked to the user's Pages (S6.3): through the Pages app, or the Instagram app of its own when set (#2212).
  const instagram = instagramMetaApp(config);
  if (instagram) connectors.instagram = new InstagramConnector({ ...instagram, graphVersion: config.CHANNEL_META_GRAPH_VERSION });
  // Meta ad accounts, read only (ADR-0040, #2218): its own app credentials, which may be the same app as the Pages one.
  if (config.CHANNEL_META_ADS_APP_ID && config.CHANNEL_META_ADS_APP_SECRET) {
    connectors.meta_ads = new MetaAdsConnector({ appId: config.CHANNEL_META_ADS_APP_ID, appSecret: config.CHANNEL_META_ADS_APP_SECRET, graphVersion: config.CHANNEL_META_GRAPH_VERSION });
  }
  // Google Ads accounts, read only (ADR-0040, #2220): OAuth web client in the deployment's Google Cloud project.
  if (config.CHANNEL_GOOGLE_ADS_CLIENT_ID && config.CHANNEL_GOOGLE_ADS_CLIENT_SECRET) {
    connectors.google_ads = new GoogleAdsConnector({ clientId: config.CHANNEL_GOOGLE_ADS_CLIENT_ID, clientSecret: config.CHANNEL_GOOGLE_ADS_CLIENT_SECRET });
  }
  // LinkedIn Ads accounts, read only (ADR-0040, #7926): Marketing API OAuth client.
  if (config.CHANNEL_LINKEDIN_ADS_CLIENT_ID && config.CHANNEL_LINKEDIN_ADS_CLIENT_SECRET) {
    connectors.linkedin_ads = new LinkedInAdsConnector({ clientId: config.CHANNEL_LINKEDIN_ADS_CLIENT_ID, clientSecret: config.CHANNEL_LINKEDIN_ADS_CLIENT_SECRET });
  }
  // TikTok Ads accounts, read only (ADR-0040, #7924): TikTok for Business Marketing API app.
  if (config.CHANNEL_TIKTOK_ADS_APP_ID && config.CHANNEL_TIKTOK_ADS_APP_SECRET) {
    connectors.tiktok_ads = new TikTokAdsConnector({ appId: config.CHANNEL_TIKTOK_ADS_APP_ID, appSecret: config.CHANNEL_TIKTOK_ADS_APP_SECRET });
  }
  // X Ads accounts, read only (ADR-0040, #7925): OAuth 2.0 PKCE client in the deployment's X developer app.
  if (config.CHANNEL_X_ADS_CLIENT_ID && config.CHANNEL_X_ADS_CLIENT_SECRET) {
    connectors.x_ads = new XAdsConnector({ clientId: config.CHANNEL_X_ADS_CLIENT_ID, clientSecret: config.CHANNEL_X_ADS_CLIENT_SECRET });
  }
  // Meta ad accounts, the connection that can run ads (ADR-0043, #2294, W0b): its own app credentials, which may be the same app as the
  // read one or the Pages one. It only logs in and lists accounts; no job or queue reaches it, and the readers' registry
  // (adPlatformsOf) never sees its provider.
  if (config.CHANNEL_META_ADS_WRITE_APP_ID && config.CHANNEL_META_ADS_WRITE_APP_SECRET) {
    connectors.metawrite_ads = new MetaWriteConnector({ appId: config.CHANNEL_META_ADS_WRITE_APP_ID, appSecret: config.CHANNEL_META_ADS_WRITE_APP_SECRET, graphVersion: config.CHANNEL_META_GRAPH_VERSION });
  }
  // Google Ads accounts, the connection that can run ads (ADR-0043, #8082): separate OAuth client and developer token.
  const googleWrite = googleWriteCredentials(config);
  if (googleWrite) {
    connectors.googlewrite_ads = new GoogleWriteConnector(googleWrite);
  }
  // TikTok Ads accounts, the connection that can run ads (ADR-0043 amendment #8074, #8084, slice W6b): separate TikTok for Business
  // write app credentials. Only logs in and lists accounts; adPlatformsOf never sees its provider.
  const tiktokWrite = tiktokWriteCredentials(config);
  if (tiktokWrite) {
    connectors.tiktokwrite_ads = new TikTokWriteConnector(tiktokWrite);
  }
  // X Ads accounts, the connection that can run ads (ADR-0043, #8085, slice W6c): separate OAuth 2.0 PKCE client for running X Ads.
  const xWrite = xWriteCredentials(config);
  if (xWrite) {
    connectors.xwrite_ads = new XWriteConnector(xWrite);
  }
  const zalo = zaloApp(config);
  if (zalo) connectors.zalo_oa = new ZaloOaConnector(zalo);
  if (config.CHANNEL_THREADS_APP_ID && config.CHANNEL_THREADS_APP_SECRET) connectors.threads = new ThreadsConnector({ appId: config.CHANNEL_THREADS_APP_ID, appSecret: config.CHANNEL_THREADS_APP_SECRET });
  if (config.CHANNEL_LINKEDIN_CLIENT_ID && config.CHANNEL_LINKEDIN_CLIENT_SECRET) connectors.linkedin = new LinkedInConnector({ clientId: config.CHANNEL_LINKEDIN_CLIENT_ID, clientSecret: config.CHANNEL_LINKEDIN_CLIENT_SECRET, analytics: config.CHANNEL_LINKEDIN_ANALYTICS === 'true' });
  const linkedinPages = linkedinPagesApp(config);
  if (linkedinPages) connectors.linkedin_page = new LinkedInPageConnector(linkedinPages);
  if (config.CHANNEL_TIKTOK_CLIENT_KEY && config.CHANNEL_TIKTOK_CLIENT_SECRET) connectors.tiktok = new TikTokConnector({ clientKey: config.CHANNEL_TIKTOK_CLIENT_KEY, clientSecret: config.CHANNEL_TIKTOK_CLIENT_SECRET, videoList: config.CHANNEL_TIKTOK_VIDEO_LIST === 'true', inbox: config.CHANNEL_TIKTOK_INBOX === 'true' });
  if (config.CHANNEL_GOOGLE_CLIENT_ID && config.CHANNEL_GOOGLE_CLIENT_SECRET) connectors.youtube = new YouTubeConnector({ clientId: config.CHANNEL_GOOGLE_CLIENT_ID, clientSecret: config.CHANNEL_GOOGLE_CLIENT_SECRET });
  if (config.CHANNEL_GOOGLE_BUSINESS === 'true' && config.CHANNEL_GOOGLE_CLIENT_ID && config.CHANNEL_GOOGLE_CLIENT_SECRET) connectors.google_business = new GoogleBusinessConnector({ clientId: config.CHANNEL_GOOGLE_CLIENT_ID, clientSecret: config.CHANNEL_GOOGLE_CLIENT_SECRET });
  const x = xApp(config);
  if (x) connectors.x = new XConnector(x);
  const pinterest = pinterestApp(config);
  if (pinterest) connectors.pinterest = new PinterestConnector(pinterest);
  const adsHub = oauthHubConfig(config);
  if (adsHub) {
    for (const provider of adsHub.providers) {
      connectors[provider] = new OAuthHubConnector(provider, adsHub.client);
    }
  }
  const socialHub = oauthHubSocialConfig(config);
  if (socialHub) {
    for (const provider of socialHub.providers) {
      connectors[provider] = new SocialOAuthHubConnector(provider, socialHub.client, {
        graphVersion: config.CHANNEL_META_GRAPH_VERSION,
      });
    }
  }
  return connectors;
}

// The providers the worker publishes to: the sandbox when it is on, and each platform with app credentials.
export function channelPublishers(config: ChannelConfig): Record<string, Publisher> {
  const publishers: Record<string, Publisher> = {};
  if (config.CHANNEL_SANDBOX === 'true') publishers.sandbox = new SandboxPublisher();
  // An account on its own PDS (#792) is called through the egress guard; images go up to 1 MB each.
  if (config.CHANNEL_BLUESKY === 'true') publishers.bluesky = new BlueskyPublisher(undefined, egressFetch({ timeoutMs: 30_000, maxBytes: 2_000_000, overLimit: 'fail' }));
  if (config.CHANNEL_TELEGRAM === 'true') publishers.telegram = new TelegramPublisher(undefined, new TelegramConversations());
  if (config.CHANNEL_DISCORD === 'true') publishers.discord = new DiscordPublisher();
  // An instance is the tenant's to name: its calls go through the egress guard, never a plain fetch.
  if (config.CHANNEL_MASTODON === 'true') publishers.mastodon = new MastodonPublisher(egressFetch({ timeoutMs: 300_000, maxBytes: 2_000_000, overLimit: 'fail' }));
  // A WordPress site is the tenant's to name too (#833); each call, an image upload among them, gets two minutes. A page
  // of the composer's list of its categories and tags (#1131) gets CHANNEL_OPTIONS_CALL_TIMEOUT_MS, so a slow site cannot
  // hold the option queue every org shares.
  if (config.CHANNEL_WORDPRESS === 'true') {
    publishers.wordpress = new WordPressPublisher(egressFetch({ timeoutMs: 120_000, maxBytes: 2_000_000, overLimit: 'fail' }), egressFetch({ timeoutMs: CHANNEL_OPTIONS_CALL_TIMEOUT_MS, maxBytes: 2_000_000, overLimit: 'fail' }));
  }
  if (config.CHANNEL_META_APP_ID && config.CHANNEL_META_APP_SECRET) {
    publishers.facebook_page = new FacebookPagePublisher({ appSecret: config.CHANNEL_META_APP_SECRET, graphVersion: config.CHANNEL_META_GRAPH_VERSION });
  }
  // Calls on an Instagram token are signed with the secret of the app that issued it (appsecret_proof).
  const instagramApp = instagramMetaApp(config);
  if (instagramApp) publishers.instagram = new InstagramPublisher({ appSecret: instagramApp.appSecret, graphVersion: config.CHANNEL_META_GRAPH_VERSION });
  const zalo = zaloApp(config);
  if (zalo) publishers.zalo_oa = new ZaloOaPublisher({ ...zalo, ...(config.BRAND_NAME ? { defaultAuthor: config.BRAND_NAME } : {}) });
  if (config.CHANNEL_THREADS_APP_ID && config.CHANNEL_THREADS_APP_SECRET) publishers.threads = new ThreadsPublisher();
  if (config.CHANNEL_LINKEDIN_CLIENT_ID && config.CHANNEL_LINKEDIN_CLIENT_SECRET) publishers.linkedin = new LinkedInPublisher({ analytics: config.CHANNEL_LINKEDIN_ANALYTICS === 'true' });
  if (linkedinPagesApp(config)) publishers.linkedin_page = new LinkedInPagePublisher();
  if (config.CHANNEL_TIKTOK_CLIENT_KEY && config.CHANNEL_TIKTOK_CLIENT_SECRET) publishers.tiktok = new TikTokPublisher({ clientKey: config.CHANNEL_TIKTOK_CLIENT_KEY, clientSecret: config.CHANNEL_TIKTOK_CLIENT_SECRET, videoList: config.CHANNEL_TIKTOK_VIDEO_LIST === 'true', inbox: config.CHANNEL_TIKTOK_INBOX === 'true' });
  if (config.CHANNEL_GOOGLE_CLIENT_ID && config.CHANNEL_GOOGLE_CLIENT_SECRET) publishers.youtube = new YouTubePublisher({ clientId: config.CHANNEL_GOOGLE_CLIENT_ID, clientSecret: config.CHANNEL_GOOGLE_CLIENT_SECRET });
  if (config.CHANNEL_GOOGLE_BUSINESS === 'true' && config.CHANNEL_GOOGLE_CLIENT_ID && config.CHANNEL_GOOGLE_CLIENT_SECRET) publishers.google_business = new GoogleBusinessPublisher({ clientId: config.CHANNEL_GOOGLE_CLIENT_ID, clientSecret: config.CHANNEL_GOOGLE_CLIENT_SECRET });
  const x = xApp(config);
  if (x) publishers.x = new XPublisher(x, undefined, {}, { metrics: config.CHANNEL_X_METRICS === 'true' });
  const pinterest = pinterestApp(config);
  if (pinterest) publishers.pinterest = new PinterestPublisher(pinterest);
  const socialHub = oauthHubSocialConfig(config);
  if (socialHub) {
    for (const provider of socialHub.providers) {
      const direct = publishers[provider] ?? null;
      const hubTarget = buildSocialHubTarget(provider, config);
      publishers[provider] = withOAuthHubPublisher(direct, socialHub.client, provider, hubTarget, {
        graphVersion: config.CHANNEL_META_GRAPH_VERSION,
      });
    }
  }
  return publishers;
}

// Providers whose tokens the worker renews ahead of expiry (S6.4).
export function channelRefreshers(config: ChannelConfig): Record<string, Refresher> {
  const zalo = zaloApp(config);
  const refreshers: Record<string, Refresher> = {};
  if (zalo) refreshers.zalo_oa = new ZaloOaRefresher(zalo);
  if (config.CHANNEL_THREADS_APP_ID && config.CHANNEL_THREADS_APP_SECRET) refreshers.threads = new ThreadsRefresher();
  if (config.CHANNEL_TIKTOK_CLIENT_KEY && config.CHANNEL_TIKTOK_CLIENT_SECRET) refreshers.tiktok = new TikTokRefresher({ clientKey: config.CHANNEL_TIKTOK_CLIENT_KEY, clientSecret: config.CHANNEL_TIKTOK_CLIENT_SECRET });
  if (config.CHANNEL_GOOGLE_CLIENT_ID && config.CHANNEL_GOOGLE_CLIENT_SECRET) refreshers.youtube = new YouTubeRefresher({ clientId: config.CHANNEL_GOOGLE_CLIENT_ID, clientSecret: config.CHANNEL_GOOGLE_CLIENT_SECRET });
  if (config.CHANNEL_GOOGLE_BUSINESS === 'true' && config.CHANNEL_GOOGLE_CLIENT_ID && config.CHANNEL_GOOGLE_CLIENT_SECRET) refreshers.google_business = new GoogleBusinessRefresher({ clientId: config.CHANNEL_GOOGLE_CLIENT_ID, clientSecret: config.CHANNEL_GOOGLE_CLIENT_SECRET });
  const x = xApp(config);
  if (x) refreshers.x = new XRefresher(x);
  if (config.CHANNEL_X_ADS_CLIENT_ID && config.CHANNEL_X_ADS_CLIENT_SECRET) {
    refreshers.x_ads = new XAdsRefresher({ clientId: config.CHANNEL_X_ADS_CLIENT_ID, clientSecret: config.CHANNEL_X_ADS_CLIENT_SECRET });
  }
  if (config.CHANNEL_X_ADS_WRITE_CLIENT_ID && config.CHANNEL_X_ADS_WRITE_CLIENT_SECRET) {
    refreshers.xwrite_ads = new XWriteRefresher({ clientId: config.CHANNEL_X_ADS_WRITE_CLIENT_ID, clientSecret: config.CHANNEL_X_ADS_WRITE_CLIENT_SECRET });
  }
  const adsHub = oauthHubConfig(config);
  if (adsHub) {
    for (const provider of adsHub.providers) {
      const direct = refreshers[provider];
      refreshers[provider] = new OAuthHubRefresher(provider, adsHub.client, direct ? { directRefresher: direct } : undefined);
    }
  }
  const socialHub = oauthHubSocialConfig(config);
  if (socialHub) {
    for (const provider of socialHub.providers) {
      const direct = refreshers[provider];
      const horizonSeconds = direct?.horizonSeconds ?? DEFAULT_SOCIAL_HUB_HORIZON_SECONDS[provider];
      refreshers[provider] = new OAuthHubRefresher(provider, socialHub.client, {
        ...(direct ? { directRefresher: direct } : {}),
        ...(horizonSeconds !== undefined ? { horizonSeconds } : {}),
      });
    }
  }
  const pinterest = pinterestApp(config);
  if (pinterest) refreshers.pinterest = new PinterestRefresher(pinterest);
  // A Lazada connection's tokens (#2524, S3a): the refresher acts only on `marketplace_lazada` connections, which exist only where MARKETPLACE_PROVIDERS names the adapter. It holds no app
  // credential of its own (the seller's App Key and Secret are in each connection's sealed secret) and reaches only the one host its fetch is bound to.
  if (config.MARKETPLACE_PROVIDERS.split(',').some((id) => id.trim() === 'lazada')) {
    const lazada = new LazadaRefresher({ fetch: hostBoundFetch(LAZADA_TOKEN_HOSTS) });
    // On Ludy's own partner app (#5491) the connection holds no app secret: the wrapper fills the deployment's in for the call and strips it from the renewed secret before it is sealed.
    const partner = lazadaPartnerApp(config);
    refreshers.marketplace_lazada = partner ? partnerAppRefresher(lazada, partner) : lazada;
  }
  // A TikTok Shop connection's tokens (#2524, T1 = #4256): the same, for `marketplace_tiktok_shop`. The seller's own app key and secret are in each connection's sealed secret; the fetch reaches only
  // the token host, and the token URL (which carries the app secret) never leaves the token module.
  if (config.MARKETPLACE_PROVIDERS.split(',').some((id) => id.trim() === 'tiktok_shop')) {
    const tiktok = new TiktokRefresher({ fetch: hostBoundFetch(TIKTOK_TOKEN_HOSTS) });
    // On Ludy's own partner app (#5491, slice 2) the connection holds no app key or secret: the wrapper fills the deployment's in for the call and strips them from the renewed secret before it is sealed.
    const partner = tiktokPartnerApp(config);
    const wrapped = partner ? partnerAppRefresher(tiktok, partner) : tiktok;
    refreshers.marketplace_tiktok_shop = wrapped;
    // Buyer chat connections (#8186) use provider `tiktok_shop` and share the same TikTok Shop token lifecycle.
    // Delegate `refresh` explicitly so prototype methods on `TiktokRefresher` are never dropped by object spread.
    refreshers.tiktok_shop = {
      provider: 'tiktok_shop',
      ...(wrapped.horizonSeconds === undefined ? {} : { horizonSeconds: wrapped.horizonSeconds }),
      refresh: (secret: string) => wrapped.refresh(secret),
    };
  }
  // A Shopee connection's tokens (#2524, S1 = #4274): the same, for `marketplace_shopee`. The partner id and key are in each connection's sealed secret; the fetch reaches only the one API host, and the refresh
  // token rotates and works once, so the sweep's `ifVersion` re-seal is what keeps the pair.
  if (config.MARKETPLACE_PROVIDERS.split(',').some((id) => id.trim() === 'shopee')) {
    const shopee = new ShopeeRefresher({ fetch: hostBoundFetch(SHOPEE_TOKEN_HOSTS) });
    // On Ludy's own partner app (#5491, slice 3) the connection holds no partner key: the wrapper fills the deployment's in for the call and strips it from the renewed secret before it is sealed.
    const partner = shopeePartnerApp(config);
    refreshers.marketplace_shopee = partner ? partnerAppRefresher(shopee, partner) : shopee;
  }
  return refreshers;
}

/** Share one in-flight shutdown promise across concurrent or repeated callers (e.g. SIGTERM then SIGINT). */
export function singleShutdown(fn: () => Promise<void>): () => Promise<void> {
  let shutdownPromise: Promise<void> | undefined;
  return () => {
    shutdownPromise ??= fn();
    return shutdownPromise;
  };
}

/** Build the reverse-order shutdown runner for `kernel.start()`, sharing one promise across calls. */
export function createStopAll(stops: Array<() => Promise<void>>): () => Promise<void> {
  return singleShutdown(async () => {
    const pending = stops.splice(0).reverse();
    for (const stop of pending) await stop().catch((e) => console.error(e));
  });
}

export function createKernel(config: Config, adapters: KernelAdapters): Kernel {
  // Typed callers cannot omit a port, but an entrypoint assembled at runtime can: fail at boot, not on first use.
  // ai may be null (explicitly no AI), never undefined.
  const given = adapters as Partial<KernelAdapters>;
  const missing: string[] = REQUIRED.filter((port) => given[port] === undefined);
  // A Runtime without a session source skips the ADR-0028 check, so the identity port must carry all three parts.
  const identity = given.identity as Partial<IdentityPort> | undefined;
  if (identity) {
    if (typeof identity.sessions?.check !== 'function') missing.push('identity.sessions');
    if (typeof identity.authenticator !== 'function') missing.push('identity.authenticator');
    if (identity.revoker === undefined) missing.push('identity.revoker');
  }
  if (missing.length > 0) throw new Error(`createKernel: missing adapter(s) ${missing.join(', ')}`);
  const resolved: ResolvedAdapters = {
    identity: adapters.identity,
    ai: adapters.ai,
    writer: adapters.writer ?? null,
    emailWriter: adapters.emailWriter ?? null,
    scheduler: adapters.scheduler ?? null,
    conversationWriter: adapters.conversationWriter ?? null,
    today: adapters.today ?? null,
    weekly: adapters.weekly ?? null,
    adsCampaignWriter: adapters.adsCampaignWriter ?? null,
    adsAutopilotNoteWriter: adapters.adsAutopilotNoteWriter ?? null,
    vyRoutineWriter: adapters.vyRoutineWriter ?? null,
    flowAiRunner: adapters.flowAiRunner ?? null,
    adsCreativeWriter: adapters.adsCreativeWriter ?? null,
    dyBundleWriter: adapters.dyBundleWriter ?? null,
    emailReplyOptOutWriter: adapters.emailReplyOptOutWriter ?? null,
    inboxReader: adapters.inboxReader ?? null,
    summaryModel: adapters.summaryModel ?? null,
    signAi: adapters.signAi ?? null,
    storage: adapters.storage,
    mail: adapters.mail ?? createLogProvider(),
    broker: adapters.broker ?? noCredentialBroker,
    connectors: adapters.connectors ?? [],
    billing: adapters.billing ?? selfHostBilling,
    nativePush: adapters.nativePush ?? null,
    partyTaxLookup: adapters.partyTaxLookup ?? {
      provider: defaultPartyTaxLookupProvider(config),
      limiter: new TaxLookupLimiter(),
      onQuotaWarning: ({ orgId, provider, usedPercent }) => {
        console.warn(`[tax-lookup] WARNING org=${orgId} provider=${provider} quotaUsedPercent=${usedPercent}`);
      },
    },
    externalAgentChat:
      adapters.externalAgentChat ??
      (config.externalAgentGateway ? createExternalAgentHttpClient(config.externalAgentGateway) : NOOP_EXTERNAL_AGENT_CHAT_PORT),
    externalAgentConnectors:
      adapters.externalAgentConnectors ??
      (config.externalAgentGateway
        ? createExternalAgentConnectorsHttpClient(config.externalAgentGateway)
        : NOOP_EXTERNAL_AGENT_CONNECTORS_PORT),
    agentProvisioning:
      adapters.agentProvisioning ?? (config.externalAgentGateway ? createAgentProvisioningHttpClient(config.externalAgentGateway) : NOOP_AGENT_PROVISIONING_PORT),
    signHashAnchor: adapters.signHashAnchor ?? resolveHashAnchorProviderFromConfig(config),
  };
  setSignHashAnchorProvider(resolved.signHashAnchor);

  function buildRuntime(
    connectionString: string,
    applicationName: string,
    max: number,
    mcpEntry?: 'worker',
    partyTaxLookup?: PartyTaxLookupOptions | null,
  ) {
    const pool = createPool({ connectionString, applicationName, max, resetOnRelease: config.DB_RESET_ON_RELEASE === 'true', discardTemp: config.LUDY_SHARED_DATABASE === 'true' });
    const db = createDb(pool);
    const homeLayoutEntitlementsReader = createEntitlementsReader((orgId) => resolved.billing.entitlements(orgId));
    // One database is the control plane and the only cell (Decision 14, plan §3.6).
    const runtime = serverRuntime(singleCell(db), config, {
      // The org's entitlements, for kernel.org.apps (ADR-0053).
      billing: resolved.billing,
      homeLayoutEntitlementsReader,
      ...(partyTaxLookup ? { partyTaxLookup } : {}),
      // Approval audit rows name the build their policy ran under (plan §4.7, #1402).
      build: config.LUDY_BUILD ?? 'dev',
      // Audit and idempotency rows hash a command's input under the deployment's key (#1732), so an exported or
      // archived row never confirms a guessed input.
      inputHash: 'keyed',
      // User contexts entered with a token signed by the deployment's key (#1822). Without one in the config or its
      // file, the runtime's own fallback (LUDY_CONTEXT_TOKEN_KEY in the environment); the API refuses to start with
      // none at all.
      ...contextTokenKeyOption(config),
      // Every user request is checked against its session (ADR-0028); the identity port never resolves to "no check".
      sessions: resolved.identity.sessions,
      stepUp: config.AUTH_STEP_UP,
      // The worker's own runtime enters a company grant's context through the worker's entry (signal wake-ups, S5); every other runtime uses the API's.
      ...(mcpEntry ? { mcpEntry } : {}),
      refusalAudit: {
        perActor: config.REFUSAL_AUDIT_LIMIT_PER_ACTOR,
        perOrg: config.REFUSAL_AUDIT_LIMIT_PER_ORG,
        reserve: config.REFUSAL_AUDIT_RESERVE_PER_ACTOR,
        windowSeconds: config.REFUSAL_AUDIT_WINDOW_SECONDS,
      },
    });
    const invalidateBillingOrg = (orgId: string): void => {
      resolved.billing.invalidate?.(orgId);
      runtime.invalidateEntitlements(orgId);
      homeLayoutEntitlementsReader.invalidate(orgId);
    };
    return { pool, db, runtime, invalidateBillingOrg };
  }

  async function start(role: ServerRole): Promise<() => Promise<void>> {
    const api = role === 'api' || role === 'all';
    const worker = role === 'worker' || role === 'all';
    // Both roles handle org exports (the worker seals them, the API opens them for download).
    assertExportKey(config);
    assertSplitRoles(config, role);
    // Browser push (#1238): both roles or neither; a partial or mismatched key set stops the start.
    const vapid = loadVapidKeys(config);
    // Dedicated HMAC key ring for Email E6 unsubscribe links and mailto: tokens (#543).
    const unsubscribeKeyRing = parseUnsubscribeKeyRing(config);
    assertUnsubscribeKeySeparation(config, unsubscribeKeyRing);
    setUnsubscribeKeyRing(unsubscribeKeyRing);
    // The alert webhook of this process: the worker's security alerts, and the operational ALERT lines of both roles
    // (#1993), once a window per kind.
    const alerts = securityAlerts(config);
    configureOpsAlerts({ target: alerts.target, repeatSeconds: alerts.thresholds.repeatSeconds });
    // The worker alone enters system context, so it never shares the API's login role (External-tenant gate T5).
    const workerUrl = config.WORKER_DATABASE_URL;
    if (worker && !workerUrl) throw new Error('WORKER_DATABASE_URL is required for the worker; connect it as ludy_worker');
    // Files and emails are parsed only in the sandbox (External-tenant gate T12); the worker always passes this client.
    const extractUrl = config.EXTRACT_URL;
    if (worker && !extractUrl) throw new Error('EXTRACT_URL is required for the worker; point it at the crove-extract service');

    const store = resolved.storage;
    if (store instanceof LocalDiskStore) {
      // Temporary files a crashed write left behind; a fresh one may belong to a write in another process.
      const removed = await store.sweepTempFiles();
      if (removed > 0) console.log(`[storage] removed ${removed} stale temporary file(s)`);
    }
    const stops: Array<() => Promise<void>> = [];
    // Shared Ludy Mail provider bundle so API connect/sandbox-seeding and worker sync share the same sandbox instance in `all` mode (#13558).
    const sharedMailProvisioning: MailboxProvisioningAdapter = (() => {
      const prov = config.MAIL_PROVISION_PROVIDER;
      if (prov === 'stalwart') {
        if (!config.MAIL_PROVISION_ADMIN_URL || !config.MAIL_PROVISION_ADMIN_TOKEN) {
          throw new Error('MAIL_PROVISION_PROVIDER=stalwart requires MAIL_PROVISION_ADMIN_URL and MAIL_PROVISION_ADMIN_TOKEN');
        }
        return createMailboxProvisioningAdapter({
          provider: 'stalwart',
          adminUrl: config.MAIL_PROVISION_ADMIN_URL,
          auth: { type: 'bearer', token: config.MAIL_PROVISION_ADMIN_TOKEN },
          allowInsecureLocalHttp: isLocalUrl(config.PUBLIC_URL),
          allowPrivateHosts: isLocalUrl(config.PUBLIC_URL),
        });
      }
      if (prov === 'external_imap') {
        return createMailboxProvisioningAdapter({ provider: 'external_imap' });
      }
      if (prov === 'sandbox') {
        return createMailboxProvisioningAdapter({ provider: 'sandbox' });
      }
      return createMailboxProvisioningAdapter({
        provider: isLocalUrl(config.PUBLIC_URL) ? 'sandbox' : 'external_imap',
      });
    })();
    const sharedMailProviders: MailProvidersBundle = {
      imapSmtp: new LudyMailImapSmtpConnector(),
      sandbox: new LudyMailSandboxConnector(),
      ...(config.CRM_GMAIL_CLIENT_ID && config.CRM_GMAIL_CLIENT_SECRET
        ? {
            gmail: new LudyMailGmailConnector({
              clientId: config.CRM_GMAIL_CLIENT_ID,
              clientSecret: config.CRM_GMAIL_CLIENT_SECRET,
            }),
          }
        : {}),
      ...(config.CRM_OUTLOOK_CLIENT_ID && config.CRM_OUTLOOK_CLIENT_SECRET
        ? {
            outlook: new LudyMailOutlookConnector({
              clientId: config.CRM_OUTLOOK_CLIENT_ID,
              clientSecret: config.CRM_OUTLOOK_CLIENT_SECRET,
            }),
          }
        : {}),
    };
    // Run last (stops run in reverse): the alerts the other stops raised are posted before the process ends, within 5 s
    // in all, so the container's stop grace period holds.
    stops.push(async () => {
      await flushOpsAlerts(STOP_FLUSH_MS);
      configureOpsAlerts(null);
    });
    // One shared shutdown promise: concurrent calls (e.g. SIGTERM then SIGINT) await the same in-flight drain.
    const stopAll = createStopAll(stops);
    // Combined API+worker mode (#13369): late-bound Meetings Hub provider creator initialized once the worker runtime starts
    // (split API-only processes keep no worker DB pool and leave meetingHubCreator unset).
    let meetingHubCreatorImpl: MeetingHubCreator | null = null;
    const requireMeetingHubCreator = (): MeetingHubCreator => {
      if (!meetingHubCreatorImpl) {
        throw new DomainError('MEETING_PROVIDER_CREATE_UNAVAILABLE', 503, 'Dịch vụ tạo cuộc họp đang khởi động; vui lòng thử lại sau giây lát');
      }
      return meetingHubCreatorImpl;
    };

    try {
      if (api) {
        const { pool, db, runtime, invalidateBillingOrg } = buildRuntime(
          config.DATABASE_URL,
          'crove-api',
          config.DATABASE_POOL_MAX,
          undefined,
          resolved.partyTaxLookup,
        );
        if (extractUrl) {
          registerRuntimeExtractClient(
            runtime,
            createExtractClient({ url: extractUrl, concurrency: extractConcurrency(config) }),
          );
        }
        stops.push(() => pool.end());
        await assertRlsEnforced(pool);
        await assertSystemContextAccess(pool, 'denied');
        // Worker-only role intentionally omits the context-token key (compose.pilot.yml): workers only enter system/agent/MCP-wake contexts, never user contexts.
        await assertContextTokenKey(runtime);
        const authenticate = resolved.identity.authenticator(db);
        // Realtime invalidation (issue #69): one LISTEN connection per process; STREAM_MAX_CONNECTIONS=0 turns it off.
        let stream: StreamDeps | undefined;
        if (config.STREAM_MAX_CONNECTIONS > 0) {
          const listenUrl = config.DATABASE_LISTEN_URL ?? config.DATABASE_URL;
          const hub = new StreamHub(createPgNotificationSource({ connectionString: listenUrl }));
          stream = {
            hub,
            tickets: createDbTicketStore(pool),
            slots: new ConcurrencyLimiter({ total: config.STREAM_MAX_CONNECTIONS, perKey: config.STREAM_MAX_PER_USER }),
            recheckSeconds: config.STREAM_RECHECK_SECONDS,
            rechecks: new Semaphore(config.STREAM_RECHECK_CONCURRENCY),
          };
        }
        // The tax portal sync seals the portal's session for the browser; without the credential key it cannot run.
        if (config.TAX_PORTAL_SYNC === 'true' && resolved.broker.id === 'none') throw new Error('TAX_PORTAL_SYNC=true needs the credential key (CREDENTIAL_KEY or CREDENTIAL_KEY_FILE)');
        if (config.TAX_PORTAL_SYNC === 'true' && config.TAX_PORTAL_URL && !testPortalAllowed(config.TAX_PORTAL_URL, config.PUBLIC_URL)) {
          throw new Error('TAX_PORTAL_URL points the tax portal sync away from https://hoadondientu.gdt.gov.vn: allowed only for a test deployment on localhost or a .test name');
        }
        if (config.TAX_PORTAL_SYNC === 'true' && config.TAX_PORTAL_URL) console.warn(`[api] TAX_PORTAL_URL points the tax portal sync at ${new URL(config.TAX_PORTAL_URL).origin}, not the real portal`);
        const conversationSecrets = metaConversationSecrets(config);
        const threadsWebhookSecret = config.CHANNEL_THREADS_APP_ID && config.CHANNEL_THREADS_APP_SECRET ? config.CHANNEL_THREADS_APP_SECRET : undefined;
        const threadsWebhookSecretPrevious = threadsWebhookSecret ? config.CHANNEL_THREADS_APP_SECRET_PREVIOUS : undefined;
        const metaPreviousPolicies = resolveMetaPreviousPolicies(config);
        const primaryConversationPolicy =
          config.CHANNEL_META_APP_ID && config.CHANNEL_META_APP_SECRET ? metaPreviousPolicies.pages : metaPreviousPolicies.instagram;
        const adsCutover = mergeAppPreviousCutover(undefined, undefined, undefined, undefined, metaPreviousPolicies.ads);
        const adsWriteCutover = mergeAppPreviousCutover(undefined, undefined, undefined, undefined, metaPreviousPolicies.adsWrite);
        const pagesCutover = mergeAppPreviousCutover(undefined, undefined, undefined, undefined, primaryConversationPolicy);
        const instagramCutover = mergeAppPreviousCutover(undefined, undefined, undefined, undefined, metaPreviousPolicies.instagram);
        const threadsCutover = mergeAppPreviousCutover(undefined, undefined, undefined, undefined, metaPreviousPolicies.threads);
        const whatsappCutover = mergeAppPreviousCutover(undefined, undefined, undefined, undefined, metaPreviousPolicies.whatsapp);
        // The MCP endpoint's authorization server (ADR-0051 decision 2, #2975), only when the deployment turned it on (OAUTH_SERVER=on, keys and cookie secrets checked at load).
        const oauth = config.OAUTH_SERVER === 'on' ? await createOauthServer(config, (fn) => runtime.orgless(fn)) : null;
        const httpBilling = failOpenHttpBilling(resolved.billing);
        const invalidateApiBillingOrg = (orgId: string): void => {
          httpBilling.invalidate?.(orgId);
          invalidateBillingOrg(orgId);
        };
        if (config.BILLING_ENTITLEMENTS_URL) {
          const listenUrl = config.DATABASE_LISTEN_URL ?? config.DATABASE_URL;
          const billingListener = await startBillingInvalidateListener({
            createClient: () =>
              new pg.Client({
                connectionString: listenUrl,
                application_name: 'ludy-billing-invalidate-listen',
                keepAlive: true,
                keepAliveInitialDelayMillis: 10_000,
                connectionTimeoutMillis: 10_000,
              }),
            onInvalidate: invalidateApiBillingOrg,
          });
          stops.push(() => billingListener.close());
        }
        const app = createHttpApp({
          config,
          ...(oauth ? { oauth } : {}),
          runtime,
          store,
          authenticate,
          pool,
          db,
          billing: httpBilling,
          billingSnapshot: resolved.billing.snapshot
            ? (orgId) => resolved.billing.snapshot!(orgId)
            : async () => ({ kind: 'self_host' as const }),
          ...(config.BILLING_ENTITLEMENTS_URL &&
          config.BILLING_ENTITLEMENTS_KEY_ID &&
          config.BILLING_ENTITLEMENTS_SECRET
            ? {
                billingInvalidate: {
                  keys: {
                    keyId: config.BILLING_ENTITLEMENTS_KEY_ID,
                    secret: config.BILLING_ENTITLEMENTS_SECRET,
                    ...(config.BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID && config.BILLING_ENTITLEMENTS_PREVIOUS_SECRET
                      ? {
                          previousKeyId: config.BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID,
                          previousSecret: config.BILLING_ENTITLEMENTS_PREVIOUS_SECRET,
                        }
                      : {}),
                  },
                  onInvalidate: invalidateApiBillingOrg,
                },
              }
            : {}),
          // The meetings media route seals and opens with the same broker as the worker's reseal pass. The 'none' broker
          // is left out so the route keeps its own fallback (createCredentialBroker(config)).
          ...(resolved.broker.id !== 'none' ? { broker: resolved.broker } : {}),
          aiEnabled: resolved.ai !== null,
          aiMeter: (actor) =>
            memberMeter(runtime, actor, {
              price: { inputPerMTok: config.AI_PRICE_INPUT_PER_MTOK, outputPerMTok: config.AI_PRICE_OUTPUT_PER_MTOK, imagePerUnit: config.AI_PRICE_IMAGE },
              billingSnapshot: resolved.billing.snapshot
                ? (orgId) => resolved.billing.snapshot!(orgId)
                : SELF_HOST_BILLING_SNAPSHOT,
            }),
          ...(resolved.writer ? { socialWriter: { ...socialDrafter(resolved.writer, config.AI_VISION === 'true' ? store : null), ...(resolved.today ? { brief: resolved.today.brief.bind(resolved.today) } : {}), ...(resolved.weekly ? { weekly: resolved.weekly.weekly.bind(resolved.weekly) } : {}) } } : {}),
          ...(resolved.scheduler ? { bookingReader: resolved.scheduler } : {}),
          ...(resolved.inboxReader ? { conversationReader: resolved.inboxReader } : {}),
          ...(resolved.summaryModel ? { summaryModel: resolved.summaryModel } : {}),
          ...(resolved.signAi ? { signAi: resolved.signAi } : {}),
          aiPrice: { inputPerMTok: config.AI_PRICE_INPUT_PER_MTOK, outputPerMTok: config.AI_PRICE_OUTPUT_PER_MTOK },
          ...(config.TAX_CODE_LOOKUP_URL ? { taxLookup: createTaxCodeLookup(config.TAX_CODE_LOOKUP_URL) } : {}),
          partyTaxLookup: (resolved.partyTaxLookup?.provider?.id ?? 'off') !== 'off',
          ...(config.TAX_PORTAL_SYNC === 'true' ? { portalSync: createPortalSync({ runtime, store, broker: resolved.broker, stepMs: config.TAX_PORTAL_STEP_SECONDS * 1000, client: createTaxPortalClient(config.TAX_PORTAL_URL ? { baseUrl: config.TAX_PORTAL_URL } : {}) }) } : {}),
          mailer: resolved.mail,
          unsubscribeKeyRing,
          // Meta's data deletion callback for the Ads connection (plan section 9): with the Meta ads app configured.
          ...(config.CHANNEL_META_ADS_APP_ID && config.CHANNEL_META_ADS_APP_SECRET
            ? {
                adsDeletion: {
                  appSecret: config.CHANNEL_META_ADS_APP_SECRET,
                  ...(config.CHANNEL_META_ADS_APP_SECRET_PREVIOUS ? { appSecretPrevious: config.CHANNEL_META_ADS_APP_SECRET_PREVIOUS } : {}),
                  ...(adsCutover.verifyPrevious !== undefined ? { verifyPreviousSignatures: adsCutover.verifyPrevious } : {}),
                  ...(adsCutover.verifyPreviousUntil !== undefined ? { verifyPreviousUntil: adsCutover.verifyPreviousUntil } : {}),
                },
              }
            : {}),
          ...(config.CHANNEL_META_ADS_WRITE_APP_ID && config.CHANNEL_META_ADS_WRITE_APP_SECRET
            ? {
                adsWriteDeletion: {
                  appSecret: config.CHANNEL_META_ADS_WRITE_APP_SECRET,
                  ...(config.CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS ? { appSecretPrevious: config.CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS } : {}),
                  ...(adsWriteCutover.verifyPrevious !== undefined ? { verifyPreviousSignatures: adsWriteCutover.verifyPrevious } : {}),
                  ...(adsWriteCutover.verifyPreviousUntil !== undefined ? { verifyPreviousUntil: adsWriteCutover.verifyPreviousUntil } : {}),
                },
              }
            : {}),
          ...(conversationSecrets || threadsWebhookSecret
            ? {
                conversationsDeletion: {
                  ...(conversationSecrets ? { appSecret: conversationSecrets.primary } : {}),
                  ...(conversationSecrets?.primaryPrevious ? { appSecretPrevious: conversationSecrets.primaryPrevious } : {}),
                  ...(conversationSecrets?.instagram ? { instagramAppSecret: conversationSecrets.instagram } : {}),
                  ...(conversationSecrets?.instagramPrevious ? { instagramAppSecretPrevious: conversationSecrets.instagramPrevious } : {}),
                  ...(threadsWebhookSecret ? { threadsAppSecret: threadsWebhookSecret } : {}),
                  ...(threadsWebhookSecretPrevious ? { threadsAppSecretPrevious: threadsWebhookSecretPrevious } : {}),
                  ...(pagesCutover.verifyPrevious !== undefined ? { pagesVerifyPrevious: pagesCutover.verifyPrevious } : {}),
                  ...(pagesCutover.verifyPreviousUntil !== undefined ? { pagesVerifyPreviousUntil: pagesCutover.verifyPreviousUntil } : {}),
                  ...(instagramCutover.verifyPrevious !== undefined ? { instagramVerifyPrevious: instagramCutover.verifyPrevious } : {}),
                  ...(instagramCutover.verifyPreviousUntil !== undefined ? { instagramVerifyPreviousUntil: instagramCutover.verifyPreviousUntil } : {}),
                  ...(threadsCutover.verifyPrevious !== undefined ? { threadsVerifyPrevious: threadsCutover.verifyPrevious } : {}),
                  ...(threadsCutover.verifyPreviousUntil !== undefined ? { threadsVerifyPreviousUntil: threadsCutover.verifyPreviousUntil } : {}),
                },
              }
            : {}),
          // Zoom's webhook of finished cloud recordings (Meetings C3, #3175) and the RTMS doorbell-to-bot-session wiring (#6152, #7112, off unless MEETINGS_BOT_ZOOM_RTMS=on; MEETINGS_BOT stays off by default until #6083 and #6084).
          ...(config.ZOOM_WEBHOOK_SECRET_TOKEN
            ? {
                zoomWebhook: {
                  secretToken: config.ZOOM_WEBHOOK_SECRET_TOKEN,
                  secretTokenPrevious: config.ZOOM_WEBHOOK_SECRET_TOKEN_PREVIOUS,
                  rtmsEnabled: config.MEETINGS_BOT_ZOOM_RTMS === 'on',
                  onRtms:
                    config.MEETINGS_BOT_ZOOM_RTMS === 'on'
                      ? createZoomRtmsDoorbell({
                          // Binds a started stream to the one waiting bot session Ludy asked Zoom to stream, and ends a stream's session when Zoom says it ended (#7112): the database's own definers, no org from the notice.
                          onStarted: async (started) => {
                            await runtime.orgless((db) => ringBotSession(db, started));
                          },
                          onStreamEnded: async (ended) => {
                            await runtime.orgless((db) => endBotSession(db, ended));
                          },
                        })
                      : undefined,
                },
              }
            : {}),
          // Zalo OA's webhook for customers' messages (conversation core, #2304): with the Zalo app and its OA secret key configured.
          ...(config.CHANNEL_ZALO_APP_ID && config.CHANNEL_ZALO_OA_SECRET_KEY ? { zaloWebhook: { appId: config.CHANNEL_ZALO_APP_ID, oaSecretKey: config.CHANNEL_ZALO_OA_SECRET_KEY, oaSecretKeyPrevious: config.CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS } } : {}),
          // Meta Page webhook for Page comments (conversation core CV2, #2307): with the Meta app and its webhook verify token configured.
          // Telegram bot chats (#3132): the route exists where Telegram is on and the credential key can derive the webhook secret.
          ...(config.CHANNEL_TELEGRAM === 'true' && resolved.broker.deriveKeys ? { telegramWebhook: { keys: () => (resolved.broker.deriveKeys?.(TELEGRAM_HOOK_KEY_INFO) ?? []).map((k) => k.key) } } : {}),
          // The same route takes the Threads app's reply notices (#3133), signed with the Threads app's secret: a deployment with only the Threads app has an empty
          // Pages secret, which verifies nothing.
          ...((conversationSecrets || threadsWebhookSecret) && config.CHANNEL_META_WEBHOOK_VERIFY_TOKEN
            ? {
                facebookWebhook: {
                  appSecret: conversationSecrets?.primary ?? '',
                  ...(conversationSecrets?.instagram ? { instagramAppSecret: conversationSecrets.instagram } : {}),
                  ...(conversationSecrets?.instagramPrevious ? { instagramAppSecretPrevious: conversationSecrets.instagramPrevious } : {}),
                  ...(threadsWebhookSecret ? { threadsAppSecret: threadsWebhookSecret } : {}),
                  ...(threadsWebhookSecretPrevious ? { threadsAppSecretPrevious: threadsWebhookSecretPrevious } : {}),
                  appSecretPrevious: conversationSecrets?.primaryPrevious ?? config.CHANNEL_META_APP_SECRET_PREVIOUS,
                  verifyToken: config.CHANNEL_META_WEBHOOK_VERIFY_TOKEN,
                  ...(pagesCutover.verifyPrevious !== undefined ? { pagesVerifyPrevious: pagesCutover.verifyPrevious } : {}),
                  ...(pagesCutover.verifyPreviousUntil !== undefined ? { pagesVerifyPreviousUntil: pagesCutover.verifyPreviousUntil } : {}),
                  ...(instagramCutover.verifyPrevious !== undefined ? { instagramVerifyPrevious: instagramCutover.verifyPrevious } : {}),
                  ...(instagramCutover.verifyPreviousUntil !== undefined ? { instagramVerifyPreviousUntil: instagramCutover.verifyPreviousUntil } : {}),
                  ...(threadsCutover.verifyPrevious !== undefined ? { threadsVerifyPrevious: threadsCutover.verifyPrevious } : {}),
                  ...(threadsCutover.verifyPreviousUntil !== undefined ? { threadsVerifyPreviousUntil: threadsCutover.verifyPreviousUntil } : {}),
                },
              }
            : {}),
          // WhatsApp Business webhook for customers' messages (conversation core, #3131): with the WhatsApp app secret and its verify token configured.
          ...(config.CHANNEL_WHATSAPP_APP_SECRET && config.CHANNEL_WHATSAPP_VERIFY_TOKEN
            ? {
                whatsappWebhook: {
                  appSecret: config.CHANNEL_WHATSAPP_APP_SECRET,
                  appSecretPrevious: config.CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS,
                  verifyToken: config.CHANNEL_WHATSAPP_VERIFY_TOKEN,
                  ...(whatsappCutover.verifyPrevious !== undefined ? { verifyPreviousSignatures: whatsappCutover.verifyPrevious } : {}),
                  ...(whatsappCutover.verifyPreviousUntil !== undefined ? { verifyPreviousUntil: whatsappCutover.verifyPreviousUntil } : {}),
                },
              }
            : {}),
          // MISA AMIS's callback (#3903): the route exists only where the ClientID, the HMAC key of its signature, is set.
          // The one address takes MISA ASP's results too (#4113), signed with ASP's own ClientID: each product's key that the deployment holds is tried, and the product of the key that verified the message goes with the result.
          ...(config.MISA_AMIS_CLIENT_ID || config.MISA_ASP_CLIENT_ID ? { misaAmisCallback: { keys: misaCallbackKeys(config) } } : {}),
          // The bank feed adapters that take signed notices (ADR-0039): the route exists only for these.
          bankFeedWebhooks: Object.fromEntries(
            Object.entries(bankFeedProviders({ sandbox: config.BANK_FEED_SANDBOX === 'true', sandboxWebhookSecret: config.BANK_FEED_SANDBOX_WEBHOOK_SECRET })).filter(([, p]) => p.verifyWebhook),
          ),
          // The adapters whose notices are signed with each customer's own secret (Tingee, #4203): the hook route exists only for these.
          // Only with a credential broker, as the worker's drain and nightly sweep of the stored notices need one (#4203): without it the route is not registered and no raw notice can be stored.
          bankFeedHooks: resolved.broker.id !== 'none' ? Object.fromEntries(Object.entries(bankFeedHostedOf(config)).filter(([, p]) => p.verifyHook && p.hookTimestampFresh)) : {},
          disbursementHooks: {
            ...(process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED === 'true'
              ? { disbursement_sandbox: createSandboxDisbursementProvider() }
              : {}),
            ...(resolved.broker.id !== 'none' && process.env.TINGEE_DISBURSEMENT_ENABLED === 'true'
              ? {
                  disbursement_tingee: createTingeeDisbursementProvider({
                    allowlistedFetch: hostBoundFetch(TINGEE_DISBURSEMENT_HOSTS),
                    ...(process.env.TINGEE_DISBURSEMENT_UAT === 'true' ? { host: TINGEE_DISBURSEMENT_UAT_HOST } : {}),
                  }),
                }
              : {}),
          } satisfies Readonly<Record<string, PaymentDisbursementProvider>>,
          paymentCollectionLiveHooks: resolved.broker.id !== 'none' ? paymentCollectionHostedOf(config) : {},
          // The marketplaces whose signed push the API stores for the worker (#4346, S2 of #4315): only the adapters this deployment runs (MARKETPLACE_PROVIDERS), and only with a credential broker, as the worker's relay needs one
          // to open the connection's secret: without it the route is not registered and no raw push can be stored.
          ...(resolved.broker.id !== 'none' ? { marketplacePush: { adapters: Object.keys(marketplaceProvidersOf(config)).filter(isMarketplacePushAdapter), apps: marketplacePartnerAppsOf(config) } } : {}),
          ...(config.GITHUB_APP_WEBHOOK_SECRET ? { githubWebhook: { appWebhookSecret: config.GITHUB_APP_WEBHOOK_SECRET, appWebhookSecretPrevious: config.GITHUB_APP_WEBHOOK_SECRET_PREVIOUS } } : {}),
          channels: (() => {
            const oauthHubClient = buildOAuthHubHttpClient(config);
            const messengerAiConfig =
              config.AI_BASE_URL && config.AI_MODEL
                ? { baseURL: config.AI_BASE_URL, apiKey: config.AI_API_KEY ?? null, model: config.AI_MODEL, supportsStructuredOutputs: config.AI_STRUCTURED_OUTPUTS === 'true', maxRetries: config.AI_MAX_RETRIES }
                : null;
            const mailProvisioning = sharedMailProvisioning;
            return { broker: resolved.broker, sandbox: config.CHANNEL_SANDBOX === 'true', bankFeedSandbox: config.BANK_FEED_SANDBOX === 'true', bankFeedHosted: bankFeedHostedOf(config), einvoiceProviders: einvoiceProvidersOf(config), marketplaceProviders: marketplaceProvidersOf(config), marketplaceStockWritebackProviders: Object.keys(marketplaceStockWritersOf(config)), marketplaceAppPush: Object.keys(marketplacePartnerAppsOf(config)), misaAmis: Boolean(config.MISA_AMIS_CLIENT_ID), misaAsp: Boolean(config.MISA_ASP_CLIENT_ID), ...(config.MISA_AMIS_CLIENT_ID ? { misaAmisProbeClient: misaAmisClientOf(config, probeAmisTransport()) } : {}), ...(config.MISA_ASP_CLIENT_ID ? { misaAspProbeClient: misaAspClientOf(config, probeAmisTransport()) } : {}), misaAmisPush: Boolean(config.MISA_AMIS_CLIENT_ID) && config.MISA_AMIS_PUSH === 'on', misaAspPush: Boolean(config.MISA_ASP_CLIENT_ID) && config.MISA_ASP_PUSH === 'on', emailSenderCheck: Boolean(config.INBOUND_AUTHSERV_ID), mailProvisioning, mailDns: createDnsRecordReader(), mailProvisioningDefaults: { mxTarget: config.MAIL_PROVISION_MX_TARGET, spfInclude: config.MAIL_PROVISION_SPF_INCLUDE }, adsLaunchProviders: Object.keys(adWritersOf(config)), adsPlatforms: adPlatformsOf(config), adsWriteAppShared: adsWriteAppsShared(config), bluesky: config.CHANNEL_BLUESKY === 'true', telegram: config.CHANNEL_TELEGRAM === 'true', mastodon: config.CHANNEL_MASTODON === 'true', discord: config.CHANNEL_DISCORD === 'true', wordpress: config.CHANNEL_WORDPRESS === 'true', ...(whatsappApp(config) && config.CHANNEL_WHATSAPP_VERIFY_TOKEN ? { whatsapp: whatsappApp(config) } : {}), connectors: channelConnectors(config), ...(oauthHubClient ? { oauthHub: oauthHubClient } : {}), calendars: calendarAdapters(config, resolved.broker.id !== 'none'), meetingPlatforms: meetingPlatformsOf(config), ...(worker && workerUrl && resolved.broker.id !== 'none' ? { meetingHubCreator: { create: (req) => requireMeetingHubCreator().create(req), update: (req) => requireMeetingHubCreator().update(req), cancel: (req) => requireMeetingHubCreator().cancel(req) } } : {}), github: createGithubClient({ transport: githubTransport(), ...(config.GITHUB_APP_ID && config.GITHUB_APP_PRIVATE_KEY ? { app: { appId: config.GITHUB_APP_ID, privateKeyPem: config.GITHUB_APP_PRIVATE_KEY } } : {}), ...(config.GITHUB_APP_CLIENT_ID && config.GITHUB_APP_CLIENT_SECRET ? { appOAuth: { clientId: config.GITHUB_APP_CLIENT_ID, clientSecret: config.GITHUB_APP_CLIENT_SECRET } } : {}) }), gitlab: createGitlabClient({ transport: createGitlabTransport() }), bitbucket: createBitbucketClient({ transport: createBitbucketTransport() }), mailProviders: sharedMailProviders, publicUrl: appUrl(config), apiUrl: config.PUBLIC_URL, ...(config.MEDIA_PEXELS_API_KEY ? { stockPhotos: createPexels({ apiKey: config.MEDIA_PEXELS_API_KEY, store }) } : {}), mediaUrls: createMediaUrls({ store }), ...(vapid ? { push: { publicKey: vapid.publicKey } } : {}), ...(resolved.nativePush ? { nativePush: true } : {}), ...(resolved.emailWriter ? { emailWriter: resolved.emailWriter } : {}), ...(messengerAiConfig ? { messengerVyResponder: (prompt: Readonly<{ system: string; user: string }>, signal: AbortSignal) => generateMessengerVyReplyText(messengerAiConfig, prompt, signal), projectTriageThreadAi: createProjectTriageThreadAi(messengerAiConfig), mailAi: createMailAiPort(messengerAiConfig) } : {}) };
          })(),
          ...(stream ? { stream } : {}),
          ...(resolved.externalAgentChat ? { externalAgentChat: resolved.externalAgentChat } : {}),
          ...(resolved.agentProvisioning ? { agentProvisioning: resolved.agentProvisioning } : {}),
          ...(resolved.externalAgentConnectors ? { externalAgentConnectors: resolved.externalAgentConnectors } : {}),
          // An API process of its own waits in /readyz for its workers' build (#1952); the single "all" process is its
          // own worker, so it has none to wait for.
          workerBuildCheck: role === 'api',
        });
        const server = serve({ fetch: app.fetch, port: config.PORT, hostname: config.HOST });
        // A 2 GB meeting upload needs more than Node's default 300 s to arrive (#2780); every request body is guarded against a stall.
        configureUploadTimeouts(server as unknown as Server, { requestTimeoutSeconds: config.MEDIA_UPLOAD_REQUEST_TIMEOUT_S });
        console.log(`[api] listening on ${config.HOST}:${config.PORT}`);
        stops.push(async () => {
          await resolved.externalAgentChat?.close?.();
          await resolved.agentProvisioning?.close?.();
          await resolved.externalAgentConnectors?.close?.();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        });
        // Stopped before the server (stops run in reverse): open streams would keep server.close() waiting.
        const hub = stream?.hub;
        if (hub) {
          stops.push(() => hub.stop());
          hub.start();
        }
      }

      if (worker && workerUrl && extractUrl) {
        if (!api && unsubscribeKeyRing.isLocalDevFallback) {
          // A split worker without a configured key must not sign URLs with a process-local ephemeral key the API cannot verify.
          setUnsubscribeKeyRing({ current: null, keys: unsubscribeKeyRing.keys, isLocalDevFallback: true });
        }
        console.log(`[extract] parsing in crove-extract at ${new URL(extractUrl).host}`);
        // The instance the heartbeat names is in every system audit row this worker writes (#1951), cut to what fits in
        // the connections' application_name, so both name it alike.
        const instance = hostname().slice(0, 50);
        const { pool, db, runtime, invalidateBillingOrg: invalidateWorkerBillingOrg } = buildRuntime(workerUrl, workerApplicationName(instance), config.WORKER_DATABASE_POOL_MAX, 'worker', resolved.partyTaxLookup);
        stops.push(() => pool.end());
        await assertRlsEnforced(pool);
        await assertSystemContextAccess(pool, 'granted');
        if (resolved.broker.id !== 'none') {
          meetingHubCreatorImpl = createMeetingHubCreator({
            runtime,
            broker: resolved.broker,
            adapters: meetingPlatformsOf(config),
          });
        }
        // The WORM archive (#891): an S3 archive without Object Lock stops the worker before it writes anything.
        const archiveStore = createArchiveStore(config);
        await archiveStore.assertObjectLock?.();
        console.log(`[archive] ${archiveStore.describe()}`);
        stops.push(
          await startWorker({
            connectionString: workerUrl,
            workerDb: db,
            runtime,
            instance,
            store,
            extractor: resolved.ai,
            conversationWriter: resolved.conversationWriter,
            agentProvisioning: resolved.agentProvisioning,
            coworkerVision: config.externalAgentGateway?.visionEnabled === true,
            adsCampaignWriter: resolved.adsCampaignWriter,
            adsAutopilotNoteWriter: resolved.adsAutopilotNoteWriter,
            adsCreativeWriter: resolved.adsCreativeWriter,
            dyBundleWriter: resolved.dyBundleWriter,
            emailReplyOptOutWriter: resolved.emailReplyOptOutWriter,
            bookingBriefReader: resolved.inboxReader?.meetingBrief ? { meetingBrief: resolved.inboxReader.meetingBrief.bind(resolved.inboxReader) } : null,
            retainerRenewalWriter: resolved.inboxReader?.retainerRenewalWords ? { retainerRenewalWords: resolved.inboxReader.retainerRenewalWords.bind(resolved.inboxReader) } : null,
            meetingsBriefWriter: resolved.summaryModel ? createMeetingsBriefWriter(resolved.summaryModel) : null,
            vyRoutineWriter: resolved.vyRoutineWriter,
            flowAiRunner: resolved.flowAiRunner,
            meetingsSummaryWriter: summaryEnabled(config) && resolved.summaryModel ? createMeetingsSummaryWriter(resolved.summaryModel) : null,
            extract: createExtractClient({ url: extractUrl, concurrency: extractConcurrency(config) }),
            inboundDomain: config.INBOUND_DOMAIN ?? null,
            revoker: resolved.identity.revoker,
            refusalTallyRetentionDays: config.REFUSAL_TALLY_RETENTION_DAYS,
            build: { id: config.LUDY_BUILD ?? null, time: config.LUDY_BUILD_TIME ?? null },
            agentPrograms: { ...financeAgentPrograms, ...socialAgentPrograms, ...crmAgentPrograms },
            exportSealer: exportSealer(config),
            exportRetentionDays: config.EXPORT_RETENTION_DAYS,
            evidenceLockDays: config.EVIDENCE_LOCK_DAYS,
            // The audio of a video-only platform recording (C2a, #3306): crove-media extracts it; without MEDIA_URL the extractor is not configured and such a recording fails `no_audio`.
            meetingsImportExtractor: mediaAudioExtractorFor(config.MEDIA_URL, config.MEDIA_CALL_TIMEOUT_MS),
            ...(config.MEDIA_MAX_INPUT_BYTES ? { meetingsImportMediaInputBytes: config.MEDIA_MAX_INPUT_BYTES } : {}),
            channels: (() => {
              const oauthHubClient = buildOAuthHubHttpClient(config);
              const mailProviders = sharedMailProviders;
              const mailProvisioning = sharedMailProvisioning;
              return { broker: resolved.broker, einvoiceProviders: einvoiceProvidersOf(config), marketplaceProviders: marketplaceProvidersOf(config), marketplaceStockWriters: marketplaceStockWritersOf(config), marketplacePartnerApps: marketplacePartnerAppsOf(config), ...(config.MISA_AMIS_CLIENT_ID ? { misaAmis: misaAmisClientOf(config) as AmisClient, ...(config.MISA_AMIS_PUSH === 'on' ? { misaAmisPush: true } : {}) } : {}), ...(config.MISA_ASP_CLIENT_ID ? { misaAsp: misaAspClientOf(config) as AmisClient, ...(config.MISA_ASP_PUSH === 'on' ? { misaAspPush: true } : {}) } : {}), conversationHistory: config.CHANNEL_ZALO_HISTORY === 'true', facebookHistory: config.CHANNEL_FACEBOOK_HISTORY === 'true', threadsHistory: config.CHANNEL_THREADS_HISTORY === 'true', youtubeHistory: config.CHANNEL_YOUTUBE_HISTORY === 'true', googleBusinessHistory: config.CHANNEL_GOOGLE_BUSINESS_HISTORY === 'true', tiktokShopHistory: config.CHANNEL_TIKTOK_SHOP_HISTORY === 'true', conversationMediaHosts: zaloMediaHostsOf(config.CHANNEL_ZALO_MEDIA_HOSTS), conversationMediaHostsBy: { whatsapp: zaloMediaHostsOf(config.CHANNEL_WHATSAPP_MEDIA_HOSTS) }, conversationAdapters: channelConversationAdapters(config), publishers: channelPublishers(config), refreshers: channelRefreshers(config), ...(oauthHubClient ? { oauthHubRevoker: oauthHubClient } : {}), calendars: calendarAdapters(config, resolved.broker.id !== 'none'), meetingPlatforms: meetingPlatformsOf(config), shippingCarriers: { ghn: createGhnShippingAdapter(), ghtk: createGhtkShippingAdapter(), viettel_post: createViettelPostShippingAdapter() }, github: createGithubClient({ transport: githubTransport(), ...(config.GITHUB_APP_ID && config.GITHUB_APP_PRIVATE_KEY ? { app: { appId: config.GITHUB_APP_ID, privateKeyPem: config.GITHUB_APP_PRIVATE_KEY } } : {}) }), gitlab: createGitlabClient({ transport: createGitlabTransport() }), bitbucket: createBitbucketClient({ transport: createBitbucketTransport() }), mailProviders, mailProvisioning, bankFeeds: bankFeedProviders({ sandbox: config.BANK_FEED_SANDBOX === 'true', sandboxWebhookSecret: config.BANK_FEED_SANDBOX_WEBHOOK_SECRET }), bankFeedHosted: bankFeedHostedOf(config), paymentCollectionHosted: paymentCollectionHostedOf(config), ...(process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED === 'true' ? { paymentDisbursementSandbox: createSandboxDisbursementProvider() } : {}), ...(process.env.TINGEE_DISBURSEMENT_ENABLED === 'true' ? { paymentDisbursement: createTingeeDisbursementProvider({ allowlistedFetch: hostBoundFetch(TINGEE_DISBURSEMENT_HOSTS), ...(process.env.TINGEE_DISBURSEMENT_UAT === 'true' ? { host: TINGEE_DISBURSEMENT_UAT_HOST } : {}) }) } : {}), adPlatforms: adPlatformsOf(config), adRevokers: adRevokersOf(config), adWriters: adWritersOf(config), adPausers: adPausersOf(config), adActivators: adActivatorsOf(config), adManagers: adManagersOf(config), adStateReaders: adStateReadersOf(config) };
            })(),
            publicUrl: config.PUBLIC_URL,
            appUrl: appUrl(config),
            brand: config.BRAND_NAME,
            // Bounce reports reach this deployment only with both inbound settings (as for the invite mail).
            mail: { mailer: resolved.mail, templates: MAIL_TEMPLATES, brand: config.BRAND_NAME, bounceDomain: config.INBOUND_DOMAIN && config.INBOUND_SECRET ? config.INBOUND_DOMAIN : null, dns: createDnsRecordReader() },
            archive: { store: archiveStore, lagSeconds: config.ARCHIVE_LAG_SECONDS, restoreAlertDays: config.ARCHIVE_RESTORE_ALERT_DAYS },
            usageLimits: usageLimits(config),
            securityAlerts: alerts,
            aiPrice: {
              inputPerMTok: config.AI_PRICE_INPUT_PER_MTOK,
              outputPerMTok: config.AI_PRICE_OUTPUT_PER_MTOK,
              audioPerMinute: config.AI_PRICE_AUDIO_PER_MIN,
              imagePerUnit: config.AI_PRICE_IMAGE,
              defaultMonthlyBudget: config.AI_DEFAULT_MONTHLY_BUDGET ?? null,
              billingSnapshot: resolved.billing.snapshot
                ? (orgId) => resolved.billing.snapshot!(orgId)
                : SELF_HOST_BILLING_SNAPSHOT,
              billingCoworkerSnapshot: resolved.billing.snapshot
                ? (orgId) => resolved.billing.snapshot!(orgId)
                : async () => ({ kind: 'self_host' as const }),
              ...(config.BILLING_ENTITLEMENTS_URL ? { billingInvalidate: invalidateWorkerBillingOrg } : {}),
              billingCommercial: Boolean(config.BILLING_ENTITLEMENTS_URL),
              ...(config.BILLING_USAGE_REPORT_URL && config.BILLING_ENTITLEMENTS_KEY_ID && config.BILLING_ENTITLEMENTS_SECRET
                ? {
                    billingUsageReport: {
                      url: config.BILLING_USAGE_REPORT_URL,
                      keyId: config.BILLING_ENTITLEMENTS_KEY_ID,
                      secret: config.BILLING_ENTITLEMENTS_SECRET,
                    },
                  }
                : {}),
            },
            ...(transcribeEnabled(config) ? { meetingsTranscribe: { provider: { baseURL: config.TRANSCRIBE_BASE_URL as string, apiKey: resolveTranscribeApiKey(config), model: config.TRANSCRIBE_MODEL as string, mode: config.TRANSCRIBE_API_MODE }, measurer: mediaMeasurerFor(config.MEDIA_URL, config.MEDIA_CALL_TIMEOUT_MS) } } : {}),
            outboxLagPauseSeconds: config.OUTBOX_LAG_PAUSE_SECONDS,
            ...(vapid ? { push: { sender: createPushSender(vapid), brand: config.BRAND_NAME } } : {}),
            ...(resolved.nativePush ? { nativePush: resolved.nativePush } : {}),
          }),
        );
        // The worker watchdog (#894, plan §4.9): a loop blocked over 5 s for 30 s exits the process, which restarts.
        const stopWatchdog = startLagWatchdog({ thresholdMs: WORKER_LAG_EXIT_MS, sustainMs: WORKER_LAG_SUSTAIN_MS, exit: (code) => process.exit(code) });
        stops.push(async () => stopWatchdog());
      }
    } catch (error) {
      await stopAll();
      throw error;
    }
    return stopAll;
  }

  async function rebindExports(orgIds: readonly string[]): Promise<number> {
    // System commands need system context, which only the worker's login role may enter (External-tenant gate T5).
    const workerUrl = config.WORKER_DATABASE_URL;
    if (!workerUrl) throw new Error('WORKER_DATABASE_URL is required for exports-rebind; run it in the worker container');
    const { pool, runtime } = buildRuntime(workerUrl, 'crove-restore', config.WORKER_DATABASE_POOL_MAX);
    try {
      await assertRlsEnforced(pool);
      await assertSystemContextAccess(pool, 'granted');
      return await rebindOrgExports({ runtime, store: resolved.storage }, orgIds);
    } finally {
      await pool.end();
    }
  }

  // The operator's user-disable and user-enable roles (#985): the worker login is the only role that may execute
  // ludy_kernel.user_set_disabled and enter the system context the audit notes run in.
  async function setUserStatus(disabled: boolean, argv: readonly string[]): Promise<number> {
    const workerUrl = config.WORKER_DATABASE_URL;
    if (!workerUrl) throw new Error(`WORKER_DATABASE_URL is required for ${disabled ? 'user-disable' : 'user-enable'}; run it in the worker container`);
    const { pool, runtime } = buildRuntime(workerUrl, 'crove-operator', config.WORKER_DATABASE_POOL_MAX);
    try {
      await assertRlsEnforced(pool);
      await assertSystemContextAccess(pool, 'granted');
      return await runUserDisable({ runtime }, disabled, argv);
    } finally {
      // Best effort: a failure to close never hides the run's own outcome.
      await pool.end().catch((error: unknown) => console.error('[user-status] could not close the pool', error));
    }
  }

  // The operator's org-purge role (#1024): the worker login is the only role that may execute ludy_kernel.org_purge
  // and enter the system context the purge runs in. Its command deletes blobs and revokes hosted mail principals,
  // so only this runtime registers it.
  async function purgeOrg(argv: readonly string[]): Promise<number> {
    const workerUrl = config.WORKER_DATABASE_URL;
    if (!workerUrl) throw new Error('WORKER_DATABASE_URL is required for org-purge; run it in the worker container');
    const { pool, runtime } = buildRuntime(workerUrl, 'crove-operator', config.WORKER_DATABASE_POOL_MAX);
    const mailProvisioning: MailboxProvisioningAdapter =
      config.MAIL_PROVISION_PROVIDER === 'stalwart' && config.MAIL_PROVISION_ADMIN_URL && config.MAIL_PROVISION_ADMIN_TOKEN
        ? createMailboxProvisioningAdapter({
            provider: 'stalwart',
            adminUrl: config.MAIL_PROVISION_ADMIN_URL,
            auth: { type: 'bearer', token: config.MAIL_PROVISION_ADMIN_TOKEN },
            allowInsecureLocalHttp: isLocalUrl(config.PUBLIC_URL),
            allowPrivateHosts: isLocalUrl(config.PUBLIC_URL),
          })
        : createMailboxProvisioningAdapter({
            provider: config.MAIL_PROVISION_PROVIDER === 'external_imap' ? 'external_imap' : isLocalUrl(config.PUBLIC_URL) ? 'sandbox' : 'external_imap',
          });
    runtime.register({ commands: [orgPurgeCommand({ store: resolved.storage, mailProvisioning })] });
    try {
      await assertRlsEnforced(pool);
      await assertSystemContextAccess(pool, 'granted');
      return await runOrgPurge({ runtime, minDays: config.ORG_PURGE_MIN_DAYS }, argv);
    } finally {
      // Best effort: a failure to close never hides the run's own outcome.
      await pool.end().catch((error: unknown) => console.error('[org-purge] could not close the pool', error));
    }
  }

  // The restore-report role (#2007): the worker login is the only role that may read the archive hashes and execute
  // ludy_kernel.number_series_reseed, in the system context its command runs in. Only this runtime registers it.
  async function restoreReport(argv: readonly string[]): Promise<number> {
    const workerUrl = config.WORKER_DATABASE_URL;
    if (!workerUrl) throw new Error('WORKER_DATABASE_URL is required for restore-report; run it in the worker container');
    const { pool, db, runtime } = buildRuntime(workerUrl, 'crove-restore', config.WORKER_DATABASE_POOL_MAX);
    runtime.register({ commands: [numberReseedCommand()] });
    try {
      await assertRlsEnforced(pool);
      await assertSystemContextAccess(pool, 'granted');
      return await runRestoreReport({ db, store: createArchiveStore(config), runtime }, argv);
    } finally {
      // Best effort: a failure to close never hides the run's own outcome.
      await pool.end().catch((error: unknown) => console.error('[restore-report] could not close the pool', error));
    }
  }

  // The shred replay role (#2579, ADR-0017 section 8): after a restore, every meeting a shred reference of the archive store names is deleted again, and the
  // objects and file rows that leaves are removed. The worker does the same at start; this runs it on demand from the restore runbook.
  async function shredReplay(): Promise<number> {
    const workerUrl = config.WORKER_DATABASE_URL;
    if (!workerUrl) throw new Error('WORKER_DATABASE_URL is required for shred-replay; run it in the worker container');
    if (!config.LUDY_MODULES.includes('meetings')) {
      console.log('[shred-replay] the meetings module is not enabled here; nothing to replay');
      return 0;
    }
    const { pool, db, runtime } = buildRuntime(workerUrl, 'crove-restore', config.WORKER_DATABASE_POOL_MAX);
    try {
      await assertRlsEnforced(pool);
      await assertSystemContextAccess(pool, 'granted');
      const replay = await replayShreds({ runtime, workerDb: db, store: createArchiveStore(config) });
      // What the retention shredded since the restore point came back too: shred it again before anything else opens.
      const due = await runMeetingsRetention({ runtime, workerDb: db });
      const sweep = await sweepMeetingMedia({ runtime, workerDb: db, store: resolved.storage });
      return replay.failed > 0 || due.failed > 0 || sweep.failed > 0 ? 1 : 0;
    } finally {
      // Best effort: a failure to close never hides the run's own outcome.
      await pool.end().catch((error: unknown) => console.error('[shred-replay] could not close the pool', error));
    }
  }

  // Re-registers live Telegram webhooks under the current CREDENTIAL_KEY (#3150 item 1). Also runs automatically in the worker's reseal sweep.
  async function rekeyTelegramWebhooks(): Promise<number> {
    const workerUrl = config.WORKER_DATABASE_URL;
    if (!workerUrl) throw new Error('WORKER_DATABASE_URL is required for telegram-webhook-rekey; run it in the worker container');
    if (config.CHANNEL_TELEGRAM === 'true' && !config.PUBLIC_URL?.startsWith('https://')) {
      console.error('[telegram-webhook-rekey] skipped (PUBLIC_URL is not https); cannot verify Telegram webhooks');
      return 1;
    }
    const { pool, db, runtime } = buildRuntime(workerUrl, 'ludy-telegram-rekey', config.WORKER_DATABASE_POOL_MAX, 'worker');
    try {
      await assertRlsEnforced(pool);
      await assertSystemContextAccess(pool, 'granted');
      if (config.CHANNEL_TELEGRAM !== 'true') {
        const currentKeyId = (resolved.broker as { keyId?: string }).keyId;
        const left = await countTelegramWebhookRekeyLeft(db, currentKeyId);
        if (left.leftActive > 0) {
          console.error(`[telegram-webhook-rekey] skipped (Telegram channel disabled) while ${left.leftActive} active webhook(s) remain under an older key`);
          return 1;
        }
        console.log('[telegram-webhook-rekey] skipped (Telegram channel disabled; 0 active webhooks under older keys)');
        return 0;
      }
      const publishers = channelPublishers(config);
      const outcome = await runTelegramWebhookRekey({
        runtime,
        broker: resolved.broker,
        workerDb: db,
        adapter: (provider: string) => (Object.hasOwn(publishers, provider) ? publishers[provider]?.conversations : undefined),
        baseUrl: config.PUBLIC_URL,
        maxPages: 500,
      });
      if (outcome.skipped) {
        console.error(
          `[telegram-webhook-rekey] skipped (${outcome.skipReason ?? 'locked or unconfigured'}); did not verify remaining webhooks`,
        );
        return 1;
      }
      console.log(
        `[telegram-webhook-rekey] rekeyed ${outcome.rekeyed}, failed ${outcome.failed}; left under an older key: ${outcome.leftActive} active, ${outcome.leftInactive} to reconnect`,
      );
      if (outcome.failed > 0 || outcome.leftActive > 0) {
        console.error('[telegram-webhook-rekey] incomplete: keep CREDENTIAL_KEY_PREVIOUS until failed = 0 and leftActive = 0');
        return 1;
      }
      return 0;
    } finally {
      await pool.end().catch((error: unknown) => console.error('[telegram-webhook-rekey] could not close the pool', error));
    }
  }

  return { config, modules: config.LUDY_MODULES, adapters: resolved, start, rebindExports, setUserStatus, purgeOrg, restoreReport, shredReplay, rekeyTelegramWebhooks };
}

// The Social writer as the API uses it: drafts, rewrites, hashtags, post ideas (#1181) and period summaries (#1237) as
// they are, and with an image-capable model (AI_VISION) an image's alt text from its stored bytes, read and checked
// like a download (#817), never more of them than the file row records (#1126), and a draft from the post's photos
// (#1191), each read the same way, one after another, before the one model call.
export function socialDrafter(writer: NonNullable<KernelAdapters['writer']>, store: BlobStore | null): SocialDrafter {
  const describe = writer.describeImage?.bind(writer);
  return {
    draft: (request) => writer.draft(request),
    rewrite: (request) => writer.rewrite(request),
    ...(writer.hashtags ? { hashtags: writer.hashtags.bind(writer) } : {}),
    ...(writer.ideas ? { ideas: writer.ideas.bind(writer) } : {}),
    ...(writer.summary ? { summary: writer.summary.bind(writer) } : {}),
    ...(writer.triageListening ? { triageListening: writer.triageListening.bind(writer) } : {}),
    ...(writer.draftLandingPage ? { draftLandingPage: writer.draftLandingPage.bind(writer) } : {}),
    ...(writer.draftLandingCatalogCopy ? { draftLandingCatalogCopy: writer.draftLandingCatalogCopy.bind(writer) } : {}),
    ...(writer.draftLandingFlashCopy ? { draftLandingFlashCopy: writer.draftLandingFlashCopy.bind(writer) } : {}),
    ...(writer.draftCampaignQrCopy ? { draftCampaignQrCopy: writer.draftCampaignQrCopy.bind(writer) } : {}),
    ...(writer.draftMarketingCampaignKit ? { draftMarketingCampaignKit: writer.draftMarketingCampaignKit.bind(writer) } : {}),
    ...(writer.summarizeMarketingCampaignRoi ? { summarizeMarketingCampaignRoi: writer.summarizeMarketingCampaignRoi.bind(writer) } : {}),
    ...(writer.analyzeAdsConversionHealth ? { analyzeAdsConversionHealth: writer.analyzeAdsConversionHealth.bind(writer) } : {}),
    ...(writer.draftAdsAutopilotCampaign ? { draftAdsAutopilotCampaign: writer.draftAdsAutopilotCampaign.bind(writer) } : {}),
    ...(writer.analyzeAdsOptimization ? { analyzeAdsOptimization: writer.analyzeAdsOptimization.bind(writer) } : {}),
    ...(writer.draftPromoCopy ? { draftPromoCopy: writer.draftPromoCopy.bind(writer) } : {}),
    ...(writer.draftTestimonialQuote ? { draftTestimonialQuote: writer.draftTestimonialQuote.bind(writer) } : {}),
    ...(writer.suggestLandingTestimonials ? { suggestLandingTestimonials: writer.suggestLandingTestimonials.bind(writer) } : {}),
    ...(writer.draftWorkshopPromo ? { draftWorkshopPromo: writer.draftWorkshopPromo.bind(writer) } : {}),
    ...(writer.suggestLabels ? { suggestLabels: writer.suggestLabels.bind(writer) } : {}),
    ...(writer.analyzeInboxBottlenecks ? { analyzeInboxBottlenecks: writer.analyzeInboxBottlenecks.bind(writer) } : {}),
    ...(writer.mineFaqSuggestions ? { mineFaqSuggestions: writer.mineFaqSuggestions.bind(writer) } : {}),
    ...(writer.mineCommentRuleSuggestions ? { mineCommentRuleSuggestions: writer.mineCommentRuleSuggestions.bind(writer) } : {}),
    ...(store && describe
      ? { describeStored: async (file, mime, language, maxChars) => describe({ image: await readVerified(store, file, file.sizeBytes), mime, language, maxChars: maxChars ?? null }) }
      : {}),
    ...(store
      ? {
          draftStored: async (request, images) => {
            const read: { image: Uint8Array; mime: string }[] = [];
            for (const i of images) read.push({ image: await readVerified(store, i.file, i.file.sizeBytes), mime: i.mime });
            return writer.draft({ ...request, images: read });
          },
        }
      : {}),
  };
}

// The open-source defaults, built from configuration: Supabase Auth identity (ADR-0028), any OpenAI-compatible
// endpoint for AI, local disk or S3-compatible storage, SMTP for mail. No DOS service.
export function defaultAdapters(config: Config): KernelAdapters {
  const aiConfig =
    config.AI_BASE_URL && config.AI_MODEL
      ? { baseURL: config.AI_BASE_URL, apiKey: config.AI_API_KEY ?? null, model: config.AI_MODEL, supportsStructuredOutputs: config.AI_STRUCTURED_OUTPUTS === 'true', maxRetries: config.AI_MAX_RETRIES }
      : null;
  return {
    identity: {
      sessions: createSessionStatusSource(config.AUTH_SESSION_CHECK, config.AUTH_OAUTH_CLIENT_ID ?? null),
      authenticator: (db) => createAuthenticator(config, db),
      revoker: createSessionRevoker(config),
    },
    ai: aiConfig ? new InvoiceExtractor(aiConfig) : null,
    writer: aiConfig ? new SocialWriter(aiConfig) : null,
    emailWriter: aiConfig ? new EmailWriter(aiConfig) : null,
    scheduler: aiConfig ? new SchedulingReader(aiConfig) : null,
    conversationWriter: aiConfig ? new ConversationWriter(aiConfig) : null,
    today: aiConfig ? new TodayWriter(aiConfig) : null,
    weekly: aiConfig ? new WeeklyWriter(aiConfig) : null,
    adsCampaignWriter: aiConfig ? new AdsCampaignWriter(aiConfig) : null,
    adsAutopilotNoteWriter: aiConfig ? new AdsAutopilotNoteWriter(aiConfig) : null,
    vyRoutineWriter: aiConfig
      ? {
          ...createVyRoutineWriter(aiConfig),
          triageMail: createMailAiPort(aiConfig).triageThread,
        }
      : null,
    flowAiRunner: aiConfig ? createFlowAiWriter(aiConfig) : null,
    adsCreativeWriter: aiConfig ? new AdsCreativeWriter({ ...aiConfig, ...(config.AI_IMAGE_MODEL ? { imageModel: config.AI_IMAGE_MODEL } : {}) }) : null,
    dyBundleWriter: aiConfig ? new DyBundleWriter(aiConfig) : null,
    emailReplyOptOutWriter: aiConfig ? new EmailReplyOptOutWriter(aiConfig) : null,
    inboxReader: aiConfig ? new InboxReader(aiConfig) : null,
    summaryModel: aiConfig ? summaryModelPort(aiConfig) : null,
    signAi: aiConfig ? new SignAiReader(aiConfig) : null,
    // API and worker build the same store from config; with STORAGE=s3 they share no volume (T7).
    storage: createBlobStore(config),
    // SMTP from SMTP_*; without SMTP_HOST, the log fallback.
    mail: createMailer(config),
    // crove-local: the vault keyed by CREDENTIAL_KEY or CREDENTIAL_KEY_FILE; none without a key (ADR-0025).
    broker: createCredentialBroker(config),
    billing:
      config.BILLING_ENTITLEMENTS_URL &&
      config.BILLING_ENTITLEMENTS_KEY_ID &&
      config.BILLING_ENTITLEMENTS_SECRET &&
      config.BILLING_AI_CURRENCY
        ? createHttpBillingAdapter({
            baseUrl: config.BILLING_ENTITLEMENTS_URL,
            keyId: config.BILLING_ENTITLEMENTS_KEY_ID,
            secret: config.BILLING_ENTITLEMENTS_SECRET,
            ...(config.BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID && config.BILLING_ENTITLEMENTS_PREVIOUS_SECRET
              ? {
                  previousKeyId: config.BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID,
                  previousSecret: config.BILLING_ENTITLEMENTS_PREVIOUS_SECRET,
                }
              : {}),
            aiCurrency: config.BILLING_AI_CURRENCY,
          })
        : selfHostBilling,
    externalAgentChat: config.externalAgentGateway ? createExternalAgentHttpClient(config.externalAgentGateway) : NOOP_EXTERNAL_AGENT_CHAT_PORT,
    externalAgentConnectors: config.externalAgentGateway
      ? createExternalAgentConnectorsHttpClient(config.externalAgentGateway)
      : NOOP_EXTERNAL_AGENT_CONNECTORS_PORT,
    agentProvisioning: config.externalAgentGateway ? createAgentProvisioningHttpClient(config.externalAgentGateway) : NOOP_AGENT_PROVISIONING_PORT,
    signHashAnchor: resolveHashAnchorProviderFromConfig(config),
  };
}

// The worker's detective security alerts (#996): the thresholds, and the prober's webhook when it is set. A webhook the
// prober would refuse (a Telegram one without its chat id) is reported once and the alerts stay in the log.
function securityAlerts(config: Config): { target: WebhookTarget | null; thresholds: SecurityThresholds } {
  const thresholds: SecurityThresholds = {
    windowSeconds: config.SECURITY_ALERT_WINDOW_SECONDS,
    orgThreshold: config.SECURITY_ALERT_ORG_THRESHOLD,
    refusalThreshold: config.SECURITY_ALERT_REFUSAL_THRESHOLD,
    repeatSeconds: config.SECURITY_ALERT_REPEAT_MINUTES * 60,
  };
  try {
    const target = webhookTarget(
      {
        ALERT_WEBHOOK_URL: config.ALERT_WEBHOOK_URL,
        ALERT_WEBHOOK_FORMAT: config.ALERT_WEBHOOK_FORMAT,
        ALERT_TELEGRAM_CHAT_ID: config.ALERT_TELEGRAM_CHAT_ID,
        ALERT_INSTANCE: config.ALERT_INSTANCE,
        PUBLIC_URL: config.PUBLIC_URL,
      },
      'security alerts',
    );
    return { target, thresholds };
  } catch (error) {
    console.error(`[security] ALERT ${error instanceof Error ? error.message : String(error)}; security and operational alerts go to the log only`);
    return { target: null, thresholds };
  }
}
