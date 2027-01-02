// Worker: relays the outbox into pg-boss queues and runs jobs.
import { hostname } from 'node:os';
import { CompiledQuery, sql, type Transaction } from 'kysely';
import pg from 'pg';
import { PgBoss, type Db as BossDb, type SendOptions } from 'pg-boss';
import type { Database, Db } from '@ludy/db';
import { CRM_DOSSIER_REQUESTED_EVENT, CRM_QUOTE_PUBLIC_DECLINED_EVENT, CRM_QUOTE_SELF_ACCEPTED_EVENT, FLOW_EVENT_TRIGGER_EVENTS, HR_NOTIFYING_EVENTS, isBankFeedProviderId, MINUTES_PUBLISHED_EVENT, PAYMENT_COLLECTION_RECEIVED_EVENT, PROJECT_AUTOMATION_GOAL_FANOUT_MAX, PROJECT_AUTOMATION_WAKE_EVENT, PROPOSAL_DECIDED_EVENT, SOCIAL_CATALOG_ITEM_RESTOCKED_EVENT, SUMMARY_READY_EVENT, TRACKER_ALERT_EVENT, vietnamToday, zConversationCampaignReplyRecordedEvent, zConversationInboundRecordedEvent, zDyBundleGenerateRequestedEvent, zEmailReplyAiClassifyRequestedEvent, type FlowEventTriggerEvent } from '@ludy/kernel-contract';
import { DomainError, SUBJECT_WRAP_INFO, SubjectVault, inboundKey, moduleOffOf, parseSealed, type AgentProgram, type BlobStore, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { KERNEL_NOTIFYING_EVENTS, PUSH_EVENTS, MCP_ENGAGE_READS_NOTICE_SWEEP_MS, MCP_PROPOSAL_NOTICE_SWEEP_MS, PROPOSAL_NUDGE_SWEEP_MS, TODAY_MAIL_SWEEP_MS, TaxLookupLimiter, runAgentWake, sweepMcpEngageReadsNotices, sweepMcpProposalNotices, sweepProposalNudges, sweepTodayMail, type BillingSnapshotPort, type CoworkerBillingSnapshotPort, type SealedChannelCredential, type UsageLimits, type ZaloBroadcastBeginResult } from '@ludy/kernel';
import { NOOP_AGENT_PROVISIONING_PORT, aiDocumentFailure, type AdsAutopilotNoteWriter, type AdsCampaignWriter, type AdsCreativeWriter, type AgentProvisioningPort, type ConversationWriter, type DyBundleWriter, type EmailReplyOptOutWriter, type FlowAiRunner, type InboxReader, type InvoiceReader, type VyRoutineWriter } from '@ludy/agent';
import { isPosProviderId, type CalendarAdapter, type ConversationAdapter, type MeetingPlatformAdapter, type OAuthHubSlug, type PosApiConnectorOptions, type Publisher, type Refresher, type ShippingCarrierAdapter, type ShippingCarrierId } from '@ludy/channel';
import { runPosConnectionSync, runPosConnectionTest, zPosJob, type PosJob } from './pos-job.ts';
import { isWhatsAppTemplateStubAllowed, type OrderShipmentWorkerPayload, type ShippingCarrierTestPayload } from '@ludy/mod-crm';
import { postMessage, type WebhookTarget } from './alert.ts';
import {
  ADS_CONVERSION_DELIVER_EXPIRE_SECONDS,
  ADS_CONVERSION_SWEEP_CRON,
  ADS_CONVERSION_SWEEP_EXPIRE_SECONDS,
  runAdsConversionDeliver,
  runAdsConversionEnqueue,
  runAdsConversionSweep,
  type AdsConversionDeliverJob,
  type AdsConversionEnqueueJob,
} from './ads-conversions.ts';
import { HUB_REVOKE_SWEEP_MS, REFRESH_SWEEP_MS, refreshChannels, sweepChannelHubRevokes } from './channel-refresh.ts';
import { RESEAL_SWEEP_MS, resealCredentials, unopenableKeysLog } from './credential-reseal.ts';
import { runHrChatRemindersSweep, runHrChatSweep } from './hr-chat-sweep.ts';
import {
  HR_CERTIFICATE_RENEWAL_SWEEP_MS,
  HR_NOTIFICATION_REMINDERS_SWEEP_MS,
  runHrCertificateRenewalSweep,
  runHrNotificationRemindersSweep,
} from './hr-notification-sweep.ts';
import { resealSubjectKeys, unopenableSubjectKeysLog } from './subject-key-reseal.ts';
import type { ExtractClient } from '@ludy/extract-contract';
import { DOCUMENT_REQUEST_REMINDER_SWEEP_MS, EINVOICE_DUE_PAGE, FINANCE_NOTIFYING_EVENTS, isLiveTingeeDisbursementEnabled, isMisaChannelProvider, isSandboxDisbursementEnabled, MARKETPLACE_POLL_DUE_PAGE, PERIOD_CLOSING_SWEEP_MS, einvoiceDue, marketplacePollDue, type MarketplaceProvider, type MarketplaceStockWriter, extractAndPropose, readMarketplaceFile, readMarketplaceIncomeFile, importPortalList, readStatementFile, recordExtractionFailure, recordStatementReadFailure, recordPortalListFailure, sweepFinanceDocumentRequestReminders, sweepPeriodClosing } from '@ludy/mod-finance';
import { resolveCanonicalVnBankCode } from '@ludy/l10n-vn';
import { assertDisbursementItem, type PaymentDisbursementProvider } from '@ludy/payment-disbursement';
import { DISBURSEMENT_HOOK_CLAIM_LIMIT, type DisbursementHookClaimedNotice } from './payment-disbursement-webhook.ts';
import { SIGN_NOTIFYING_EVENTS } from '@ludy/mod-sign';
import { ACCOUNT_SWEEP_MS, CHANNEL_AVATAR_SYNC_BATCH_MAX, CHAT_ALERT_TEST_EVENT, CHAT_ALERTING_EVENTS, DIGEST_SWEEP_MS, EVERGREEN_SWEEP_MS, EXTERNAL_SWEEP_MS, FEED_SWEEP_MS, LATE_ID_SWEEP_MS, LISTENING_SWEEP_MS, MAX_EDIT_AUTO_ATTEMPTS, METRICS_SWEEP_MS, NOTIFYING_EVENTS, NOTIFY_WHEN_OFF_EVENT, PUBLISH_STALE_SECONDS, QUEUE_LOW_SWEEP_MS, RECURRING_SWEEP_MS, REMINDER_SWEEP_MS, REPORT_SCHEDULE_SWEEP_MS, runChannelOptionJob, runCommentJob, runPublishJob, runEditJob, runRemoveJob, runThreadJob, sweepAccounts, sweepDigests, sweepEvergreen, sweepExternalPosts, sweepLateIds, sweepMetrics, sweepQueueLow, sweepRecurring, sweepReminders, sweepAssignmentReminders, sweepReportSchedules, REMOVE_READY, REMOVE_SWEEP_MS, REMOVE_WATCH_AFTER_MS, isProvider, runRemoveWatch, sweepRemovals } from '@ludy/mod-social';
import { runChannelAvatarSyncJob } from './channel-avatar-sync.ts';
import { sweepConversationFaqMining } from './inbox-faq-mining.ts';
import { sweepConversationCommentMining } from './inbox-comment-mining.ts';
import { sweepFeeds } from './feeds.ts';
import { sweepSocialListening } from './social-listening-worker.ts';
import { SECURITY_SWEEP_MS, sweepSecuritySignals, type SecurityThresholds } from './security-signals.ts';
import { BACK_PRESSURE_CHECK_MS, DEFAULT_OUTBOX_LAG_PAUSE_SECONDS, PausableWork, checkBackPressure, outboxLagSeconds } from './back-pressure.ts';
import { DEAD_LETTER_WORK, pruneInboxItems, takeDeadLetter } from './dead-letter.ts';
import { ChatAlertSender } from './chat-alerts.ts';
import { archiveSource, expandArchive, recordArchiveFailure, type ArchiveSource } from './archive.ts';
import { backfillImageSizes, IMAGE_SIZE_SWEEP_MS } from './image-size-backfill.ts';
import {
  MAIL_INLINE_RECLASSIFY_SWEEP_MS,
  reclassifyUnusedMailInlineImages,
  type MailInlineReclassifyState,
} from './mail-inline-reclassify.ts';
import { EVIDENCE_HOLD_SWEEP_MS, runEvidenceHolds } from './evidence-hold.ts';
import { PROJECTS_RECURRING_SWEEP_MS, sweepProjectsRecurring } from './projects-recurring-worker.ts';
import { PROJECTS_RETAINER_SWEEP_MS, sweepProjectsRetainerCycles } from './projects-retainer-worker.ts';
import { PROJECTS_SOP_PLAYBOOK_SWEEP_MS, sweepProjectsSopPlaybooks } from './projects-playbook-worker.ts';
import { PROJECTS_COMMS_SCHEDULED_SWEEP_MS, sweepProjectsCommsScheduled } from './projects-comms-worker.ts';
import { ROADMAP_ANNOUNCEMENT_NOTIFY_EVENT, dispatchRoadmapAnnouncementNotifications, sweepRoadmapOtpCleanup } from './projects-roadmap-worker.ts';
import { sweepPortalOtpCleanup } from './projects-portal-worker.ts';
import {
  runProjectsPortalZnsDeliverJob,
  sweepProjectsPortalNotificationOverdue,
  sweepProjectsPortalZnsStale,
  type ProjectsPortalZnsDeliverJob,
} from './projects-portal-notify-worker.ts';
import { wakeProjectsAutomation } from './mcp-wake-projects.ts';
import {
  PROJECTS_AUTOMATION_OVERDUE_CRON,
  PROJECTS_AUTOMATION_OVERDUE_EXPIRE_SECONDS,
  esignAcceptanceRecoveryEventId,
  recoverProjectsEsignAcceptances,
  runProjectsAutomationDispatchJob,
  runProjectsAutomationWebhookJob,
  sweepMeetingActionItemOverdue,
  sweepProjectsAutomationDueSoon,
  sweepProjectsAutomationOverdue,
  type ProjectsAutomationDispatchJob,
  type ProjectsAutomationWebhookJob,
} from './projects-automations-worker.ts';
import {
  AUTOMATION_FLOW_SCHEDULE_CRON,
  AUTOMATION_FLOW_SCHEDULE_TZ,
  nextAutomationFlowDeferral,
  runAutomationFlowJob,
  sweepAutomationFlowRetention,
  sweepAutomationFlowSchedules,
  type AutomationFlowRunJob,
} from './automation-flows-worker.ts';
import {
  runAutomationFlowAiJob,
  type AutomationFlowAiJob,
} from './automation-flows-ai-worker.ts';
import {
  PROJECTS_GITHUB_OUTBOUND_RETRY_LIMIT,
  PROJECTS_GITHUB_OUTBOUND_SWEEP_CRON,
  PROJECTS_GITHUB_OUTBOUND_SWEEP_EXPIRE_SECONDS,
  PROJECTS_GITHUB_WEBHOOK_SWEEP_CRON,
  PROJECTS_GITHUB_WEBHOOK_SWEEP_EXPIRE_SECONDS,
  hasGithubOutboundWork,
  hasGithubWebhookWork,
  processGithubWebhookBatch,
  projectsGithubHydrateJobOptions,
  projectsGithubOutboundJobOptions,
  runGithubAgentTransitionEnqueue,
  runGithubHydrateJob,
  runGithubOutboundJob,
  runGithubOutboundSweep,
  type ProjectsGithubHydrateJob,
  type ProjectsGithubOutboundJob,
  type ProjectsGithubSweepJob,
} from './projects-github-worker.ts';
import type { BitbucketClient, GithubClient, GitlabClient } from '@ludy/github';
import { processInboundEmail, type InboundJob } from './inbound.ts';
import { mailEventJob, processMailEvent, type MailEventJob, type MailEventRow, type OrgMailEventRow } from './mail-events.ts';
import { EMAIL_CAMPAIGN_SWEEP_MS, sweepEmailCampaigns } from './email-campaigns.ts';
import { runEmailCampaignReplyAi, runEmailCampaignReplyEval, type EmailCampaignReplyAiJob, type EmailCampaignReplyEvalJob } from './email-reply-worker.ts';
import { EMAIL_JOURNEY_SWEEP_MS, sweepEmailJourneys } from './email-journeys.ts';
import { EMAIL_SEQUENCE_SWEEP_MS, sweepEmailSequences } from './email-sequences.ts';
import { MAIL_BULK_GAP_MS, MAIL_BULK_QUEUE, MAIL_SEND_QUEUE, MAIL_SWEEP_MS, mailErrorCode, purgeMail, runMailJob, sweepMail, type MailJob, type MailQueueDeps } from './mail-queue.ts';
import {
  createSentCopyScheduler,
  runMailAiTriageJob,
  runMailRevokeJob,
  runMailSendJob,
  runMailSyncJob,
  type MailAiTriageFn,
  type MailAiTriageJob,
  type MailProvidersBundle,
  type MailRevokeJob,
  type MailSendJob,
  type MailSyncJob,
} from './mail-worker.ts';
import { MISSING_INVOICE_SWEEP_MS, sweepMissingInvoiceReminders } from './missing-invoice-mail.ts';
import { ExportSealer } from './export-seal.ts';
import {
  REP_MAILBOX_EXTRACT_COALESCE_SECONDS,
  runRepMailboxExtractJob,
  runRepMailboxSyncJob,
  syncDueRepMailboxes,
  type RepMailboxExtractJob,
  type RepMailboxSyncJob,
} from './rep-mailbox-sync.ts';
import { AVAILABLE_MODULES } from './config.ts';
import { JOB_SCHEMA, QUEUES, SOCIAL_PUBLISH_QUEUES, socialPublishQueue } from './jobs-schema.ts';
import { systemMeter } from './ai-meter.ts';
import {
  BILLING_OVERAGE_SWEEP_MS,
  sweepBillingOverageReports,
  type BillingOverageReportConfig,
} from './billing-overage-worker.ts';
import {
  BILLING_COWORKER_RECONCILE_SWEEP_MS,
  reconcileOrgCoworkers,
  sweepBillingCoworkerReconciliation,
  type BillingCoworkerReconcileCursor,
} from './billing-coworker-worker.ts';
import { startBillingInvalidateListener, type BillingInvalidateListener } from './billing-invalidate.ts';
import { jobGroup, jobKey, systemJobKey } from './job-keys.ts';
import { runLinkPreviewJob } from './link-preview.ts';
import { runPushJob, type PushSender } from './web-push.ts';
import { NATIVE_PUSH_SWEEP_MS, enqueueNativePushes, runNativePushJob, type NativePushJob, type NativePushSender } from './native-push.ts';
import { DEFAULT_EXPORT_RETENTION_DAYS, runOrgExport } from './org-export.ts';
import { archiveOutbox } from './outbox-retention.ts';
import { RETENTION_CRON, RETENTION_TZ, expireExports, runRetention, sweepCoworkerOrphanBlobs, sweepExpiredCoworkerAttachments, sweepInboundBlobs, sweepMessengerOrphanBlobs, sweepOrgOrphanBlobs, sweepStaging, sweepTmpBlobs } from './retention.ts';
import {
  VY_ROUTINE_SWEEP_CRON,
  VY_ROUTINE_SWEEP_EXPIRE_SECONDS,
  sweepVyRoutines,
} from './vy-routines-worker.ts';
import {
  FINANCE_RECURRING_SALES_CRON,
  FINANCE_RECURRING_SALES_TZ,
  sweepFinanceRecurringSales,
} from './finance-recurring-sales-worker.ts';
import { pruneMarketplaceColumnChecks, runMarketplacePurge, runMarketplaceRetention } from './marketplace-retention.ts';
import { MAX_STOCK_PUSH_ROUNDS, runMarketplaceStockPush, type MarketplaceStockPushJob } from './marketplace-stock-push-job.ts';
import { runBankStatementRetention } from './bank-statement-retention.ts';
import { meetingsTranscribeBusyDeferral, runMeetingsTranscribe, shouldAutoTranscribeRecordedMedia, type MeetingsSummaryWriter, type MeetingsTranscribeDeps, type MeetingsTranscribeJob } from './meetings-transcribe.ts';
import { runMeetingsLiveNotes, type MeetingsLiveNotesDeps, type MeetingsLiveNotesJob } from './meetings-live-notes.ts';
import { createShredRefSync, pruneStaleBriefDrafts, pruneStaleCalendarAgenda, replayShreds, runMeetingsRetention, sweepMeetingMedia } from './meetings-retention.ts';
import { CRM_BOOKING_DEPOSIT_EXPIRE_CRON, CRM_BOOKING_PREP_CRON, CRM_DEAL_STALE_CRON, CRM_ENRICHMENT_SWEEP_CRON, CRM_IMPORT_EXPIRE_CRON, CRM_RETAINER_RENEWAL_CRON, CRM_SHIPMENT_STALE_CRON, CRM_SHIPMENT_TRACK_CRON, CRM_WHATSAPP_TEMPLATE_STALE_CRON, CRM_ZNS_STALE_CRON, listPendingShipmentQuotes, raiseCrmNextSteps, sweepBookingDepositExpiry, sweepBookingPrep, sweepBookingPrepEnded, sweepCrmEnrichmentBatches, sweepCrmImports, sweepCrmLeadScoreDecay, sweepCrmRetainerRenewals, sweepCrmShipmentPii, sweepDyStaleDealTriage, sweepExpiredDyBundles, sweepPendingQuoteSelfAccepts, sweepPreMeetingBriefs, sweepPreMeetingBriefsExpired, sweepShipmentTracking, sweepStaleOrderShipments, sweepStaleWhatsAppTemplateQueued, sweepStaleZnsQueued } from './crm-worker.ts';
import { runDyBundleEval, runDyBundleGenerate, type DyBundleEvalJob, type DyBundleGenerateJob } from './dy-bundle-worker.ts';
import { runCrmEnrichmentBatchJob } from './crm-enrichment-batch.ts';
import { createCompanyWebsiteProbeService } from './crm-enrichment-website.ts';
import { MEMBER_VY_SWEEP_CRON, MEMBER_VY_SWEEP_EXPIRE_SECONDS, MEMBER_VY_SWEEP_TZ, sweepMemberVyFormerMembers, sweepMemberVyResults } from './member-vy-worker.ts';
import { MEMBER_VY_RUNS_SWEEP_CRON, runMemberVyRunsSweep } from './member-vy-runs-sweep.ts';
import { COWORKER_PROVISION_SWEEP_CRON, COWORKER_PROVISION_SWEEP_EXPIRE_SECONDS, createCoworkerProvisionBackoff, sweepCoworkerProvisioning } from './coworker-provision-worker.ts';
import { WAKE_JOB_EXPIRE_SECONDS, WAKE_RETRY_DELAY_SECONDS, WAKE_RETRY_LIMIT, runWakeDelivery, type WakeJob } from './mcp-wake.ts';
import { wakeMinutesPublished } from './mcp-wake-minutes.ts';
import { wakeDossierRequested } from './mcp-wake-dossier.ts';
import { wakeCatalogRestocked } from './mcp-wake-restock.ts';
import { finalizeQuotePublicDeclineAndWake, finalizeQuoteSelfAcceptAndWake } from './mcp-wake-quote.ts';
import { wakeProposalDecided } from './mcp-wake-proposal.ts';
import { MCP_WAKE_SWEEP_CRON, MCP_WAKE_SWEEP_EXPIRE_SECONDS, runWakeSweep } from './mcp-wake-sweep.ts';
import { engageWakeFeed } from './mcp-wake-engage.ts';
import { runMeetingHookDelivery, type MeetingHookJob } from './meeting-hook.ts';
import { MEETINGS_MORNING_CRON, runMeetingsMorningSweep } from './meetings-morning.ts';
import { MEETINGS_WEEKLY_CRON, runMeetingsWeeklySweep } from './meetings-weekly.ts';
import {
  BRIEF_LINES_NIGHTLY_MAX_BATCHES,
  BRIEF_LINES_SWEEP_MAX_BATCHES,
  MEETINGS_BRIEF_DAILY_CRON,
  drainExpiredMorningBriefLines,
  drainExpiredSummaryMailPreviews,
  runMeetingsBriefDailySweep,
  type MeetingsBriefWriter,
} from './meetings-brief-daily.ts';
import { MEETINGS_SERIES_NUDGE_CRON, runMeetingsSeriesNudgeSweep } from './meetings-series-nudge.ts';
import { MEETING_HOOK_SWEEP_CRON, MEETING_HOOK_SWEEP_EXPIRE_SECONDS, runMeetingHookSweep } from './meeting-hook-sweep.ts';
import type { MediaAudioExtractor } from './meetings-extract.ts';
import { MEETINGS_IMPORT_CONCURRENCY, MEETINGS_IMPORT_EXPIRE_SECONDS, MEETINGS_IMPORT_RETRY_LIMIT, runMeetingsImport, type MeetingsImportJob } from './meetings-import.ts';
import { meetingPlatformRefreshCommand } from './meeting-platform-credential.ts';
import { MEETINGS_IMPORT_SWEEP_CRON, MEETINGS_IMPORT_SWEEP_EXPIRE_SECONDS, runMeetingsImportSweep } from './meetings-import-sweep.ts';
import { CHAT_JOB_EXPIRE_SECONDS, CHAT_RETRY_DELAY_SECONDS, CHAT_RETRY_LIMIT, runMeetingChat, type ChatJob } from './meeting-chat-job.ts';
import { MEETING_CHAT_SWEEP_CRON, MEETING_CHAT_SWEEP_EXPIRE_SECONDS, runMeetingChatSweep } from './meeting-chat-sweep.ts';
import { NOTES_REMIND_CRON, NOTES_TRASH_CRON, NOTES_TRASH_TZ, queueNoteAttachmentExtract, queueNotesMemberPurge, queueNotesTodoFeedRevoke, requestDueNoteAttachmentExtracts, runNoteAttachmentExtract, runNotesMemberPurge, runNotesTodoFeedRevoke, sweepNoteAttachmentBlobs, sweepNoteShareOtpCleanup, sweepNotesFormerMembers, sweepNotesReminders, sweepNotesTrash, type NotesAttachmentExtractJob, type NotesMemberPurgeJob, type NotesTodoFeedRevokeJob } from './notes-worker.ts';
import { sweepProjectTaskAttachmentBlobs } from './projects-attachments-worker.ts';
import { sweepMessengerAttachmentBlobs, sweepMessengerDraftAttachments } from './messenger-attachments-worker.ts';
import { HR_CV_RETRY_LIMIT, runHrCvExtractJob, type HrCvExtractJob } from './hr-cv-worker.ts';
import { runCoworkerAttachmentExtractJob, type CoworkerAttachmentExtractJob } from './coworker-chat-attachments.ts';
import { runMisaCatalogSyncJob, type MisaCatalogSyncJob } from './finance-misa-catalog.ts';
import { MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT, runMeetingsTranscriptExtractJob, type MeetingsTranscriptExtractJob } from './meeting-transcript-extract-worker.ts';
import {
  SIGN_DOCX_RETRY_LIMIT,
  isSignDocxConvertJob,
  isSignDocxMergeJob,
  runSignDocxConvertJob,
  runSignDocxMergeJob,
  type SignDocxConvertJob,
  type SignDocxMergeJob,
} from './sign-docx-worker.ts';
import {
  SIGN_DRIVE_IMPORT_RETRY_LIMIT,
  isSignDriveImportJob,
  runSignDriveImportJob,
  type SignDriveImportJob,
} from './sign-drive-worker.ts';
import {
  SIGN_BULK_JOB_RETRY_LIMIT,
  runSignBulkDispatchJob,
  type SignBulkDispatchJob,
} from './sign-bulk-worker.ts';
import {
  SIGN_CLEANUP_CRON,
  SIGN_EXPIRE_SWEEP_CRON,
  SIGN_JOB_RETRY_LIMIT,
  isSignEnvelopeDocumentInspectJob,
  isSignTemplateDocumentInspectJob,
  isSignTemplateInspectJob,
  runSignCaReconcileJob,
  runSignPdfInspectJob,
  runSignPdfSealCscJob,
  runSignPdfSealJob,
  sweepSignBlobs,
  sweepSignCleanup,
  sweepSignExpire,
  sweepSignPendingKycWork,
  sweepSignPendingWork,
  sweepSignPreExpiryReminders,
  sweepSignCadenceReminders,
  sweepSignScheduledSends,
  sweepSignInstallmentReminders,
  type SignCaReconcileJob,
  type SignEnvelopeDocumentInspectJob,
  type SignEnvelopeJob,
  type SignKycAttachmentInspectJob,
  type SignPdfInspectJob,
  type SignTemplateDocumentInspectJob,
  type SignTemplateInspectJob,
} from './sign-worker.ts';
import {
  SIGN_VAULT_BACKFILL_SWEEP_MS,
  backfillSignVaultPageText,
  isSignVaultPageIndexJob,
  runSignVaultPageIndexJob,
  type SignVaultBackfillState,
  type SignVaultPageIndexJob,
} from './sign-vault-backfill.ts';
import {
  SIGN_HOOK_SWEEP_CRON,
  SIGN_HOOK_SWEEP_EXPIRE_SECONDS,
  runSignHookDelivery,
  runSignHookSweep,
  type SignHookJob,
} from './sign-hook.ts';
import {
  EMAIL_HOOK_SWEEP_CRON,
  EMAIL_HOOK_SWEEP_EXPIRE_SECONDS,
  runEmailHookDelivery,
  runEmailHookSweep,
  type EmailHookJob,
} from './email-hook.ts';
import {
  MESSENGER_HOOK_SWEEP_CRON,
  MESSENGER_HOOK_SWEEP_EXPIRE_SECONDS,
  runMessengerHookDelivery,
  runMessengerHookSweep,
  type MessengerHookJob,
} from './messenger-hook.ts';
import { runSignSmsDelivery, type SignMessagingDeliverJob } from './sign-messaging.ts';
import type { SignMessagingDeliveryReadResult } from '@ludy/mod-sign';
import {
  SIGN_ANCHOR_JOB_EXPIRE_SECONDS,
  SIGN_ANCHOR_RETRY_DELAY_SECONDS,
  SIGN_ANCHOR_RETRY_LIMIT,
  SIGN_ANCHOR_SWEEP_CRON,
  SIGN_ANCHOR_SWEEP_EXPIRE_SECONDS,
  getSignHashAnchorProvider,
  runSignAnchorSubmit,
  runSignAnchorSweep,
  type SignAnchorSubmitJob,
} from './sign-anchor.ts';
import {
  PERIOD_BALANCE_VERIFY_CRON,
  runPeriodBalanceReconciliation,
  type PeriodBalanceReconciliationOptions,
  type PeriodBalanceReconciliationResult,
} from './period-balance.ts';
import {
  CLOSING_DOSSIER_RETRY_LIMIT,
  runClosingDossierPdfJob,
  type ClosingDossierPdfJob,
} from './finance-closing-dossier-worker.ts';
import { runYearArchive } from './year-archive.ts';
import {
  ARCHIVE_VERIFY_CRON,
  ARCHIVE_WRITE_CRON,
  runNightlyVerification,
  writeArchive,
  type ArchiveStore,
} from './worm.ts';
import type { SessionRevoker, SignOutTarget } from './sessions.ts';
import { withJobLogContext } from './log.ts';
import { DraftBudget } from './ai-draft-limit.ts';
import { opsAlert } from './ops-alert.ts';
import { BANK_FEEDS_DUE_PAGE, bankFeedsDue, pruneBankFeedListings, runBankFeedSync, sweepStaleBankFeedListings, type BankFeedSyncJob } from './bank-feed-sync.ts';
import { runEInvoiceIssue, type EInvoiceIssueJob } from './einvoice-issue-job.ts';
import { marketplaceJobKind, runMarketplaceAuthorize, runMarketplacePoll, runMarketplaceTest, zMarketplaceJob, type MarketplacePollJob } from './marketplace-poll-job.ts';
import { runMarketplaceColumns, type MarketplaceColumnsJob } from './marketplace-columns-job.ts';
import { runMisaAmisItemLookup, runMisaAmisItemLookupExpire, type MisaAmisItemLookupJob } from './misa-amis-item-lookup-job.ts';
import { runMisaAmisMatch, type MisaAmisMatchJob } from './misa-amis-match-job.ts';
import { runMisaAmisTest, type MisaAmisTestJob } from './misa-amis-test-job.ts';
import { pushFollowUp, pushGiveUp, pushPressKeyTail, runMisaAmisPush, type MisaAmisPushJob } from './misa-amis-push-job.ts';
import { runAdsLaunch, type AdsLaunchJob } from './ads-launch.ts';
import { runAdsActivate, type AdsActivateJob } from './ads-activate.ts';
import { runAdsManage, type AdsManageJob } from './ads-manage.ts';
import { runAdsStateSync } from './ads-state.ts';
import { pruneAdsStateReads } from './ads-state-prune.ts';
import { runAdsPause, type AdsPauseJob } from './ads-pause.ts';
import { runAdsRevoke } from './ads-revoke.ts';
import { ADS_DUE_PAGE, adsDue, pruneAdsRuns, runAdsSync, type AdsSyncJob } from './ads-sync.ts';
import { enqueueAdsAutoboostOrgs, runAdsAutoboostForOrg, type AdsAutoboostJob } from './ads-autoboost.ts';
import { enqueueAdsAutopilotOrgs, runAdsAutopilotForOrg, type AdsAutopilotJob } from './ads-autopilot.ts';
import { runEmailDomainChecks } from './email-domain-check.ts';
import { runMailDomainChecks } from './mail-domain-check.ts';
import { runMailHostedRevokeJob, type MailHostedRevokeJob } from './mail-hosted-revoke.ts';
import type { MailboxProvisioningAdapter } from '@ludy/mail';
import { HELD_SWEEP_MS, holdEvents, planHolds, releaseHeld, releaseHeldOfOrg, type SweepCursor } from './outbox-hold.ts';
import { failUnaskable, runAdsCampaignDraft, sweepAdsCampaignRequests, type AdsCampaignDraftJob } from './ads-worker.ts';
import { runAdsCreative, sweepAdsCreativeRequests, type AdsCreativeJob } from './ads-creative-worker.ts';
import { failAttachmentAiUnconfigured, failUndraftable, failUnsendableZaloBroadcast, reconcileTelegramDisplacements, rekeyTelegramWebhooks, requestDueConversationDrafts, resetAttachmentAiUnconfigured, purgeInboundFirstSeen, sweepConversationComposing, sweepConversationDrafts, runConversationAttachmentAi, runConversationDraft, type ConversationAttachmentAiJob, type ConversationDraftJob, dueConversationAttachments, dueConversationSync, failChatHook, failUnsendable, requestConversationAttachments, requestConversationSync, purgeExpiredConversations, runConversationAttachment, runConversationDeletions, runConversationIntake, runConversationJob, runConversationSync, runTelegramChatHook, sweepConversationBlobs, sweepStaleHides, sweepStaleReplies, sweepStaleZaloBroadcasts, type ConversationAttachmentJob, type ConversationChatJob, type ConversationJob, type ConversationSyncJob } from './conversations-worker.ts';
import { createLiveGuard, runLiveCheck } from './calendar-live.ts';
import { CALENDAR_SYNC_SWEEP_MS, runCalendarWriteBack, syncCalendars, type CalendarWriteBackJob } from './calendar-sync.ts';
import { BANK_FEED_NOTICE_CLAIM, claimBankFeedNotices } from './bank-feed-webhook.ts';
import { BANK_FEED_HOOK_CLAIM, claimBankFeedHookBatch, rejectBankFeedHook, sweepBankFeedHookNotices, verifyBankFeedHookNotices } from './bank-feed-hook.ts';
import {
  PAYMENT_COLLECTION_HOOK_CLAIM,
  claimPaymentCollectionHookBatch,
  rejectPaymentCollectionHook,
  sweepPaymentCollectionHookNotices,
} from './payment-collection-webhook.ts';
import {
  runPaymentCollectionDispatch,
  verifyAndRecordPaymentCollectionHookNotices,
  type PaymentCollectionDispatchJob,
} from './payment-collection-worker.ts';
import type { PaymentCollectionProvider } from '@ludy/payment-collection';
import type { PartnerApp } from './marketplace-partner-app.ts';
import { MARKETPLACE_HOOK_CLAIM, MARKETPLACE_PUSH_SLOT_SECONDS, claimMarketplaceHookNotices, rejectMarketplaceHook, sweepMarketplaceHookNotices, verifyMarketplaceHookNotices } from './marketplace-push-relay.ts';
import { runAdsDeletions } from './ads-deletion.ts';
import { runMisaAmisCallbacks } from './misa-amis-callback-relay.ts';
import type { BankFeedProvider } from '@ludy/bank-feed';
import type { EInvoiceProvider } from '@ludy/einvoice';
import type { AmisClient } from '@ludy/misa-amis';
import type { AdActivator, AdManager, AdPauser, AdPlatform, AdRevoker, AdStateReader, LaunchWriter } from '@ludy/ad-platform';

const SOCIAL_PUBLISH_RETRY_LIMIT = 2;
// The worker looks for due variants this often; a post goes out within this long of its time.
export const SOCIAL_SWEEP_MS = 15_000;
const SOCIAL_SWEEP_LIMIT = 500;
// Agent proposal events and the system command that acts on each (ADR-0029 section 6): the command reads the event
// from the outbox; the job carries only its id.
const AGENT_PROPOSAL_COMMANDS: Readonly<Record<string, string>> = {
  'kernel.agent.proposal_requested': 'kernel.agent.proposal.create',
  'kernel.agent.proposal_approved': 'kernel.agent.proposal.approve',
};
const AGENT_RETRY_LIMIT = 3;
const SOCIAL_NOTIFY_RETRY_LIMIT = 3;
// The watch of a planned takedown (#937) that ran too early tries again 1, 2, 4, 8 and 16 minutes later, past the
// stale limit of a remove job that started up to half an hour late.
const REMOVE_WATCH_RETRY_LIMIT = 5;
// In-app notifications of the kernel and finance (#671): the dispatch command of the module whose event it is.
export const NOTIFY_COMMANDS: ReadonlyMap<string, { module: string; command: string }> = new Map<string, { module: string; command: string }>([
  ...KERNEL_NOTIFYING_EVENTS.map((type): [string, { module: string; command: string }] => [type, { module: 'kernel', command: 'kernel.notification.dispatch' }]),
  ...FINANCE_NOTIFYING_EVENTS.map((type): [string, { module: string; command: string }] => [type, { module: 'finance', command: 'finance.notification.dispatch' }]),
  ...SIGN_NOTIFYING_EVENTS.map((type): [string, { module: string; command: string }] => [type, { module: 'sign', command: 'sign.notification.dispatch' }]),
  ...HR_NOTIFYING_EVENTS.map((type): [string, { module: string; command: string }] => [type, { module: 'hr', command: 'hr.notification.dispatch' }]),
  // The recorder's "minutes draft ready" notice and its mail (#3730).
  [SUMMARY_READY_EVENT, { module: 'meetings', command: 'meetings.summary.ready_notice' }],
  // A tracked word in the minutes of a new meeting, for the members who opted in and read it (#4873).
  [TRACKER_ALERT_EVENT, { module: 'meetings', command: 'meetings.tracker.alert_notice' }],
]);
const NOTIFY_RETRY_LIMIT = 3;
// A booking's confirmation (#1318): a failure retries soon, since the visitor's page is waiting on it.
const BOOKING_RETRY_LIMIT = 3;
const HR_NOTIFYING_SET: ReadonlySet<string> = new Set(HR_NOTIFYING_EVENTS);
const FLOW_EVENT_TRIGGER_SET: ReadonlySet<string> = new Set(FLOW_EVENT_TRIGGER_EVENTS);
const NOTIFYING: ReadonlySet<string> = new Set(NOTIFYING_EVENTS);
// Team chat alerts (#863): one job per alerting event, never retried. pg-boss refuses a second job with the same
// singleton key in the same slot of this many seconds, even once the first is done, so a relay batch sent again after a
// failed claim does not queue the event twice.
const CHAT_ALERTING: ReadonlySet<string> = new Set(CHAT_ALERTING_EVENTS);
const CHAT_ALERT_SINGLETON_SECONDS = 3600;
// An owner's test line: one job per org in a slot this short, on top of the API's few a minute.
const CHAT_ALERT_TEST_SINGLETON_SECONDS = 10;
// Every 10 minutes the worker wakes agents whose wake-up is still pending and that can run now
// (ludy_kernel.agent_wakeups_due): a run refused earlier by the daily cap, a kill switch or a budget that has since
// lifted, or blocked by a run left live by a crashed worker. Agents still capped, switched off, out of budget or of a
// module this deployment does not enable are left out, so the sweep writes no refused start for them.
export const AGENT_SWEEP_CRON = '*/10 * * * *';
const AGENT_SWEEP_LIMIT = 200;
const AI_BUDGET_SWEEP_LIMIT = 200;

function sendAgentWake(boss: JobSender, orgId: string, agentId: string) {
  return boss.send(QUEUES.agentWake, { orgId, agentId } satisfies AgentWakeJob, {
    singletonKey: jobKey(orgId, QUEUES.agentWake, agentId),
    retryLimit: AGENT_RETRY_LIMIT,
    retryDelay: 20,
    retryBackoff: true,
  });
}
const EXTRACT_RETRY_LIMIT = 3;
export const EXTRACT_POLL_SECONDS = 0.5;

// Extract jobs this worker runs at once (#2119): the extract client's own slots toward the sandbox (EXTRACT_WORKER_CONCURRENCY,
// capped by the sandbox's EXTRACT_CONCURRENCY in config.ts), 1 for a client that names none. pg-boss starts that many
// workers on the queue, each taking one job at a time, so never more run at once. The AI call of a PDF or a photo is what
// they overlap; the sandbox calls inside them wait for a slot in the client.
export function extractWorkers(extract: ExtractClient): number {
  return Math.max(1, Math.floor(extract.concurrency ?? 1));
}
const INBOUND_RETRY_LIMIT = 3;
const MAIL_EVENT_RETRY_LIMIT = 5;
const SIGN_OUT_RETRY_LIMIT = 5;
const ORG_EXPORT_RETRY_LIMIT = 3;
// The prober alerts when the freshest heartbeat is older than PROBER_MAX_HEARTBEAT_AGE_SECONDS (default 120).
export const HEARTBEAT_INTERVAL_MS = 30_000;
// Refusal tally windows (issue #162) older than the retention are deleted by the daily retention job, in batches.
export const DEFAULT_REFUSAL_TALLY_RETENTION_DAYS = 7;
const REFUSAL_TALLY_PRUNE_BATCH = 10_000;
// Days of ludy_kernel.security_event windows kept (plan §4.9: 30 days).
export const SECURITY_EVENT_RETENTION_DAYS = 30;
const SECURITY_EVENT_PRUNE_BATCH = 10_000;
// The per-call AI ledger (ludy_kernel.ai_step, #7279, plan section 8) is kept 180 days; the nightly retention job deletes older rows in batches.
export const AI_STEP_RETENTION_DAYS = 180;
const AI_STEP_PRUNE_BATCH = 10_000;

interface InboundRow {
  seq: string;
  blob_id: string;
  raw_sha256: string;
  size_bytes: string;
  recipient: string;
}

type BookingJob =
  | {
      orgId: string;
      bookingId: string;
      // A visitor's ask from a manage link (#1319); without it, the job confirms the booking.
      requestId?: string;
    }
  // A member who left the org or whose role changed (#1382): their booking feed may need revoking.
  | { orgId: string; memberEventId: string };

// A booking waiting for its Google Meet (C7, #1375), or checking host Meet readiness after human deposit confirmation (#12388).
interface BookingMeetJob {
  orgId: string;
  bookingId: string;
  action?: 'check_meet' | 'timeout';
}
// How long a booking may wait for its Meet before it goes on without one (the mails wait for the outcome).
const BOOKING_MEET_WAIT_SECONDS = 180;

interface BookingRemindJob {
  orgId: string;
  bookingId: string;
  startsAt: string;
  lead: '24h' | '1h';
}

interface BookingZnsRemindJob {
  orgId: string;
  sendId: string;
  noticeType?: string;
}

interface WhatsAppTemplateSendJob {
  orgId: string;
  sendId: string;
}

interface CrmEnrichmentBatchJob {
  orgId: string;
  runId: string;
}

type OrderZnsAutoJob =
  | {
      kind?: 'order_notice';
      orgId: string;
      orderId: string;
      noticeType: 'order_confirmed' | 'order_shipped' | 'order_delivered';
      shipmentId?: string | null;
    }
  | {
      kind: 'cap_check';
      orgId: string;
    };

// The reminders before a booking (#1319): how long before it each goes out.
const BOOKING_REMINDERS: ReadonlyArray<{ lead: BookingRemindJob['lead']; ms: number }> = [
  { lead: '24h', ms: 24 * 3_600_000 },
  { lead: '1h', ms: 3_600_000 },
];

interface AgentWakeJob {
  orgId: string;
  agentId: string;
}

interface AgentDispatchJob {
  orgId: string;
  eventId: string;
}

interface LinkPreviewJob {
  orgId: string;
  previewId: string;
}
const LINK_PREVIEW_RETRY_LIMIT = 2;

interface PushJob {
  orgId: string;
  notificationId: string;
}
// A push job may run this long (pg-boss expires it after): each post has its own 10-second deadline.
const PUSH_JOB_EXPIRE_SECONDS = 120;
// A kernel notification is pushed once in a day: a second job for it within this window is refused (the push service keeps a message a day at most).
const PUSH_SINGLETON_SECONDS = 86_400;

interface ChannelOptionJob {
  orgId: string;
  optionId: string;
}
interface ChannelAvatarJob {
  orgId: string;
  connectionIds?: string[];
}
const CHANNEL_OPTION_RETRY_LIMIT = 2;
// Lists one worker process reads at once (#1131); each holds at most one database connection at a time.
const CHANNEL_OPTION_WORKERS = 4;
// Jobs of the live booking check run at once in one worker process (#2172).
const BOOKING_LIVE_CONCURRENCY = 4;
// Outbound mail-send jobs run at once in one worker process (#13943).
const MAIL_SEND_CONCURRENCY = 4;

interface ExtractJob {
  orgId: string;
  fileId: string;
  version?: number;
}

interface OrgExportJob {
  orgId: string;
}

// A fiscal year's archive package (#922): the year and the command that asked for it.
interface YearArchiveJob {
  orgId: string;
  year: number;
  requestCommandId: string | null;
}
const YEAR_ARCHIVE_RETRY_LIMIT = 3;
// How often the meetings maintenance runs (#2579): shred references, and the objects and file rows of deleted meetings.
const MEETINGS_SWEEP_MS = 60_000;

interface PortalListJob {
  orgId: string;
  listId: string;
}
const PORTAL_LIST_RETRY_LIMIT = 3;
const MISA_CATALOG_SYNC_RETRY_LIMIT = 3;

export interface OutboxRow {
  seq: string;
  org_id: string;
  event_id: string;
  type: string;
  payload: Record<string, unknown>;
  actor_id?: string | null;
}

const EXTRACT_EVENTS: readonly string[] = ['kernel.file.ingested', 'kernel.file.reextract_requested'];

// Fair order on the extraction queue (#432, ADR-0035, docs/adr/0035-fair-extraction-order.md). Every org
// shares one extraction queue and one parser slot, and pg-boss fetches by priority first, then by creation order. Each
// extraction job is sent in its org's group with priority -n, n being how many extraction jobs of that org are already
// queued, retrying or running: the k-th waiting job of every org runs in round k. An org's 500-entry ZIP queues its
// entries at priorities 0 to -499, so another org's single upload, at priority 0, waits only for the job running and
// for other orgs' rank-0 jobs queued before it. Counted per relay batch, one query; jobs of the same org within the
// batch take the next ranks. Several worker processes count apart, so the order is fair to within their number.
export async function extractPriorities(db: Db, rows: readonly OutboxRow[]): Promise<Map<OutboxRow, number>> {
  const extracts = rows.filter((row) => EXTRACT_EVENTS.includes(row.type));
  const priorities = new Map<OutboxRow, number>();
  if (extracts.length === 0) return priorities;
  const groupIds = [...new Set(extracts.map((row) => row.org_id))].map((orgId) => jobGroup(orgId, QUEUES.extract).id);
  const { rows: counted } = await sql<{ group_id: string; n: number }>`
    SELECT group_id, count(*)::int AS n FROM ${sql.table(`${JOB_SCHEMA}.job`)}
    WHERE name = ${QUEUES.extract} AND state IN ('created', 'retry', 'active') AND group_id = ANY(${groupIds}::text[])
    GROUP BY group_id`.execute(db);
  const rank = new Map(counted.map((c) => [c.group_id, c.n]));
  for (const row of extracts) {
    const group = jobGroup(row.org_id, QUEUES.extract).id;
    const n = rank.get(group) ?? 0;
    priorities.set(row, -n);
    rank.set(group, n + 1);
  }
  return priorities;
}

// What the relay sends jobs with: pg-boss itself, or pg-boss on a relay batch's transaction (relayBatch).
export interface JobSender {
  send(name: string, data?: object | null, options?: SendOptions): Promise<string | null>;
}

// One relay batch (#1705): the claim and the jobs it sends commit or roll back together. claim runs on the transaction
// (an outbox, inbound or mail-event claim) and returns one step per claimed row; each step sends its jobs with the
// sender it is given, pg-boss inserting them on that same transaction through its db option. A failed step rolls the
// whole batch back, the claim and the jobs already sent, so the next pass relays the batch again and no job is queued
// twice, whatever the queue's policy. This is chosen over a singleton key per outbox row on every job: a standard
// queue's singleton key dedupes nothing, and a stately queue's only while the first job is still queued, so only the
// shared transaction rules out the second job on every queue and for every handler.
// Every step runs to its end before the transaction closes, and a send that reaches the database after that is
// refused, never run on the pooled connection outside the transaction. Sends go to the connection one at a time (pg
// would queue them, but deprecates query() on a client already running one).
// The events whose consumers keep a duty while their app is off (ADR-0053): the consumer's first runtime call is a command declared runsWhenOff, so it is
// never refused with MODULE_OFF. They never take the drop path below: a refusal there is a defect that must be loud, not a skipped event. A test pins that
// every command named here declares runsWhenOff (relay-app-off.test.ts).
export const KEEPING_EVENT_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  // A stop of ads, or a revocation, pauses the launches at the platform: spend stops whatever the switch says.
  'ads.pause.queued': ['ads.pause.begin', 'ads.pause.record', 'ads.pause.pending'],
  // A member who left or changed role: the booking feed, the to-do feed, the review and report links, private mail credentials and the private notes of a leaver go.
  'kernel.member.removed': ['crm.booking_feed.revoke_for_member', 'social.links.revoke_for_member', 'notes.member_items.purge', 'notes.todo_feed.revoke_for_member', 'mail.mailbox.revoke_for_member'],
  'kernel.member.role_changed': ['crm.booking_feed.revoke_for_member', 'social.links.revoke_for_member', 'notes.todo_feed.revoke_for_member'],
};

// The events a relay step may drop when its app is off: an allowlist, so a step added later (money, an approval, a keeping duty) is never dropped silently
// and a refusal there stays loud. Only the Ads campaign request can reach the drop today: its step runs a gated command of its own app.
export const DROPPABLE_EVENTS: ReadonlySet<string> = new Set(['ads.campaign.draft_queued']);

// One relay step with the stopgap for an app that is off (ADR-0053): a step whose runtime call is refused with MODULE_OFF is dropped, with a line that
// names the event id, its type and the app and never the payload, instead of rolling back the whole claimed batch and wedging the relay for every
// org (a refused step threw out of relayBatch, and the next pass claimed the same batch again). This is a stopgap: holding such an event until the
// app is back on is the outbox hold of slice (c), C3, which replaces the drop. A keeping event is never dropped.
export function relayStep(
  row: { org_id: string; event_id: string; type: string },
  step: (boss: JobSender) => Promise<unknown>,
  log: (line: string) => void = (line) => console.warn(line),
): (boss: JobSender) => Promise<unknown> {
  return async (boss) => {
    try {
      return await step(boss);
    } catch (error) {
      const off = moduleOffOf(error);
      if (off === null || !DROPPABLE_EVENTS.has(row.type)) throw error;
      log(`[relay] event ${row.event_id.slice(0, 8)} (${row.type}) dropped: ${off} is off for org ${row.org_id.slice(0, 8)}`);
      return null;
    }
  };
}

export const BALANCE_CONFIRM_TRIAGE_RETRY_LIMIT = 3;
export const BALANCE_CONFIRM_TRIAGE_MIN_RETRY_WINDOW_MS = 30_000;
const BALANCE_CONFIRM_TRIAGE_MAX_TRACKED = 1000;
const BALANCE_CONFIRM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BALANCE_CONFIRM_SKIP_CODES: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'BALANCE_CONFIRMATION_NOT_DISPUTED',
]);

export interface BalanceConfirmTriageAttempt {
  readonly count: number;
  readonly firstFailedAt: number;
}

function sanitizeTriageErrorCode(error: unknown): string {
  if (error instanceof DomainError && error.code) {
    const normalized = error.code.toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 64);
    if (normalized.length > 0) return normalized;
  }
  return 'TRIAGE_FAILED';
}

function isPermanentTriage4xx(error: unknown): error is DomainError {
  return (
    error instanceof DomainError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 409 &&
    error.status !== 429
  );
}

// Relay handler for finance.balance_confirmation.disputed (#9888, #14429).
// Because triage runs directly from the outbox relay (zero new pg-boss queue/migration),
// retryable failures rethrow until both BALANCE_CONFIRM_TRIAGE_RETRY_LIMIT attempts and
// BALANCE_CONFIRM_TRIAGE_MIN_RETRY_WINDOW_MS elapsed time are reached so brief locks/blips
// never prematurely fail triage; once exhausted (or on a permanent non-retryable 4xx,
// including FORBIDDEN/42501 from missing grants inside triage), it persists
// triage_status='failed' via the system-only command without an idempotencyKey (the
// handler's atomic WHERE triage_status IN ('none', 'pending') guard is already idempotent,
// avoiding IDEMPOTENCY_MISMATCH if a redelivered event fails with a different errorCode).
// Exhausted entries stay in `attempts` until the caller confirms `relayBatch` committed
// (preventing a staggered-failure livelock where another rejecting step rolls back the batch
// and resets an already-marked event's retry window).
export async function relayBalanceConfirmationDispute(
  runtime: Pick<Runtime, 'execute'>,
  row: { org_id: string; event_id: string; payload: Record<string, unknown> },
  attempts: Map<string, BalanceConfirmTriageAttempt>,
  options: {
    maxAttempts?: number;
    minRetryWindowMs?: number;
    maxTracked?: number;
    now?: () => number;
    logWarn?: (line: string) => void;
    logError?: (line: string) => void;
  } = {},
): Promise<'triaged' | 'failed' | 'skipped'> {
  const maxAttempts = options.maxAttempts ?? BALANCE_CONFIRM_TRIAGE_RETRY_LIMIT;
  const minRetryWindowMs = options.minRetryWindowMs ?? BALANCE_CONFIRM_TRIAGE_MIN_RETRY_WINDOW_MS;
  const maxTracked = options.maxTracked ?? BALANCE_CONFIRM_TRIAGE_MAX_TRACKED;
  const now = options.now ?? (() => Date.now());
  const logWarn = options.logWarn ?? ((line: string) => console.warn(line));
  const logError = options.logError ?? ((line: string) => console.error(line));
  const rawRequestId =
    typeof row.payload.requestId === 'string'
      ? row.payload.requestId
      : typeof row.payload.request_id === 'string'
        ? row.payload.request_id
        : null;
  if (!rawRequestId || !BALANCE_CONFIRM_UUID_RE.test(rawRequestId)) {
    logWarn(
      `[balance-confirm-triage] event ${row.event_id.slice(0, 8)} org ${row.org_id.slice(0, 8)} skipped: invalid requestId`,
    );
    return 'skipped';
  }
  const actor = { type: 'system', component: 'finance.balance_confirmation' } as const;
  try {
    await runtime.execute(
      'finance.balance_confirmation.triage_dispute',
      { requestId: rawRequestId },
      {
        actor,
        orgId: row.org_id,
        idempotencyKey: `balance_confirm_triage:${row.event_id}`,
      },
    );
    return 'triaged';
  } catch (error) {
    if (moduleOffOf(error) !== null) {
      attempts.delete(row.event_id);
      throw error;
    }
    if (error instanceof DomainError && BALANCE_CONFIRM_SKIP_CODES.has(error.code)) {
      logWarn(
        `[balance-confirm-triage] event ${row.event_id.slice(0, 8)} org ${row.org_id.slice(0, 8)} skipped (${error.code})`,
      );
      return 'skipped';
    }
    const errorCode = sanitizeTriageErrorCode(error);
    const permanent4xx = isPermanentTriage4xx(error);
    let attemptCount = 0;
    if (!permanent4xx) {
      const prev = attempts.get(row.event_id);
      const nowMs = now();
      const nextAttempt: BalanceConfirmTriageAttempt = prev
        ? { count: prev.count + 1, firstFailedAt: prev.firstFailedAt }
        : { count: 1, firstFailedAt: nowMs };
      attemptCount = nextAttempt.count;
      if (!prev && attempts.size >= maxTracked) {
        const oldestKey = attempts.keys().next().value;
        if (oldestKey !== undefined) attempts.delete(oldestKey);
      }
      attempts.set(row.event_id, nextAttempt);
      const elapsedMs = Math.max(0, nowMs - nextAttempt.firstFailedAt);
      if (nextAttempt.count < maxAttempts || elapsedMs < minRetryWindowMs) {
        logWarn(
          `[balance-confirm-triage] event ${row.event_id.slice(0, 8)} org ${row.org_id.slice(0, 8)} attempt ${nextAttempt.count}/${maxAttempts} elapsed ${Math.floor(elapsedMs / 1000)}s failed (${errorCode}); retrying`,
        );
        throw error;
      }
    }
    try {
      const markResult = await runtime.execute<{ marked?: boolean }>(
        'finance.balance_confirmation.mark_triage_failed',
        { requestId: rawRequestId, errorCode },
        {
          actor,
          orgId: row.org_id,
        },
      );
      if (markResult?.marked === false) {
        logWarn(
          `[balance-confirm-triage] event ${row.event_id.slice(0, 8)} org ${row.org_id.slice(0, 8)} mark_triage_failed no-op (${errorCode})`,
        );
        return 'skipped';
      }
      logError(
        `[balance-confirm-triage] event ${row.event_id.slice(0, 8)} org ${row.org_id.slice(0, 8)} marked triage_status=failed (${errorCode}${permanent4xx ? ', permanent' : `, after ${attemptCount} attempts`})`,
      );
      return 'failed';
    } catch (markError) {
      if (moduleOffOf(markError) !== null) {
        attempts.delete(row.event_id);
        throw markError;
      }
      if (
        markError instanceof DomainError &&
        (markError.code === 'FORBIDDEN' || markError.code === 'NOT_FOUND')
      ) {
        logWarn(
          `[balance-confirm-triage] event ${row.event_id.slice(0, 8)} org ${row.org_id.slice(0, 8)} mark_triage_failed skipped (${markError.code})`,
        );
        return 'skipped';
      }
      if (isPermanentTriage4xx(markError)) {
        logError(
          `[balance-confirm-triage] event ${row.event_id.slice(0, 8)} org ${row.org_id.slice(0, 8)} mark_triage_failed skipped (${sanitizeTriageErrorCode(markError)}, permanent)`,
        );
        return 'skipped';
      }
      logError(
        `[balance-confirm-triage] event ${row.event_id.slice(0, 8)} org ${row.org_id.slice(0, 8)} mark_triage_failed failed (${sanitizeTriageErrorCode(markError)}); retrying`,
      );
      throw markError;
    }
  }
}

export async function runWorkerPeriodBalanceReconciliation(
  workerDb: Db,
  options: PeriodBalanceReconciliationOptions = {},
): Promise<PeriodBalanceReconciliationResult> {
  if (workerDb.isTransaction) return await runPeriodBalanceReconciliation(workerDb, options);
  return await workerDb
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute((trx) => runPeriodBalanceReconciliation(trx, options));
}

export async function relayBatch(
  workerDb: Db,
  sender: JobSender,
  claim: (trx: Transaction<Database>) => Promise<ReadonlyArray<(boss: JobSender) => Promise<unknown>>>,
): Promise<number> {
  return workerDb.transaction().execute(async (trx) => {
    const steps = await claim(trx);
    let closed = false;
    let tail: Promise<unknown> = Promise.resolve();
    // The first statement of the batch that failed, which aborted the transaction: thrown even when a step caught it
    // (PostgreSQL would answer the COMMIT with a silent rollback), and before the 25P02 errors every later statement
    // gets, so the log names the real cause.
    let aborted: { error: unknown } | null = null;
    const db: BossDb = {
      executeSql: (text, values) => {
        const run = tail.then(async () => {
          if (closed) throw new Error('relay batch closed: a job sent after its transaction ended');
          return (await trx.executeQuery(CompiledQuery.raw(text, values ?? []))).rows;
        });
        tail = run.catch((error: unknown) => {
          if (!closed && !aborted && (error as { code?: unknown } | null)?.code !== '25P02') aborted = { error };
        });
        return run.then((rows) => ({ rows: [...rows] }));
      },
    };
    const onBatch: JobSender = { send: (name, data, options) => sender.send(name, data, { ...options, db }) };
    try {
      const settled = await Promise.allSettled(steps.map((step) => step(onBatch)));
      await tail;
      if (aborted) throw (aborted as { error: unknown }).error;
      const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      closed = true;
      await tail;
    }
    return steps.length;
  });
}

// The extraction job of an ingested file, or of a requested re-extraction (version), in its org's group with its fair
// priority. null for a re-extraction event without a valid version.
export function sendExtractJob(boss: JobSender, row: OutboxRow, priority: number): Promise<string | null> | null {
  const fileId = String(row.payload.fileId);
  const options = { priority, group: jobGroup(row.org_id, QUEUES.extract), retryLimit: EXTRACT_RETRY_LIMIT, retryDelay: 20, retryBackoff: true };
  if (row.type === 'kernel.file.reextract_requested') {
    const version = Number(row.payload.version);
    if (!Number.isInteger(version) || version < 1) return null;
    return boss.send(QUEUES.extract, { orgId: row.org_id, fileId, version } satisfies ExtractJob, { ...options, singletonKey: jobKey(row.org_id, QUEUES.extract, `${fileId}:${version}`) });
  }
  return boss.send(QUEUES.extract, { orgId: row.org_id, fileId } satisfies ExtractJob, { ...options, singletonKey: jobKey(row.org_id, QUEUES.extract, fileId) });
}

async function enqueueSignInspect(boss: JobSender, orgId: string, envelopeId: string): Promise<void> {
  await boss.send(
    QUEUES.signPdfInspect,
    { orgId, envelopeId } satisfies SignEnvelopeJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfInspect, envelopeId),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignDocumentInspect(
  boss: JobSender,
  orgId: string,
  envelopeId: string,
  documentId: string,
): Promise<void> {
  await boss.send(
    QUEUES.signPdfInspect,
    { orgId, targetKind: 'envelope_document', envelopeId, documentId } satisfies SignEnvelopeDocumentInspectJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfInspect, `doc-${documentId}`),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignTemplateInspect(boss: JobSender, orgId: string, templateId: string): Promise<void> {
  await boss.send(
    QUEUES.signPdfInspect,
    { orgId, targetKind: 'template', templateId } satisfies SignTemplateInspectJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfInspect, `tpl-${templateId}`),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignTemplateDocumentInspect(
  boss: JobSender,
  orgId: string,
  templateId: string,
  documentId: string,
): Promise<void> {
  await boss.send(
    QUEUES.signPdfInspect,
    { orgId, targetKind: 'template_document', templateId, documentId } satisfies SignTemplateDocumentInspectJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfInspect, `tpl-doc-${documentId}`),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignKycAttachmentInspect(
  boss: JobSender,
  orgId: string,
  envelopeId: string,
  fieldId: string,
): Promise<void> {
  await boss.send(
    QUEUES.signPdfInspect,
    { orgId, targetKind: 'kyc_attachment', envelopeId, fieldId } satisfies SignKycAttachmentInspectJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfInspect, `kyc-${fieldId}`),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignDocxConvert(
  boss: JobSender,
  orgId: string,
  item: Omit<SignDocxConvertJob, 'orgId' | 'targetKind'>,
): Promise<void> {
  await boss.send(
    QUEUES.signPdfInspect,
    { orgId, targetKind: 'docx_convert', ...item } satisfies SignDocxConvertJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfInspect, `docx-${item.jobId}`),
      retryLimit: SIGN_DOCX_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignDriveImport(
  boss: JobSender,
  orgId: string,
  item: Omit<SignDriveImportJob, 'orgId' | 'targetKind'>,
): Promise<void> {
  await boss.send(
    QUEUES.meetingsImport,
    { orgId, targetKind: 'sign_drive_import', ...item } satisfies SignDriveImportJob,
    {
      singletonKey: jobKey(orgId, QUEUES.meetingsImport, `sign-drive-${item.jobId}`),
      retryLimit: SIGN_DRIVE_IMPORT_RETRY_LIMIT,
      retryDelay: 10,
      retryBackoff: true,
    },
  );
}

async function enqueueSignDocxMerge(
  boss: JobSender,
  orgId: string,
  item: Omit<SignDocxMergeJob, 'orgId' | 'targetKind'>,
): Promise<void> {
  const docSuffix = item.documentId ? `-${item.documentId}` : '';
  await boss.send(
    QUEUES.signPdfInspect,
    { orgId, targetKind: 'docx_merge', ...item } satisfies SignDocxMergeJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfInspect, `docx-merge-${item.envelopeId}${docSuffix}`),
      retryLimit: SIGN_DOCX_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignVaultPageIndex(
  boss: JobSender,
  orgId: string,
  item: Omit<SignVaultPageIndexJob, 'orgId' | 'targetKind'>,
): Promise<void> {
  const docSuffix = item.documentId ? `-${item.documentId}` : '';
  await boss.send(
    QUEUES.signPdfInspect,
    { orgId, targetKind: 'vault_page_index', ...item } satisfies SignVaultPageIndexJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfInspect, `vault-page-${item.envelopeId}${docSuffix}`),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignSeal(boss: JobSender, orgId: string, envelopeId: string): Promise<void> {
  await boss.send(
    QUEUES.signPdfSeal,
    { orgId, envelopeId } satisfies SignEnvelopeJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfSeal, envelopeId),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignSealCsc(boss: JobSender, orgId: string, envelopeId: string): Promise<void> {
  await boss.send(
    QUEUES.signPdfSealCsc,
    { orgId, envelopeId } satisfies SignEnvelopeJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signPdfSealCsc, envelopeId),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignCaReconcile(boss: JobSender, orgId: string, requestId: string): Promise<void> {
  await boss.send(
    QUEUES.signCaReconcile,
    { orgId, requestId } satisfies SignCaReconcileJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signCaReconcile, requestId),
      retryLimit: SIGN_JOB_RETRY_LIMIT,
      retryDelay: 20,
      retryBackoff: true,
    },
  );
}

async function enqueueSignBulkBatch(boss: JobSender, orgId: string, bulkSendId: string): Promise<void> {
  await boss.send(
    QUEUES.signBulkDispatch,
    { orgId, kind: 'batch', bulkSendId } satisfies SignBulkDispatchJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signBulkDispatch, `batch-${bulkSendId}`),
      retryLimit: SIGN_BULK_JOB_RETRY_LIMIT,
      retryDelay: 15,
      retryBackoff: true,
    },
  );
}

async function enqueueSignBulkRecipientReady(
  boss: JobSender,
  orgId: string,
  bulkSendId: string,
  envelopeId: string,
  outcome: 'passed' | 'failed',
): Promise<void> {
  await boss.send(
    QUEUES.signBulkDispatch,
    { orgId, kind: 'recipient_ready', bulkSendId, envelopeId, outcome } satisfies SignBulkDispatchJob,
    {
      singletonKey: jobKey(orgId, QUEUES.signBulkDispatch, `ready-${bulkSendId}-${envelopeId}`),
      retryLimit: SIGN_BULK_JOB_RETRY_LIMIT,
      retryDelay: 10,
      retryBackoff: true,
    },
  );
}

// The daily pull of every bank feed (ADR-0039), early morning in Vietnam; a sync retries a few times, then dead-letters.
const BANK_FEED_SYNC_CRON = '30 5 * * *';
// The sweep that queues the e-invoices whose time to ask has come (finance.einvoice_due), every minute; the relay queues a draft the moment it is approved.
const EINVOICE_SWEEP_CRON = '* * * * *';
const EINVOICE_ISSUE_RETRY_LIMIT = 3;
// The sweep that pulls every active marketplace connection's orders (#2519), every fifteen minutes; a poll retries a few times, then dead-letters. The relay queues one the moment an owner
// or admin asks for it. What a poll reads is only staged for a member.
const MARKETPLACE_POLL_CRON = '*/15 * * * *';
const MARKETPLACE_POLL_RETRY_LIMIT = 3;
// A MISA AMIS connection's test (#3885): queued by the relay when an owner or admin asks, nothing else queues it. The job records its own outcomes, so a retry is for a database failure only.
const MISA_AMIS_TEST_RETRY_LIMIT = 2;
// A list of a MISA connection's items is held 10 minutes at most (#4153): the delayed job that empties it runs this many seconds after the request, a little after the list's own time is up.
const MISA_AMIS_ITEM_LOOKUP_EXPIRE_AFTER_S = 11 * 60;
// How many more times a catalogue check runs in the same job when its record was dropped because the request was filed again meanwhile (#4124).
const MISA_AMIS_MATCH_SUPERSEDED_RUNS = 2;
// The same for the column check of an unrecognised order report (#4036): a record the request time did not match was dropped, and the job runs again a few times at most.
const MARKETPLACE_COLUMNS_SUPERSEDED_RUNS = 2;
// How many times the queue runs the column check job again after it failed, and the delay between them (seconds); the column check has its own, not the MISA connection test's.
const MARKETPLACE_COLUMNS_RETRY_LIMIT = 2;
const MARKETPLACE_COLUMNS_RETRY_DELAY_S = 30;
// A push run that fails is tried again with backoff; rows begun and never answered are asked about, never sent twice (the ledger and the table's states say so).
const MISA_AMIS_PUSH_RETRY_LIMIT = 2;
const BANK_FEED_SYNC_RETRY_LIMIT = 3;
const PAYMENT_COLLECTION_DISPATCH_RETRY_LIMIT = 5;
// The hourly sweep of every ad account (ADR-0040, #2217), at ten past; a sync retries a few times, then dead-letters. The
// sweep also prunes the old sync runs (an indexed delete of what is past 90 days, nothing most hours).
const ADS_SYNC_CRON = '10 * * * *';
// The revoke at the platform of a closed ads connection's token (#2296, W2-1): every minute, since the first retry waits a minute (ads-revoke.ts).
const ADS_REVOKE_CRON = '* * * * *';
// The sweep that queues a waiting launch again (#2296, W2-3): the relay does it at once when a launch is approved, this is the safety net.
const ADS_LAUNCH_SWEEP_CRON = '*/10 * * * *';
// The safety net of the pause of stopped launches (#2296, W2-4a): every five minutes, a stopped launch whose objects are not paused yet and whose job was lost or is due again.
const ADS_PAUSE_SWEEP_CRON = '*/5 * * * *';
// The activation's sweep: a launch whose flight has begun and whose event or job was lost, or that waited for its first day, is queued again (#2296, W2-4b).
const ADS_ACTIVATE_SWEEP_CRON = '*/10 * * * *';
const ADS_MANAGE_SWEEP_CRON = '*/10 * * * *';
const ADS_SYNC_RETRY_LIMIT = 3;
// The sender domain checks (email plan 3.4, #540): a sweep every minute takes the domains that are due (at add time, on a person's request, daily).
const EMAIL_DOMAIN_CHECK_CRON = '* * * * *';
const MAIL_DOMAIN_CHECK_CRON = '* * * * *';
// A booking's event handed to a calendar write-back job: it fails only when the org's connections cannot be listed (a
// database error), which pg-boss retries a few times, then dead-letters. A failing provider call is left to the 15 minute sweep.
const CALENDAR_WRITEBACK_RETRY_LIMIT = 3;
// A job that finds a connection's write-back held by the sweep or another job tries again this many times, this far apart.
const CALENDAR_WRITEBACK_BUSY_TRIES = 4;
const CALENDAR_WRITEBACK_BUSY_WAIT_MS = 5_000;
// One sync a connection per slot for the signed notices that ask for one.
export const BANK_FEED_NOTICE_SLOT_SECONDS = 30;

// Shared pg-boss send options for one coalesced bank-feed pull queued from a verified webhook notice.
// Request-id deduplication covers waiting rows only: once claim deletes a notice, a post-claim replay of a
// valid notice is accepted again, and this singleton slot coalesces it into one pull per connection.
export function bankFeedSyncNoticeOptions(orgId: string, connectionId: string): SendOptions {
  return {
    singletonKey: jobKey(orgId, QUEUES.bankFeedSync, connectionId),
    singletonSeconds: BANK_FEED_NOTICE_SLOT_SECONDS,
    retryLimit: BANK_FEED_SYNC_RETRY_LIMIT,
    retryDelay: 30,
    retryBackoff: true,
  };
}

export interface CollectBankFeedHookDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  providers: Readonly<Record<string, BankFeedProvider>>;
  reject: (hookId: string, generation: number) => Promise<void>;
}

// Claims one bounded batch of waiting hosted-webhook notices inside the relay transaction, verifies HMAC
// signatures and client ownership, updates tallies, and yields per-row sync targets (with NULL placeholders for
// dropped notices) so relayBatch's step count matches total popped rows and never stops the relay loop early.
export async function collectVerifiedBankFeedHookTargets(
  deps: CollectBankFeedHookDeps,
  trx: Transaction<Database>,
  tally: { ok: number; refused: number; dropped: number } = { ok: 0, refused: 0, dropped: 0 },
): Promise<Array<BankFeedSyncJob | null>> {
  const { rows, claimed } = await claimBankFeedHookBatch(trx);
  tally.dropped += claimed - rows.length;
  const verdicts = await verifyBankFeedHookNotices(deps, rows);
  const seen = new Set<string>();
  const targets: Array<BankFeedSyncJob | null> = rows.map((row, i) => {
    const verdict = verdicts[i] ?? 'dropped';
    tally[verdict]++;
    const targetKey = `${row.orgId}:${row.connectionId}`;
    if (verdict !== 'ok' || seen.has(targetKey)) return null;
    seen.add(targetKey);
    return { orgId: row.orgId, connectionId: row.connectionId } satisfies BankFeedSyncJob;
  });
  for (let i = rows.length; i < claimed; i++) targets.push(null);
  return targets;
}

export interface BankFeedHookRelayDeps {
  workerDb: Db;
  boss: JobSender;
  runtime: Runtime;
  broker: CredentialBroker;
  providers: Readonly<Record<string, BankFeedProvider>>;
}

// Shared production relay round for hosted bank feed webhooks: claims one bounded batch, verifies HMACs and
// client ownership, enqueues coalesced sync jobs in the same transaction, then tallies post-commit refusals.
export async function relayBankFeedHookBatch(
  deps: BankFeedHookRelayDeps,
): Promise<{ claimed: number; ok: number; refused: number; dropped: number }> {
  const tally = { ok: 0, refused: 0, dropped: 0 };
  // The refused notices are counted on their hook generation after the batch commits (see rejectBankFeedHook): one entry per refused notice.
  const refusedHooks: Array<{ hookId: string; generation: number }> = [];
  const relay = () =>
    relayBatch(deps.workerDb, deps.boss, async (trx) => {
      const targets = await collectVerifiedBankFeedHookTargets(
        { runtime: deps.runtime, broker: deps.broker, providers: deps.providers, reject: async (hookId, generation) => void refusedHooks.push({ hookId, generation }) },
        trx,
        tally,
      );
      return targets.map((target) =>
        target
          ? (boss: JobSender) => boss.send(QUEUES.bankFeedSync, target, bankFeedSyncNoticeOptions(target.orgId, target.connectionId))
          : async () => null,
      );
    });
  const claimed = await relay();
  for (const refused of refusedHooks) await rejectBankFeedHook(deps.workerDb, refused.hookId, refused.generation);
  return { claimed, ...tally };
}

// Maximum hosted bank feed hook batches drained in one worker tick so a sustained flood yields and lets
// the rest of the tick's relays and sweeps run.
export const BANK_FEED_HOOK_MAX_BATCHES_PER_TICK = 20;

// Shared production drain loop for hosted bank feed webhooks: runs bounded relayBankFeedHookBatch
// rounds (up to maxBatches per tick, defaulting to BANK_FEED_HOOK_MAX_BATCHES_PER_TICK so a sustained
// flood yields per tick) until claimed drops below BANK_FEED_HOOK_CLAIM so a full batch of dropped notices never stops early.
export async function relayBankFeedHookBatches(
  deps: BankFeedHookRelayDeps,
  onBatch?: (batch: { claimed: number; ok: number; refused: number; dropped: number }) => void,
  options?: { maxBatches?: number },
): Promise<void> {
  const requested = options?.maxBatches;
  const maxRounds =
    typeof requested === 'number' && Number.isFinite(requested)
      ? Math.max(1, Math.trunc(requested))
      : BANK_FEED_HOOK_MAX_BATCHES_PER_TICK;
  for (let round = 0; round < maxRounds; round++) {
    const batch = await relayBankFeedHookBatch(deps);
    onBatch?.(batch);
    if (batch.claimed < BANK_FEED_HOOK_CLAIM) return;
  }
}

export interface PaymentCollectionHookRelayDeps {
  workerDb: Db;
  runtime: Runtime;
  broker: CredentialBroker;
  providers: Readonly<Record<string, PaymentCollectionProvider>>;
}

const DISBURSEMENT_SYSTEM = { type: 'system' as const, component: 'finance.disbursement.worker' };

/**
 * Deterministically resolves a stored supplier bank name, code, or 6-digit NAPAS BIN
 * to a verified canonical bank code in VN_BANKS + VN_BANK_BINS.
 * Returns null when unmapped, ambiguous, or not transfer-supported (fail closed).
 */
export const resolveCanonicalTingeeBankCode = resolveCanonicalVnBankCode;

const SUPPLIER_BANK_HOLDER_PLACE = 'crove_finance.supplier_bank_account.account_holder_sealed';
const SUPPLIER_BANK_NUMBER_PLACE = 'crove_finance.supplier_bank_account.number_sealed';

export interface DisbursementWorkerDeps {
  workerDb: Db;
  runtime: Runtime;
  broker: CredentialBroker;
  providers: Readonly<Record<string, PaymentDisbursementProvider>>;
  subjectVault?: SubjectVault | null;
}

function disbursementSubjectVaultOf(deps: Pick<DisbursementWorkerDeps, 'broker' | 'subjectVault'>): SubjectVault | null {
  if (deps.subjectVault !== undefined) return deps.subjectVault;
  const keys = deps.broker.deriveKeys?.(SUBJECT_WRAP_INFO) ?? [];
  if (keys.length === 0) return null;
  const vault = new SubjectVault(keys);
  // The vault keeps its own copies: wipe the derived key buffers immediately.
  for (const k of keys) k.key.fill(0);
  return vault;
}

export async function runDisbursementDispatch(
  deps: DisbursementWorkerDeps,
  jobData: { orgId: string; batchId: string },
): Promise<void> {
  const { orgId, batchId } = jobData;
  const ctxData = await deps.runtime.query<{
    batch: {
      id: string;
      provider: 'disbursement_tingee' | 'disbursement_sandbox';
      status: string;
      holdReady: boolean;
    };
    connectionId: string | null;
    items: Array<{
      id: string;
      partyId: string;
      idempotencyKey: string;
      amount: string;
      paymentStatus: string;
      payableReady: boolean;
      accountStatus: string;
      bankName: string;
      hashMatches: boolean;
      voided: boolean;
      frozenMatches: boolean;
      accountHolderSealed: string;
      numberSealed: string;
    }>;
  } | null>('finance.disbursement.dispatch_context', { batchId }, { actor: DISBURSEMENT_SYSTEM, orgId });

  if (!ctxData || ctxData.batch.status !== 'queued' || ctxData.items.length === 0) return;
  // Defer fail-closed on PostgreSQL database clock if any item or batch is still inside its 24h hold.
  if (!ctxData.batch.holdReady || ctxData.items.some((i) => !i.payableReady)) return;
  if (ctxData.batch.provider === 'disbursement_tingee' && !isLiveTingeeDisbursementEnabled()) return;
  if (ctxData.batch.provider === 'disbursement_sandbox' && !isSandboxDisbursementEnabled()) return;

  const provider = deps.providers[ctxData.batch.provider];
  if (!provider) return;

  const failAllQueued = async (providerCode: string): Promise<void> => {
    for (const item of ctxData.items) {
      await deps.runtime.execute(
        'finance.disbursement.reconcile_status',
        {
          provider: ctxData.batch.provider,
          idempotencyKey: item.idempotencyKey,
          status: 'failed',
          providerCode,
          onlyIfQueued: true,
        },
        { actor: DISBURSEMENT_SYSTEM, orgId },
      );
    }
  };

  let secret = '';
  if (ctxData.batch.provider === 'disbursement_tingee') {
    if (!ctxData.connectionId) {
      await failAllQueued('NO_ACTIVE_CONNECTION');
      return;
    }
    const sealed = await deps.runtime.query<SealedChannelCredential>(
      'kernel.channel.credential',
      { connectionId: ctxData.connectionId },
      { actor: DISBURSEMENT_SYSTEM, orgId },
    );
    secret = deps.broker.open(
      { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
      { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
    );
  }

  // Open sealed supplier bank account values using a tightly scoped worker-only definer
  // bound strictly to this R3-approved queued batch, zeroing every unwrapped dataKey in finally.
  const subjectVault = disbursementSubjectVaultOf(deps);
  const openedByItem = new Map<string, { accountHolder: string | null; accountNumber: string | null }>();
  if (subjectVault) {
    const { rows: keyRows } = await sql<{
      id: string;
      key_id: string;
      wrapped_key: Buffer;
      ref: string;
    }>`
      SELECT id, key_id, wrapped_key, ref
      FROM ludy_finance.disbursement_batch_subject_keys(${orgId}::uuid, ${batchId}::uuid)
    `.execute(deps.workerDb);
    const unwrappedKeys = new Map<string, { dataKey: Buffer; ref: string }>();
    try {
      for (const row of keyRows) {
        try {
          unwrappedKeys.set(row.id, {
            dataKey: subjectVault.unwrap(orgId, row.id, row.key_id, row.wrapped_key),
            ref: row.ref,
          });
        } catch {
          // Leave missing so fail-closed SUBJECT_KEY_SHREDDED guard triggers below.
        }
      }
      for (const item of ctxData.items) {
        const expectedRef = `supplier:${item.partyId}`;
        let accountHolder: string | null = null;
        let accountNumber: string | null = null;
        try {
          const parsedHolder = parseSealed(item.accountHolderSealed);
          const parsedNumber = parseSealed(item.numberSealed);
          if (parsedHolder && parsedNumber) {
            const holderKey = unwrappedKeys.get(parsedHolder.subjectId);
            const numberKey = unwrappedKeys.get(parsedNumber.subjectId);
            if (holderKey && numberKey && holderKey.ref === expectedRef && numberKey.ref === expectedRef) {
              accountHolder = subjectVault
                .open(holderKey.dataKey, orgId, parsedHolder.subjectId, SUPPLIER_BANK_HOLDER_PLACE, parsedHolder.packed)
                .trim();
              accountNumber = subjectVault
                .open(numberKey.dataKey, orgId, parsedNumber.subjectId, SUPPLIER_BANK_NUMBER_PLACE, parsedNumber.packed)
                .replace(/\s+/g, '');
            }
          }
        } catch {
          accountHolder = null;
          accountNumber = null;
        }
        openedByItem.set(item.id, { accountHolder, accountNumber });
      }
    } finally {
      for (const entry of unwrappedKeys.values()) entry.dataKey.fill(0);
    }
  }

  // Pre-dispatch fail-closed check across every item: if any item fails, fail ALL queued items cleanly
  // so no sibling item is ever stranded in `queued` locking its invoice or daily cap.
  const failingItem = ctxData.items.find((item) => {
    const opened = openedByItem.get(item.id);
    return (
      item.paymentStatus !== 'approved' ||
      item.accountStatus !== 'active' ||
      !item.hashMatches ||
      item.voided ||
      !item.frozenMatches ||
      !opened?.accountHolder ||
      !opened?.accountNumber
    );
  });
  if (failingItem) {
    const opened = openedByItem.get(failingItem.id);
    const reason =
      !opened?.accountHolder || !opened?.accountNumber
        ? 'SUBJECT_KEY_SHREDDED'
        : 'PRE_DISPATCH_GUARD';
    await failAllQueued(reason);
    return;
  }

  const resolvedBankCodes = new Map<string, string>();
  for (const item of ctxData.items) {
    const bankCode = resolveCanonicalTingeeBankCode(item.bankName);
    if (!bankCode) {
      await failAllQueued('INVALID_BENEFICIARY_BANK_CODE');
      return;
    }
    resolvedBankCodes.set(item.id, bankCode);
  }

  const dispatchItems = ctxData.items.map((item) => {
    const opened = openedByItem.get(item.id)!;
    return {
      idempotencyKey: item.idempotencyKey,
      amount: item.amount,
      currency: 'VND' as const,
      beneficiaryBankCode: resolvedBankCodes.get(item.id)!,
      beneficiaryAccountNumber: opened.accountNumber!,
      beneficiaryAccountName: opened.accountHolder!,
      description: `Ludy supplier payout ${item.idempotencyKey}`,
    };
  });

  // Validate every item shape BEFORE mark_submitting so a single invalid item never causes partial dispatch.
  try {
    for (const item of dispatchItems) {
      assertDisbursementItem(item);
    }
  } catch {
    await failAllQueued('PRE_DISPATCH_GUARD');
    return;
  }

  // Transition items queued -> submitting via Runtime.execute() under dispatch-time daily cap lock BEFORE any outbound HTTP call.
  const mark = await deps.runtime.execute<{ ready: boolean; reason?: string }>(
    'finance.disbursement_batch.mark_submitting',
    { batchId, ...(ctxData.connectionId ? { connectionId: ctxData.connectionId } : {}) },
    { actor: DISBURSEMENT_SYSTEM, orgId },
  );
  if (!mark.ready) return;

  // Dispatch items one by one and reconcile each item immediately after its HTTP call so a slow
  // multi-item batch can never outlive the 2-minute submitting sweep while unsent items remain unpersisted.
  const FATAL_BATCH_CODES = new Set(['90', '91', '92', '97']);
  for (let idx = 0; idx < dispatchItems.length; idx++) {
    const single = dispatchItems[idx]!;
    // Re-claim under row lock immediately before each outbound HTTP call and refresh submitting_at
    // so an item swept to ambiguous or manually resolved to failed mid-batch can NEVER be double-paid.
    const claim = await deps.runtime.execute<{ claimed: boolean }>(
      'finance.disbursement_item.claim_for_submit',
      { idempotencyKey: single.idempotencyKey },
      { actor: DISBURSEMENT_SYSTEM, orgId },
    );
    if (!claim.claimed) continue;

    const results = await provider.submitBatch(secret, { batchId, items: [single] });
    const res = results[0] ?? {
      idempotencyKey: single.idempotencyKey,
      status: 'ambiguous' as const,
      providerCode: 'EMPTY_PROVIDER_RESULT',
    };
    await deps.runtime.execute(
      'finance.disbursement.reconcile_status',
      {
        provider: ctxData.batch.provider,
        idempotencyKey: res.idempotencyKey,
        status: res.status,
        providerTxId: res.providerTxId,
        providerCode: res.providerCode,
        settledAt: res.settledAt,
      },
      { actor: DISBURSEMENT_SYSTEM, orgId },
    );
    if (res.status === 'failed' && res.providerCode && FATAL_BATCH_CODES.has(res.providerCode)) {
      for (let rest = idx + 1; rest < dispatchItems.length; rest++) {
        await deps.runtime.execute(
          'finance.disbursement.reconcile_status',
          {
            provider: ctxData.batch.provider,
            idempotencyKey: dispatchItems[rest]!.idempotencyKey,
            status: 'failed',
            providerCode: res.providerCode,
          },
          { actor: DISBURSEMENT_SYSTEM, orgId },
        );
      }
      break;
    }
  }
}

export async function relayDisbursementHookNotices(
  deps: DisbursementWorkerDeps,
  limit: number = DISBURSEMENT_HOOK_CLAIM_LIMIT,
): Promise<{ processed: number; hadError: boolean }> {
  let processed = 0;
  let hadError = false;
  for (let i = 0; i < limit; i++) {
    const failed: { notice: { orgId: string; hookId: string; requestId: string } | null } = { notice: null };
    try {
      const claimed = await deps.workerDb.transaction().execute(async (trx) => {
        const { rows } = await sql<DisbursementHookClaimedNotice>`
          SELECT org_id, hook_id, generation, connection_id, provider, request_id, notice_timestamp, signature, body, received_at
          FROM ludy_finance.disbursement_hook_claim_v2(1::int)
        `.execute(trx);
        const notice = rows[0];
        if (!notice) return false;
        failed.notice = { orgId: notice.org_id, hookId: notice.hook_id, requestId: notice.request_id };

        const provider = deps.providers[notice.provider];
        if (!provider) {
          throw new Error('disbursement provider unavailable');
        }

        let secret = '';
        if (notice.provider === 'disbursement_tingee') {
          const sealed = await deps.runtime.query<SealedChannelCredential>(
            'kernel.channel.credential',
            { connectionId: notice.connection_id },
            { actor: DISBURSEMENT_SYSTEM, orgId: notice.org_id },
          );
          secret = deps.broker.open(
            { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
            { orgId: notice.org_id, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
          );
        }

        const receivedAt = notice.received_at instanceof Date ? notice.received_at : new Date(notice.received_at);
        const verdict = provider.verifyWebhook(
          secret,
          {
            timestamp: notice.notice_timestamp,
            signature: notice.signature,
            rawBody: notice.body,
          },
          receivedAt,
        );
        if (!verdict.ok) {
          await sql`SELECT ludy_finance.disbursement_hook_reject(${notice.hook_id}::uuid, ${notice.generation}::int)`.execute(
            trx,
          );
          return true;
        }

        await deps.runtime.execute(
          'finance.disbursement.reconcile_status',
          {
            provider: notice.provider as 'disbursement_tingee' | 'disbursement_sandbox',
            idempotencyKey: verdict.event.idempotencyKey,
            status: verdict.event.status,
            reportedAmount: verdict.event.amount,
            providerTxId: verdict.event.externalTxId,
            providerCode: verdict.event.providerCode,
            settledAt: verdict.event.settledAt,
            externalTxId: verdict.event.externalTxId,
            signatureSha512: verdict.event.signatureSha512,
          },
          { actor: DISBURSEMENT_SYSTEM, orgId: notice.org_id },
        );
        return true;
      });
      if (!claimed) break;
      processed++;
    } catch (error) {
      hadError = true;
      console.error('[payment-disbursement-reconcile] notice failed:', error instanceof Error ? error.name : 'error');
      // Defer the rolled-back notice by 30s so a single failing org/notice never head-of-line blocks other orgs.
      if (failed.notice) {
        const { orgId, hookId, requestId } = failed.notice;
        await sql`SELECT ludy_finance.disbursement_hook_defer(${orgId}::uuid, ${hookId}::uuid, ${requestId})`.execute(
          deps.workerDb,
        ).catch(() => undefined);
      } else {
        break;
      }
    }
  }
  return { processed, hadError };
}

export async function pollDisbursementInFlightItems(
  deps: DisbursementWorkerDeps,
  limit: number = 50,
): Promise<{ stillInFlight: boolean }> {
  const { rows: inFlight } = await sql<{
    org_id: string;
    batch_id: string;
    idempotency_key: string;
    provider: 'disbursement_tingee' | 'disbursement_sandbox';
    item_status: string;
  }>`
    SELECT org_id, batch_id, idempotency_key, provider, item_status
    FROM ludy_finance.disbursement_in_flight_items_v2(${limit}::int)
  `.execute(deps.workerDb);

  const touchPolled = async (orgId: string, idempotencyKey: string): Promise<void> => {
    await deps.runtime.execute(
      'finance.disbursement.touch_polled',
      { idempotencyKey },
      { actor: DISBURSEMENT_SYSTEM, orgId },
    );
  };

  let stillInFlight = false;
  for (const item of inFlight) {
    try {
      // Retry voucher proposal creation for already-succeeded items with voucher_proposal_id IS NULL
      // without redundant outbound Tingee HTTP polling.
      if (item.item_status === 'succeeded') {
        const reconciled = await deps.runtime.execute<{ voucherProposalId: string | null }>(
          'finance.disbursement.reconcile_status',
          {
            provider: item.provider,
            idempotencyKey: item.idempotency_key,
            status: 'succeeded',
          },
          { actor: DISBURSEMENT_SYSTEM, orgId: item.org_id },
        );
        if (!reconciled.voucherProposalId) {
          await touchPolled(item.org_id, item.idempotency_key);
          stillInFlight = true;
        }
        continue;
      }

      const provider = deps.providers[item.provider];
      if (!provider) {
        await touchPolled(item.org_id, item.idempotency_key);
        continue;
      }
      let secret = '';
      if (item.provider === 'disbursement_tingee') {
        if (!isLiveTingeeDisbursementEnabled()) {
          await touchPolled(item.org_id, item.idempotency_key);
          continue;
        }
        const { connectionId } = await deps.runtime.query<{ connectionId: string | null }>(
          'finance.disbursement.active_connection',
          { provider: 'disbursement_tingee' },
          { actor: DISBURSEMENT_SYSTEM, orgId: item.org_id },
        );
        if (!connectionId) {
          await touchPolled(item.org_id, item.idempotency_key);
          continue;
        }
        const sealed = await deps.runtime.query<SealedChannelCredential>(
          'kernel.channel.credential',
          { connectionId },
          { actor: DISBURSEMENT_SYSTEM, orgId: item.org_id },
        );
        secret = deps.broker.open(
          { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
          { orgId: item.org_id, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
        );
      }
      const polled = await provider.getDisbursementStatus(secret, item.idempotency_key);
      if (polled.status === 'succeeded' || polled.status === 'failed') {
        const reconciled = await deps.runtime.execute<{ voucherProposalId: string | null }>(
          'finance.disbursement.reconcile_status',
          {
            provider: item.provider,
            idempotencyKey: item.idempotency_key,
            status: polled.status,
            providerTxId: polled.providerTxId,
            providerCode: polled.providerCode,
            settledAt: polled.settledAt,
          },
          { actor: DISBURSEMENT_SYSTEM, orgId: item.org_id },
        );
        if (polled.status === 'succeeded' && !reconciled.voucherProposalId) {
          await touchPolled(item.org_id, item.idempotency_key);
          stillInFlight = true;
        }
      } else {
        await touchPolled(item.org_id, item.idempotency_key);
        stillInFlight = true;
      }
    } catch (error) {
      await touchPolled(item.org_id, item.idempotency_key).catch(() => undefined);
      stillInFlight = true;
      console.error('[payment-disbursement-reconcile] poll failed:', error instanceof Error ? error.name : 'error');
    }
  }
  return { stillInFlight };
}

export async function enqueueDueQueuedDisbursementBatches(
  workerDb: Db,
  enqueue: (data: { orgId: string; batchId: string }, opts: { singletonKey: string }) => Promise<unknown>,
  limit: number = 50,
  providers?: Readonly<Record<string, PaymentDisbursementProvider>>,
): Promise<{ enqueued: number; hadError: boolean }> {
  const { rows } = await sql<{
    org_id: string;
    batch_id: string;
    provider: 'disbursement_tingee' | 'disbursement_sandbox';
  }>`
    SELECT org_id, batch_id, provider
    FROM ludy_finance.disbursement_due_queued_batches(${limit}::int)
  `.execute(workerDb);

  let enqueued = 0;
  let hadError = false;
  for (const row of rows) {
    if (row.provider === 'disbursement_tingee' && !isLiveTingeeDisbursementEnabled()) continue;
    if (row.provider === 'disbursement_sandbox' && !isSandboxDisbursementEnabled()) continue;
    if (providers && !providers[row.provider]) continue;
    try {
      await enqueue(
        { orgId: row.org_id, batchId: row.batch_id },
        { singletonKey: jobKey(row.org_id, QUEUES.financeDisbursementReconcile, row.batch_id) },
      );
      enqueued++;
    } catch (error) {
      hadError = true;
      console.error('[payment-disbursement-reconcile] queued sweep enqueue failed:', error instanceof Error ? error.name : 'error');
    }
  }
  return { enqueued, hadError };
}

export const PAYMENT_COLLECTION_HOOK_MAX_BATCHES_PER_TICK = 20;

export async function relayPaymentCollectionHookBatch(
  deps: PaymentCollectionHookRelayDeps,
): Promise<{ claimed: number; ok: number; refused: number; dropped: number }> {
  const tally = { ok: 0, refused: 0, dropped: 0 };
  const refusedHooks: Array<{ hookId: string; generation: number }> = [];
  // Keep claim DELETE open until record_webhook_payment commits so a transient DB error or
  // process crash rolls back the claim and preserves the parked notice for retry (idempotent by external_tx_id).
  const claimed = await deps.workerDb.transaction().execute(async (trx) => {
    const batch = await claimPaymentCollectionHookBatch(trx);
    tally.dropped += batch.claimed - batch.rows.length;
    if (batch.rows.length > 0) {
      const verdicts = await verifyAndRecordPaymentCollectionHookNotices(
        {
          runtime: deps.runtime,
          broker: deps.broker,
          providers: deps.providers,
          reject: async (hookId, generation) => {
            refusedHooks.push({ hookId, generation });
          },
        },
        batch.rows,
      );
      for (const verdict of verdicts) {
        tally[verdict]++;
      }
    }
    return batch.claimed;
  });
  for (const refused of refusedHooks) {
    await rejectPaymentCollectionHook(deps.workerDb, refused.hookId, refused.generation);
  }
  return { claimed, ...tally };
}

export async function relayPaymentCollectionHookBatches(
  deps: PaymentCollectionHookRelayDeps,
  onBatch?: (batch: { claimed: number; ok: number; refused: number; dropped: number }) => void,
  options?: { maxBatches?: number },
): Promise<void> {
  const requested = options?.maxBatches;
  const maxRounds =
    typeof requested === 'number' && Number.isFinite(requested)
      ? Math.max(1, Math.trunc(requested))
      : PAYMENT_COLLECTION_HOOK_MAX_BATCHES_PER_TICK;
  for (let round = 0; round < maxRounds; round++) {
    const batch = await relayPaymentCollectionHookBatch(deps);
    onBatch?.(batch);
    if (batch.claimed < PAYMENT_COLLECTION_HOOK_CLAIM) return;
  }
}

export interface WorkerDeps {
  connectionString: string;
  workerDb: Db;
  runtime: Runtime;
  store: BlobStore;
  extractor: InvoiceReader | null;
  // The audio extraction of crove-media for a video-only meeting platform recording (C2a, #3306); null runs without it (such a recording fails `no_audio`).
  meetingsImportExtractor?: MediaAudioExtractor | null;
  // crove-media's own MEDIA_MAX_INPUT_BYTES (config.MEDIA_MAX_INPUT_BYTES): bounds the parts of a joined platform recording (#3175).
  meetingsImportMediaInputBytes?: number;
  // Vy's reply drafts (CV8, #2310), Dy's attachment summaries (#9833), Uy/Dy weekly FAQ mining (#12306), and Dy weekly comment rule mining (#12845); null runs without AI.
  conversationWriter?: (Pick<ConversationWriter, 'draft'> & Partial<Pick<ConversationWriter, 'summarizeAttachment' | 'mineFaqSuggestions' | 'mineCommentRuleSuggestions'>>) | null;
  // Org provisioning (#7278): makes an org's default Vy at the agent gateway and ends a disabled one; null or the no-op port runs without it (the sweep is not scheduled).
  agentProvisioning?: AgentProvisioningPort | null;
  // Prepare the images attached to a Vy chat for a vision model (#13114 Phase 2, AGENT_GATEWAY_VISION_ENABLED). Absent: off.
  coworkerVision?: boolean | undefined;
  // The AI coworker's campaign drafts (ads W1b, #2295): the model that reads a member's brief and writes the creative part of a campaign; null runs without
  // AI (a request is settled as none with the code AI_OFF).
  adsCampaignWriter?: Pick<AdsCampaignWriter, 'draft'> | null;
  // Uy's metered Vietnamese commentary for Uy Autopilot actions (#13209, Wave K4); null uses deterministic Vietnamese notes with zero model calls.
  adsAutopilotNoteWriter?: Pick<AdsAutopilotNoteWriter, 'comment'> | null;
  // Creative Asset Studio generator (Wave K2, #13207): generates visuals and 3 copy variants via AI; null falls back deterministically to branded templates.
  adsCreativeWriter?: Pick<AdsCreativeWriter, 'generate'> | null;
  // Event-driven Dy pre-staged action bundle writer (#9313) and 2-way rep mailbox extractor (#13111); null stages deterministic fallback templates.
  dyBundleWriter?: (Pick<DyBundleWriter, 'generate'> & Partial<Pick<DyBundleWriter, 'extractMailboxNextStep'>>) | null;
  // Uy's campaign reply opt-out classifier (#9834); null runs deterministic keyword opt-out rules only.
  emailReplyOptOutWriter?: Pick<EmailReplyOptOutWriter, 'classify'> | null;
  // Dy's words before a customer booking (#6512): the model that writes a short summary and points from a contact's deal facts; null prepares every booking as facts alone.
  bookingBriefReader?: Pick<InboxReader, 'meetingBrief'> | null;
  // Dy's recurring retainer renewal check-in drafter (#12304, Wave E2): writes polite lead-in and closing; null uses deterministic Vietnamese template.
  retainerRenewalWriter?: Pick<InboxReader, 'retainerRenewalWords'> | null;
  // Daily morning briefing Vy prep lines writer (#5073): wraps writeBrief({ feature: 'meetings.brief_daily' }) behind member-vy-ports.ts;
  // null runs without AI (cron unscheduled, no runs or writes).
  meetingsBriefWriter?: MeetingsBriefWriter | null;
  // Vy Routines Mode A metered Vietnamese synthesis writer (#13418, Refs #13366) & Ludy Mail Slice 4b AI triage (#13559); null falls back deterministically with zero AI calls.
  vyRoutineWriter?: (VyRoutineWriter & { triageMail?: MailAiTriageFn | undefined }) | null;
  // Ludy Flows zero-tool structured AI step runner (#13534, Refs #13365); null falls back deterministically with zero AI calls.
  flowAiRunner?: FlowAiRunner | null;
  // Post-call private Vy meeting summary writer (#13450): wraps summarizeMeeting behind member-vy-ports.ts;
  // null skips automated post-call summary chaining while keeping transcription active.
  meetingsSummaryWriter?: MeetingsSummaryWriter | null;
  // crove-extract (plan §7.6): every PDF, XML and MIME parse happens there, never in this process.
  extract: ExtractClient;
  inboundDomain: string | null;
  // Supabase Auth sign-out after a Ludy-side revoke (ADR-0028 section 4); null keeps revocation Ludy-side only.
  revoker?: SessionRevoker | null;
  // Names this worker in ludy_kernel.worker_heartbeat (default: the host name, the container id under Docker).
  instance?: string;
  // The build it records there (#1952); default: none known.
  build?: WorkerBuild;
  // Days of ludy_kernel.refusal_tally windows kept (default DEFAULT_REFUSAL_TALLY_RETENTION_DAYS).
  refusalTallyRetentionDays?: number;
  // The built-in program of each agent template (ADR-0029 section 8), by template key.
  agentPrograms?: Readonly<Record<string, AgentProgram>>;
  // Seals org export blobs at rest (EXPORT_ENCRYPTION_KEY, issue #212). Default: no key, stored unencrypted.
  exportSealer?: ExportSealer;
  // Days an org export is kept before the retention job deletes it (EXPORT_RETENTION_DAYS, 35 to 90).
  exportRetentionDays?: number;
  // Days the original file of a posted invoice is held in the bucket from its posting (EVIDENCE_LOCK_DAYS, issue
  // #1009). Unset or 0: no holds.
  evidenceLockDays?: number;
  // Social publishing: the credential broker that opens channel tokens, and the providers this deployment can publish
  // to. Without it, or without the social module, scheduled posts wait.
  // bankFeeds: the bank feed adapters this deployment offers (ADR-0039, #2044), by provider id; the worker alone uses
  // them, with the credentials it opens.
  channels?: {
    broker: CredentialBroker;
    // Read each account's recent history to fill what the webhook missed (CHANNEL_ZALO_HISTORY, CHANNEL_FACEBOOK_HISTORY).
    conversationHistory?: boolean;
    facebookHistory?: boolean;
    // Read the replies under a Threads profile's recent posts (CHANNEL_THREADS_HISTORY, #3133).
    threadsHistory?: boolean;
    // Poll the comments of a YouTube channel that opted in (CHANNEL_YOUTUBE_HISTORY, #3134).
    youtubeHistory?: boolean;
    // Poll Google Maps reviews of connected Google Business Profile locations (CHANNEL_GOOGLE_BUSINESS_HISTORY, #6827).
    googleBusinessHistory?: boolean;
    // Poll TikTok Shop buyer chat threads for active `tiktok_shop` connections (CHANNEL_TIKTOK_SHOP_HISTORY, #8186).
    tiktokShopHistory?: boolean;
    // The media hosts a customer's image may be fetched from, by provider (CHANNEL_ZALO_MEDIA_HOSTS): unset, the provider's own list.
    conversationMediaHosts?: readonly string[];
    // The deployment's own media hosts of a provider whose list is its own (CHANNEL_WHATSAPP_MEDIA_HOSTS, #3131); an empty list is the provider's built-in one.
    conversationMediaHostsBy?: Readonly<Record<string, readonly string[]>>;
    // The conversation adapters of channels that never publish (WhatsApp, #3131), by provider id; a publisher's own `conversations` adapter is used first.
    conversationAdapters?: Readonly<Record<string, ConversationAdapter>>;
    publishers: Readonly<Record<string, Publisher>>;
    refreshers?: Readonly<Record<string, Refresher>>;
    // Narrowed external OAuth hub revoker for Social channels drained after disconnect or erase_channel (#9255).
    oauthHubRevoker?: { revokeConnection(hubSlug: OAuthHubSlug, connectionId: string): Promise<{ how: 'revoked' | 'gone' }> };
    bankFeeds?: Readonly<Record<string, BankFeedProvider>>;
    // The real bank feed adapters this deployment offers (ADR-0039, #2045), by provider id: each reaches its own provider's hosts through a host-bound fetch. Apart from `bankFeeds` (the offline sandbox,
    // which reaches nothing) so that what a worker reaches is classified field by field (DEPS_REACH). The worker alone uses them, with the credentials it opens.
    bankFeedHosted?: Readonly<Record<string, BankFeedProvider>>;
    // Isolated supplier batch payout ("Chi ho") adapters (Wave 26-1, #12946): sandbox reaches no external host;
    // hosted Tingee reaches open-api.tingee.vn / uat-open-api.tingee.vn via allowlistedFetch only.
    paymentDisbursementSandbox?: PaymentDisbursementProvider;
    paymentDisbursement?: PaymentDisbursementProvider;
    // The real payment collection adapters this deployment offers (Wave 25-1, #12908, ADR-0025): Tingee calls only inbound collection endpoints through a host-bound allowlisted fetch.
    paymentCollectionHosted?: Readonly<Record<string, PaymentCollectionProvider>>;
    // The e-invoice provider adapters this deployment offers (ADR-0044, #2502), by adapter id; the worker alone uses them, with the credentials it opens.
    einvoiceProviders?: Readonly<Record<string, EInvoiceProvider>>;
    // The marketplace providers this deployment offers (ADR-0045 point 7, #2519), by adapter id; the worker alone uses them, with the credentials it opens.
    marketplaceProviders?: Readonly<Record<string, MarketplaceProvider>>;
    // Optional POS connector overrides (e.g. injected fetchImpl in DB tests; Refs #13957).
    posConnectorOptions?: PosApiConnectorOptions;
    // Dedicated write-only marketplace stock writers (#7360, Build 14e-1); used exclusively by QUEUES.marketplaceStockPush.
    marketplaceStockWriters?: Readonly<Record<string, MarketplaceStockWriter>>;
    // The adapters that run on Ludy's own partner app, with the app (#5491): the push relay resolves a partner connection's secret with it. Never logged, stored or returned.
    marketplacePartnerApps?: Readonly<Record<string, PartnerApp>>;
    // The MISA AMIS Kế toán client (#3854, S2b): built only where the deployment holds the integrator's ClientID, over a transport bound to developer.misa.vn by the egress guard. The test job alone
    // uses it, with the access code it opens.
    misaAmis?: AmisClient;
    // The MISA ASP client (#4111, S2 of #4103): there only where the deployment holds its own ClientID for that product. The connection test alone uses it so far.
    misaAsp?: AmisClient;
    // The push to MISA AMIS (S3b, #3902) is on only when the deployment says so (MISA_AMIS_PUSH=on); until the sandbox check has confirmed what the push assumes, no org's vouchers go to MISA.
    misaAmisPush?: boolean;
    // The push to MISA ASP is switched on too (MISA_ASP_PUSH=on, #4113): its own switch, so ASP's push can stay off while AMIS's runs.
    misaAspPush?: boolean;
    // The ad platform adapters this deployment offers (ADR-0040, #2217), by provider id: read-only, the worker alone uses
    // them, with the credentials it opens.
    adPlatforms?: Readonly<Record<string, AdPlatform>>;
    // The one call of an ad platform's writer that removes the app's permissions at the platform (#2296, W2-1), by the provider id of the connection whose
    // token is held: the narrowed view, never the writer. The revoke sweep alone uses it, with the sealed copy it opens.
    adRevokers?: Readonly<Record<string, AdRevoker>>;
    // The calls of a launch of an ad platform's writer (#2296, W2-3), by the provider id of the write connection: a frozen view with the creates (every object
    // paused), the find by tag and the resolution of targeting names, never the writer. The launch job alone uses it, with the credential it opens. A provider
    // without one has its launches left queued, untouched (Meta's is built only where ADS_LIVE_LAUNCH is on).
    adWriters?: Readonly<Record<string, LaunchWriter>>;
    // The one call of an ad platform's writer that pauses what a stopped launch made (#2296, W2-4a), by the provider id of the write connection: a frozen view that finds the
    // objects carrying the launch's tag and sets them PAUSED, never the writer. The pause job alone uses it, with the credential it opens.
    adPausers?: Readonly<Record<string, AdPauser>>;
    // The calls of an ad platform that switch on what an approved launch made (#2296, W2-4b), by the provider id of the write connection: a frozen view with `activate` and
    // `readStatus`, never the writer. The activation job alone uses it, with the credential it opens.
    adActivators?: Readonly<Record<string, AdActivator>>;
    // The calls of an ad platform that change a live launch's objects (#3835, W4), by the provider id of the write connection: a frozen view with a status change, the ad set's
    // budget and end time and a read, never the writer. The manage job alone uses it, with the credential it opens.
    adManagers?: Readonly<Record<string, AdManager>>;
    // The read of what an ad platform says of the objects of a launch (#3301), by the provider id of the write connection: a frozen view with `readStates` and no other call,
    // never the writer. The account's sync job alone uses it, with the credential it opens.
    adStateReaders?: Readonly<Record<string, AdStateReader>>;
    // The outside calendar adapters this deployment offers (#2123), by OAuth provider id.
    calendars?: Readonly<Partial<Record<string, CalendarAdapter>>>;
    // The meeting platform adapters this deployment offers (C1, #3173), by provider id: the sandbox, then Google Meet, Zoom and Teams (C2 to C4).
    meetingPlatforms?: Readonly<Partial<Record<string, MeetingPlatformAdapter>>>;
    // The shipping carrier adapters for CRM sales orders (#6823, GHN first): host-allowlisted to online-gateway.ghn.vn.
    shippingCarriers?: Readonly<Partial<Record<ShippingCarrierId, ShippingCarrierAdapter>>>;
    // GitHub, GitLab, and Bitbucket REST clients for Projects Git Integration hydration and outbound sync (#5158, #7031, ADR-0060).
    github?: GithubClient;
    gitlab?: GitlabClient;
    bitbucket?: BitbucketClient;
    // Ludy Mail provider adapters (#13487, Refs #13355, ADR-0071): Gmail, Outlook, DNS-pinned IMAP/SMTP, and local sandbox.
    mailProviders?: MailProvidersBundle;
    // Ludy Mail Phase 2 hosted mailbox provisioning adapter (#13566, Refs #13355, ADR-0071): Stalwart / external_imap / sandbox.
    mailProvisioning?: MailboxProvisioningAdapter;
  };
  // PUBLIC_URL, where Social short links (#706) point.
  publicUrl?: string;
  // APP_URL, where the links in mail and chat alerts open the web app (#2261). Unset: publicUrl.
  appUrl?: string;
  // The product name users see (BRAND_NAME, #1045), for the chat alert test line.
  brand?: string;
  // Queued mail (#548): the mailer, the templates queued mail is rendered from, and the bounce domain. Unset: queued
  // mail waits.
  mail?: Omit<MailQueueDeps, 'runtime' | 'publicUrl'>;
  // Browser push for Social notifications (#1238): the sender with the deployment's VAPID keys and the product name
  // the push shows as its title. Unset: no push is queued or sent.
  push?: { sender: PushSender; brand: string };
  // Open mobile native push sender (#4883); unset on self-host keeps native push disabled.
  nativePush?: NativePushSender;
  // The WORM fact stream (worm.ts, #891): the store batches go to and how long after a row is written it is archived.
  // Unset: nothing is archived.
  // restoreAlertDays: days the verifier alerts on a restore acknowledgement after the store wrote it (#2020).
  archive?: { store: ArchiveStore; lagSeconds: number; restoreAlertDays?: number };
  // The per-org abuse limits (#675). Unset: nothing is checked (use is still recorded).
  usageLimits?: UsageLimits;
  // Detective security alerts (#996): the alert webhook (null: the log only) and the thresholds (default
  // DEFAULT_SECURITY_THRESHOLDS).
  securityAlerts?: { target: WebhookTarget | null; thresholds?: SecurityThresholds };
  // The AI model's price per million input and output tokens, in the unit of the ai_cost limit. Unset: AI costs 0. Its
  // defaultMonthlyBudget (AI_DEFAULT_MONTHLY_BUDGET, #2382) is the monthly AI budget an org with none of its own gets;
  // unset: none.
  aiPrice?: {
    inputPerMTok: string;
    outputPerMTok: string;
    audioPerMinute?: string;
    imagePerUnit?: string;
    defaultMonthlyBudget?: string | null;
    // Server-side Billing snapshot port for AiMeter commercial cap and overage recording (#12738 Slice 1B).
    billingSnapshot?: BillingSnapshotPort | undefined;
    // Server-side Billing snapshot port for coworker entitlement reconciliation (#12738 Slice 1D).
    billingCoworkerSnapshot?: CoworkerBillingSnapshotPort | undefined;
    // Cross-process cache invalidation callback clearing all 4 worker billing caches on PG NOTIFY (#12738 Slice 1D).
    billingInvalidate?: ((orgId: string) => void) | undefined;
    // True when BILLING_ENTITLEMENTS_URL is configured (hosted commercial mode); skips deployment-default seeding sweep.
    billingCommercial?: boolean | undefined;
    // Optional signed HTTP overage batch reporter config (active ONLY when BILLING_USAGE_REPORT_URL is set).
    billingUsageReport?: BillingOverageReportConfig | undefined;
  };
  // Transcription of a meeting as the recorder's own Vy (#2578, M4b): the provider's endpoint. Unset: no job is queued or worked (the module works with it off).
  meetingsTranscribe?: { provider: MeetingsTranscribeDeps['provider']; measurer: MeetingsTranscribeDeps['measurer'] };
  // Back-pressure (#894): above this outbox lag the agent, bulk mail, archive and retention queues stop fetching
  // (default DEFAULT_OUTBOX_LAG_PAUSE_SECONDS).
  outboxLagPauseSeconds?: number;
}

// A person asked for a published variant to come down from its platform (#860).
interface SocialRemoveJob {
  orgId: string;
  variantId: string;
  provider: string;
  // The last remove call the person saw when they asked (null: none was made).
  after: string | null;
  // The watch of a planned takedown (#937), queued with its remove job to run once the ask went stale: it never calls
  // the platform.
  watch?: true;
}

// A person asked for a published variant's text to be corrected on its platform (#1223).
interface SocialEditJob {
  orgId: string;
  variantId: string;
  provider: string;
  // The last edit call the person saw when they asked (null: none was made).
  after: string | null;
}

interface SocialPublishJob {
  orgId: string;
  variantId: string;
  provider: string;
  // A person asked for the variant's first comment again (#587): the job posts the comment, not the post.
  comment?: true;
  // A person asked for the rest of the variant's thread again (#742).
  thread?: true;
  // The last comment (or thread) call the person saw when they asked (null: none was made).
  after?: string | null;
}

/** Sends a publish job for each variant with publishing work, for the providers this worker can publish to. */
export async function sweepSocialPublishing(
  boss: PgBoss,
  workerDb: Db,
  providers: ReadonlySet<string>,
  appOn: (orgId: string) => Promise<boolean> = async () => true,
  // Fails the org's variants that are more than an hour late in one step (social.publish.fail_late, #3462) and answers their ids, so a long switch-off tells the team once and no
  // job is queued for them. A failure here leaves them to the jobs' own begin, which fails them one by one.
  failLate: (orgId: string) => Promise<readonly string[]> = async () => [],
): Promise<number> {
  const { rows } = await sql<{ org_id: string; variant_id: string; provider: string }>`
    SELECT org_id, variant_id, provider FROM ludy_social.publish_due(${SOCIAL_SWEEP_LIMIT}::int, ${PUBLISH_STALE_SECONDS}::int, ${[...providers]}::text[])`.execute(workerDb);
  // An org whose Social is off (ADR-0053) gets no job: its overdue variants would be queued every 15 seconds, refused at the first gated call, retried and
  // dead-lettered. They stay as they are until the app is back on. One answer per org, not per variant.
  const answers = new Map<string, Promise<boolean>>();
  const orgOn = (orgId: string) => {
    let answer = answers.get(orgId);
    if (!answer) answer = appOn(orgId).catch(() => true);
    answers.set(orgId, answer);
    return answer;
  };
  // The distinct orgs are asked together, so one port that hangs delays no more than its own timeout, not one wait per org.
  const candidates = rows.filter((r) => providers.has(r.provider));
  const distinct = [...new Set(candidates.map((r) => r.org_id))];
  const on = new Map<string, boolean>();
  // In small groups: a pass lists up to SOCIAL_SWEEP_LIMIT variants, and every org asked is a tenant read and a billing port call.
  for (let i = 0; i < distinct.length; i += 20) {
    await Promise.all(distinct.slice(i, i + 20).map(async (org) => void on.set(org, await orgOn(org))));
  }
  // Per org, up to 20 at a time: the org's late variants are failed together first (#3462), then the jobs of the rest go out, so a big backlog of one org delays no other org's posts.
  const byOrg = new Map<string, typeof candidates>();
  for (const r of candidates) if (on.get(r.org_id) === true) byOrg.set(r.org_id, [...(byOrg.get(r.org_id) ?? []), r]);
  const orgs = [...byOrg.keys()];
  let queued = 0;
  let next = 0;
  // Inline, not a named helper: the egress invariant names a send by its enclosing function.
  await Promise.all(Array.from({ length: Math.min(20, orgs.length) }, async () => {
    for (let org = orgs[next++]; org !== undefined; org = orgs[next++]) {
      const failedLate = new Set(
        await failLate(org).catch((error: unknown) => {
          console.warn(`[social-publish] late posts of org ${org.slice(0, 8)} not failed together (${error instanceof Error ? error.name : typeof error})`);
          return [] as readonly string[];
        }),
      );
      const due = (byOrg.get(org) ?? []).filter((r) => !failedLate.has(r.variant_id));
      await Promise.all(
        due.map((r) =>
          boss.send(socialPublishQueue(r.provider), { orgId: r.org_id, variantId: r.variant_id, provider: r.provider } satisfies SocialPublishJob, {
            singletonKey: jobKey(r.org_id, socialPublishQueue(r.provider), r.variant_id),
            retryLimit: SOCIAL_PUBLISH_RETRY_LIMIT,
            retryDelay: 30,
            retryBackoff: true,
          }),
        ),
      );
      queued += due.length;
    }
  }));
  return queued;
}

/**
 * The application_name of this worker's database connections (#1951): 'crove-worker:' and the instance its heartbeat
 * names, which audit_event_stamp writes into every system-context audit row (detail.workerInstance), so an alert can
 * tie one process's work across orgs together. PostgreSQL keeps 63 bytes of it, so the composition root cuts the
 * instance to 50 characters for both (kernel.ts). Behind a transaction-mode pooler that does not track
 * application_name per client, the server connection running a transaction may carry another worker's name; direct
 * connections, the default, are exact.
 */
export function workerApplicationName(instance: string): string {
  return `crove-worker:${instance}`.slice(0, 63);
}

// The build a worker runs (#1952): LUDY_BUILD and LUDY_BUILD_TIME, null for a local build.
export interface WorkerBuild {
  id: string | null;
  time: string | null;
}

/**
 * Records that this worker is alive, the modules whose queues it works and the build it runs
 * (ludy_kernel.worker_beat, ludy_worker only): the prober ages only those queues, so a module left out does not read
 * as stuck workers (#1877), and the API's /readyz waits while a live worker runs an older build (#1952).
 */
export async function beat(workerDb: Db, instance: string, modules: readonly string[], build: WorkerBuild = { id: null, time: null }): Promise<void> {
  await sql`SELECT ludy_kernel.worker_beat(${instance.slice(0, 128)}, ${[...modules]}::text[], ${build.id}::text, ${build.time}::timestamptz)`.execute(workerDb);
}

/**
 * Deletes refusal tally windows older than keepDays (ludy_kernel.refusal_tally_prune, ludy_worker only), batch by
 * batch until none is left, and returns how many rows went. Several workers may run it at once; each batch is its
 * own statement.
 */
export async function pruneRefusalTally(workerDb: Db, keepDays: number): Promise<number> {
  let total = 0;
  for (;;) {
    const { rows } = await sql<{ n: number }>`
      SELECT ludy_kernel.refusal_tally_prune(${keepDays}::integer, ${REFUSAL_TALLY_PRUNE_BATCH}::integer) AS n`.execute(workerDb);
    const n = rows[0]?.n ?? 0;
    total += n;
    if (n < REFUSAL_TALLY_PRUNE_BATCH) return total;
  }
}

/**
 * Deletes security_event windows older than SECURITY_EVENT_RETENTION_DAYS (ludy_kernel.security_event_prune,
 * ludy_worker only), batch by batch, and returns how many rows went.
 */
export async function pruneSecurityEvents(workerDb: Db): Promise<number> {
  let total = 0;
  for (;;) {
    const { rows } = await sql<{ n: number }>`
      SELECT ludy_kernel.security_event_prune(${SECURITY_EVENT_RETENTION_DAYS}::integer, ${SECURITY_EVENT_PRUNE_BATCH}::integer) AS n`.execute(workerDb);
    const n = rows[0]?.n ?? 0;
    total += n;
    if (n < SECURITY_EVENT_PRUNE_BATCH) return total;
  }
}

/**
 * Deletes ai_step rows older than AI_STEP_RETENTION_DAYS (ludy_kernel.ai_step_prune, ludy_worker only), batch by batch, and returns how many rows went.
 */
export async function pruneAiSteps(workerDb: Db): Promise<number> {
  let total = 0;
  for (;;) {
    const { rows } = await sql<{ n: number }>`
      SELECT ludy_kernel.ai_step_prune(${AI_STEP_RETENTION_DAYS}::integer, ${AI_STEP_PRUNE_BATCH}::integer) AS n`.execute(workerDb);
    const n = rows[0]?.n ?? 0;
    total += n;
    if (n < AI_STEP_PRUNE_BATCH) return total;
  }
}

// The sign-out job's data: the user whose session it is (#1970), or, for a job made from an event emitted before the
// switch, the identity provider subject itself. The job table holds no subject otherwise.
export type SignOutJob = { userId?: string; subject?: string; sessionId: string; scope: 'local' | 'global' };

// The identity provider subject of a user account (ludy_kernel.user_auth_subject, ludy_worker only), or null.
export async function authSubject(workerDb: Db, userId: string): Promise<string | null> {
  const { rows } = await sql<{ subject: string | null }>`SELECT ludy_kernel.user_auth_subject(${userId}::uuid) AS subject`.execute(workerDb);
  return rows[0]?.subject ?? null;
}

/**
 * One attempt of the Supabase Auth sign-out job. Best effort: the revoked record already blocks the session in
 * Ludy. A failure is rethrown so pg-boss retries it with backoff; the last one is logged as an ALERT for the
 * operator, because the session's refresh tokens then live on upstream.
 */
export async function runSignOut(revoker: SessionRevoker | null | undefined, target: SignOutTarget, retryCount: number): Promise<void> {
  const label = `${target.scope} sign-out of session ${target.sessionId.slice(0, 8)}`;
  if (!revoker) {
    console.warn(`[signout] ${label}: no Supabase Auth sign-out configured; revoked in Ludy only`);
    return;
  }
  try {
    await revoker.signOut(target);
    console.log(`[signout] ${label} done in Supabase Auth`);
  } catch (error) {
    if (retryCount < SIGN_OUT_RETRY_LIMIT) throw error;
    opsAlert(`[signout] ALERT ${label}: Supabase Auth sign-out failed after ${retryCount + 1} attempts; revoked in Ludy only`, error);
  }
}

// The extraction job's last attempt failed: records a failed run, so the file never stays "being read". `archive` is
// what the attempt learned about the file (undefined when its lookup failed too). A file whose lookup keeps failing is
// recorded as a document; should the file turn out to be a ZIP (#432), that refusal (ARCHIVE_NOT_READ) records the
// failed opening of an archive instead.
export async function recordLastAttemptFailure(
  runtime: Runtime,
  orgId: string,
  fileId: string,
  version: number | undefined,
  archive: ArchiveSource | null | undefined,
  // The last attempt's error: whether the document or the reading service failed (#1998).
  error?: unknown,
): Promise<void> {
  const known = archive === undefined ? await archiveSource(runtime, orgId, fileId).catch(() => undefined) : archive;
  const failArchive = () => recordArchiveFailure(runtime, orgId, fileId, 'Không mở được tệp ZIP sau nhiều lần thử; hãy tải lại tệp');
  // A re-read someone asked for (#2142) that never ended belongs to a bank statement (only a statement's ZIP is read
  // again): its pending run is failed, on its own version, never answered as the opening of an archive, which would find
  // the earlier run and leave this one pending until it goes stale.
  if (known && version !== undefined) {
    await recordStatementReadFailure(runtime, orgId, fileId, version, 'Không đọc lại được sao kê sau nhiều lần thử; hãy bấm Đọc lại sau ít phút');
    return;
  }
  if (known) {
    await failArchive();
    return;
  }
  try {
    // Every attempt threw. The AI refusing this document itself (a request it rejects, an answer that never fits the
    // schema) is the document's failure; anything else is the reading service's, which the prober counts (#1998).
    await recordExtractionFailure(
      runtime,
      orgId,
      fileId,
      'Không đọc được chứng từ sau nhiều lần thử; hãy kiểm tra cấu hình AI hoặc gửi tệp XML',
      version,
      aiDocumentFailure(error) ? 'document' : 'service',
    );
  } catch (error) {
    if (known === undefined && error instanceof DomainError && error.code === 'ARCHIVE_NOT_READ') {
      await failArchive();
      return;
    }
    throw error;
  }
}

export interface OrderShipmentCreateJobDeps {
  runtime: WorkerDeps['runtime'];
  broker: NonNullable<WorkerDeps['channels']>['broker'] | null | undefined;
  shippingCarriers: NonNullable<WorkerDeps['channels']>['shippingCarriers'] | null | undefined;
}

/** Executes a single crm-order-shipment-create job (exported for focused worker tests, #12622). */
export async function processOrderShipmentCreateJob(
  deps: OrderShipmentCreateJobDeps,
  jobData: { orgId: string; shipmentId: string },
): Promise<void> {
  const { orgId, shipmentId } = jobData;
  const actor = { type: 'system' as const, component: 'crm.order.shipment' };
  const payload = await deps.runtime.query<OrderShipmentWorkerPayload | null>(
    'crm.order.shipment_send_read',
    { shipmentId, expectedStatus: 'queued' },
    { actor, orgId },
  );
  if (!payload) {
    await deps.runtime.execute('crm.order.shipment_settle', { shipmentId, status: 'failed', errorCode: 'SKIPPED_BEFORE_CREATE', onlyUnclaimed: true }, { actor, orgId });
    return;
  }
  const broker = deps.broker;
  const adapter = deps.shippingCarriers?.[payload.carrier];
  if (!broker || !adapter) {
    const notConfigured = payload.carrier === 'ghn' ? 'GHN_NOT_CONFIGURED' : 'CARRIER_NOT_CONFIGURED';
    await deps.runtime.execute('crm.order.shipment_settle', { shipmentId, status: 'failed', errorCode: notConfigured, onlyUnclaimed: true }, { actor, orgId });
    return;
  }
  let token: string;
  try {
    const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: payload.channelConnectionId }, { actor, orgId });
    token = broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
  } catch (error) {
    const code = error instanceof DomainError ? error.code : payload.carrier === 'ghn' ? 'GHN_CREDENTIAL_ERROR' : 'CARRIER_CREDENTIAL_ERROR';
    await deps.runtime.execute('crm.order.shipment_settle', { shipmentId, status: 'failed', errorCode: code.slice(0, 64), onlyUnclaimed: true }, { actor, orgId });
    return;
  }
  const claim = await deps.runtime.execute<{ claimed: boolean; configChanged?: true; settled?: true }>('crm.order.shipment_claim', { shipmentId, expectedStatus: 'queued' }, { actor, orgId });
  if (!claim.claimed) {
    // The carrier config or channel connection changed after the fee was approved (#12424): never dispatch at a price nobody approved.
    // Current kernels settle the shipment atomically inside crm.order.shipment_claim (#12622); settle here only for an older kernel during rolling deploy.
    if (claim.configChanged && !claim.settled) {
      await deps.runtime.execute('crm.order.shipment_settle', { shipmentId, status: 'failed', errorCode: 'CARRIER_CONFIG_CHANGED', onlyUnclaimed: true }, { actor, orgId });
    }
    return;
  }
  const created = await adapter.createShipment({
    token,
    shopId: payload.shopId,
    clientOrderCode: `${payload.orderNumber.slice(0, 41)}-${payload.shipmentId.slice(0, 8)}`,
    fromName: payload.fromName,
    fromPhone: payload.fromPhone,
    fromAddress: payload.fromAddress,
    fromProvince: payload.fromProvince,
    fromDistrict: payload.fromDistrict,
    fromProvinceId: payload.fromProvinceId,
    fromDistrictId: payload.fromDistrictId,
    fromWardCode: payload.fromWardCode,
    toName: payload.recipientName,
    toPhone: payload.recipientPhone,
    toAddress: payload.recipientAddress,
    toProvince: payload.toProvince,
    toDistrict: payload.toDistrict,
    toProvinceId: payload.toProvinceId,
    toDistrictId: payload.toDistrictId,
    toWardCode: payload.toWardCode,
    weightGrams: payload.weightGrams,
    serviceTypeId: payload.serviceTypeId,
    codAmountVnd: payload.codAmountVnd,
    insuranceValueVnd: payload.orderTotalVnd,
    items: payload.items,
  });
  await deps.runtime.execute(
    'crm.order.shipment_settle',
    {
      shipmentId,
      status: created.kind,
      trackingCode: created.kind === 'created' ? created.trackingCode : null,
      carrierOrderId: created.kind === 'created' ? created.carrierOrderId : null,
      actualFeeVnd: created.kind === 'created' ? created.actualFeeVnd : null,
      expectedDeliveryAt: created.kind === 'created' ? created.expectedDeliveryAt : null,
      errorCode: created.kind === 'created' ? null : created.code,
    },
    { actor, orgId },
  );
}

export async function startWorker(deps: WorkerDeps): Promise<() => Promise<void>> {
  const boss = new PgBoss({ connectionString: deps.connectionString, schema: JOB_SCHEMA, migrate: false, createSchema: false });
  // Every job runs with its queue, its id and the org its payload names on its log lines (#2175).
  // The queues whose job runs a keeping duty (stop spend, revoke, retention, an AI agent's approval) are not ended quietly on MODULE_OFF: a refusal there
  // is a defect and fails loudly, retried and dead-lettered as before.
  withJobLogContext(boss, {
    loudQueues: new Set<string>([QUEUES.adsPause, QUEUES.adsRevoke, QUEUES.notesMemberPurge, QUEUES.notesTodoFeedRevoke, QUEUES.notesTrash, QUEUES.crmImportExpire, QUEUES.agentProposal, QUEUES.mailRevoke, QUEUES.mailHostedRevoke]),
    // The queues whose job makes a call at a platform or a provider and then records it (recordAfterCall): the first attempt may fail loudly on a refused record, and
    // its retries then end loudly too, so the job reaches the dead letter queue and a person learns of it. Their work() asks for the job's metadata (retryCount).
    loudOnRetryQueues: new Set<string>([QUEUES.adsLaunch, QUEUES.adsActivate, QUEUES.adsManage, QUEUES.einvoiceIssue, QUEUES.mailSend]),
  });
  boss.on('error', (error) => console.error('[pg-boss]', error));
  await boss.start();

  const exportRetentionDays = deps.exportRetentionDays ?? DEFAULT_EXPORT_RETENTION_DAYS;
  const exportSealer = deps.exportSealer ?? new ExportSealer(null);
  if (!deps.exportSealer) console.warn('[org-export] no export sealer configured: exports are stored unencrypted');

  // Jobs of a module this deployment leaves out are not worked and never queued (LUDY_MODULES, plan Decision 12).
  // Reading files is the finance module's job today: without it an uploaded file is stored and stays unread.
  const finance = deps.runtime.installed('finance');
  const social = deps.runtime.installed('social');
  const crm = deps.runtime.installed('crm');
  const notes = deps.runtime.installed('notes');
  const sign = deps.runtime.installed('sign');
  const ads = deps.runtime.installed('ads');
  const email = deps.runtime.installed('email');
  const ludyMail = deps.runtime.installed('mail');
  const hr = deps.runtime.installed('hr');
  const projects = deps.runtime.installed('projects');
  // A cron job of a module left out (#1471): a schedule a run with the module saved stays in pg-boss, which would queue
  // ticks nobody works and the prober would report as stuck. So it is taken off, and the ticks it queued (no data) go.
  const dropCron = async (queue: string) => {
    await boss.unschedule(queue);
    await boss.deleteQueuedJobs(queue);
  };
  // Background, agent and bulk queues, paused under back-pressure (#894, plan §4.9). Registered with background.add.
  const background = new PausableWork(boss);
  const batchTaxLimiter = new TaxLookupLimiter();
  const batchWebsiteProbe = createCompanyWebsiteProbeService({ perUserPerMinute: 120, perOrgPerMinute: 120 });

  if (finance) console.log(`[extract] up to ${extractWorkers(deps.extract)} extract job(s) at once`);
  // The AI budget meter of the worker's own model calls (#2382): an extraction counts against its org as the system.
  const defaultAiBudget = deps.aiPrice?.defaultMonthlyBudget ?? null;
  const billingSnapshot = deps.aiPrice?.billingSnapshot;
  const billingCommercial = deps.aiPrice?.billingCommercial;
  const aiMeter = systemMeter(deps.runtime, {
    price: deps.aiPrice,
    defaultMonthlyBudget: defaultAiBudget,
    billingSnapshot,
  });
  // Run with the agent sweep: gives an org with no budget the deployment's default, and tells the owners and admins once
  // when a budget crossed its warning percentage or 100%. Documents waiting for the budget need no sweep: their own read
  // is asked again every few minutes (extractAndPropose). Each step is best effort and never stops the other.
  const aiBudgetSweep = async (): Promise<void> => {
    const system = { type: 'system' as const, component: 'kernel.ai_meter' };
    const attempt = async (what: string, step: () => Promise<number>) => {
      try {
        const n = await step();
        if (n > 0) console.log(`[ai-budget] sweep: ${what} ${n}`);
      } catch (error) {
        console.error(`[ai-budget] sweep: ${what} failed`, error instanceof Error ? error.message : error);
      }
    };
    if (defaultAiBudget && !billingCommercial) {
      await attempt('gave the default budget to', async () => {
        const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_kernel.ai_budget_seed_due(${AI_BUDGET_SWEEP_LIMIT}::int)`.execute(deps.workerDb);
        for (const row of rows) await deps.runtime.execute('kernel.ai.budget.ensure_default', { monthlyLimit: defaultAiBudget }, { actor: system, orgId: row.org_id });
        return rows.length;
      });
    } else if (billingCommercial && billingSnapshot) {
      await attempt('disarmed legacy deployment defaults for', async () => {
        const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_kernel.ai_budget_default_armed_orgs(${AI_BUDGET_SWEEP_LIMIT}::int)`.execute(deps.workerDb);
        let disarmed = 0;
        for (const row of rows) {
          const snap = await billingSnapshot(row.org_id).catch(() => ({ kind: 'unavailable' as const }));
          if (snap.kind === 'fresh') {
            await deps.runtime.execute('kernel.ai.budget.ensure_default', { monthlyLimit: defaultAiBudget ?? '0' }, { actor: system, orgId: row.org_id });
            disarmed += 1;
          }
        }
        return disarmed;
      });
    }
    await attempt('told owners of', async () => {
      const { rows } = await sql<{ org_id: string; scope: string; target: string; level: string }>`SELECT org_id, scope, target, level FROM ludy_kernel.ai_budget_crossings(${AI_BUDGET_SWEEP_LIMIT}::int)`.execute(deps.workerDb);
      for (const row of rows) await deps.runtime.execute('kernel.ai.budget.notify', { scope: row.scope, target: row.target, level: row.level }, { actor: system, orgId: row.org_id });
      return rows.length;
    });
  };

  // version: a requested re-extraction (kernel.file.reextract_requested); absent for the first read of a new file.
  // pg-boss waits the polling interval between fetches (2 s by default, less the job's run time), so a batch of 200
  // documents (bulk intake, #314) would wait about 400 s; 0.5 s, the shortest it allows, lets one sandbox call follow
  // the other. An idle worker asks for extraction jobs twice a second.
  if (finance) await boss.work<ExtractJob>(QUEUES.extract, { batchSize: 1, localConcurrency: extractWorkers(deps.extract), pollingIntervalSeconds: EXTRACT_POLL_SECONDS }, async ([job]) => {
    if (!job) return;
    const { orgId, fileId, version } = job.data;
    // A ZIP archive (#314) is opened into documents of its own instead of being read; it is never read again.
    // undefined until it is known; a lookup that fails is retried with the job like any other step.
    let archive: ArchiveSource | null | undefined;
    try {
      // A bank statement (#2142), an .xlsx (which arrives as a ZIP) or a CSV, is stored as the bank lines of its mapped
      // account; a file the sandbox does not read as one goes on as before. A re-read someone asked for (a statement that
      // named an account no one had mapped yet) comes with its version and is read the same way.
      // A marketplace order report (#2515) is tried first: its headers are told apart by words only the platforms use, and a bank statement reader would take any sheet with a date and an
      // amount. A file that is no order report goes on to the bank statement reader as before.
      const report = await readMarketplaceFile({ runtime: deps.runtime, store: deps.store, extract: deps.extract }, orgId, fileId, job.retryCount, version);
      if (report.handled) {
        console.log(`[extract] file ${fileId}: marketplace order report`);
        return;
      }
      // A marketplace income report (#2516) is tried next: its headers carry an order number and a released amount, which no order report or bank statement has.
      // The order report's call already said whether the file is an income report (#2753): a sheet that is none, a bank statement among them, is not parsed a second time for it.
      const income = report.notIncome ? { handled: false } : await readMarketplaceIncomeFile({ runtime: deps.runtime, store: deps.store, extract: deps.extract }, orgId, fileId, job.retryCount, version);
      if (income.handled) {
        console.log(`[extract] file ${fileId}: marketplace income report`);
        return;
      }
      const statement = await readStatementFile({ runtime: deps.runtime, store: deps.store, extract: deps.extract }, orgId, fileId, job.retryCount, version);
      if (statement.handled) {
        console.log(`[extract] file ${fileId}: bank statement`);
        return;
      }
      archive = await archiveSource(deps.runtime, orgId, fileId);
      if (archive && version !== undefined) {
        // A re-read asked for on a ZIP the sandbox no longer reads as a statement (#2142): its run ends here with the reason,
        // not pending until it goes stale. An archive of documents is never read again, so none has a version.
        await recordStatementReadFailure(deps.runtime, orgId, fileId, version, 'Tệp không còn được nhận ra là sao kê ngân hàng');
        return;
      }
      if (archive) {
        const { fileIds } = await expandArchive({ runtime: deps.runtime, store: deps.store, extract: deps.extract }, orgId, archive, job.retryCount);
        console.log(`[extract] archive ${fileId}: ${fileIds.length} file(s)`);
      } else {
        const done = await extractAndPropose(
          { runtime: deps.runtime, store: deps.store, extractor: deps.extractor, extract: deps.extract, limits: deps.usageLimits, meter: aiMeter },
          orgId,
          fileId,
          version,
        );
        // Over its org's daily limit (#675): read once the org is back under it, in its org's group as before.
        if (done.deferred) {
          await boss.send(QUEUES.extract, job.data, {
            group: jobGroup(orgId, QUEUES.extract),
            startAfter: new Date(done.deferred),
            retryLimit: EXTRACT_RETRY_LIMIT,
            retryDelay: 20,
            retryBackoff: true,
          });
          console.log(`[extract] file ${fileId}: over the org's limit or AI budget, deferred to ${done.deferred}`);
        }
      }
    } catch (error) {
      // An app that is off for the org (ADR-0053) ends the job at the wrapper: no stack trace, no retries, no failed run recorded.
      if (moduleOffOf(error) !== null) throw error;
      console.error(`[extract] file ${fileId}${version ? ` version ${version}` : ''} attempt ${job.retryCount + 1}`, error);
      if (job.retryCount < EXTRACT_RETRY_LIMIT) throw error;
      // The last attempt records a failed run either way, so the file never stays "being read".
      await recordLastAttemptFailure(deps.runtime, orgId, fileId, version, archive, error);
    }
  });

  // The tax portal's purchase list (#465): read in crove-extract and recorded on its list. After the last failed
  // attempt the list is recorded as failed, so it never stays "being read"; the accountant imports the file again.
  if (finance) await boss.work<PortalListJob>(QUEUES.portalList, { batchSize: 1, pollingIntervalSeconds: EXTRACT_POLL_SECONDS }, async ([job]) => {
    if (!job) return;
    const { orgId, listId } = job.data;
    try {
      const done = await importPortalList({ runtime: deps.runtime, store: deps.store, extract: deps.extract }, orgId, listId, job.retryCount);
      if (done) console.log(`[portal-list] list ${listId}: ${done.rows} row(s)`);
    } catch (error) {
      if (moduleOffOf(error) !== null) throw error;
      console.error(`[portal-list] list ${listId} attempt ${job.retryCount + 1}`, error);
      if (job.retryCount < PORTAL_LIST_RETRY_LIMIT) throw error;
      await recordPortalListFailure(deps.runtime, orgId, listId, 'Không đọc được danh sách sau nhiều lần thử; hãy nhập lại tệp');
    }
  });

  // Async MISA 5-catalog .xlsx sync (#13538): runs on worker where EXTRACT_URL is configured; dead-letter marks failed.
  if (finance) await boss.work<MisaCatalogSyncJob>(QUEUES.misaCatalogSync, { batchSize: 1, pollingIntervalSeconds: EXTRACT_POLL_SECONDS }, async ([job]) => {
    if (!job) return;
    try {
      const done = await runMisaCatalogSyncJob({
        runtime: deps.runtime,
        store: deps.store,
        extract: deps.extract,
        job: job.data,
        retryCount: job.retryCount,
        retryLimit: MISA_CATALOG_SYNC_RETRY_LIMIT,
      });
      if (done.outcome !== 'skipped') {
        console.log(`[misa-catalog] slot ${job.data.catalogSlot} org ${job.data.orgId.slice(0, 8)}: ${done.outcome}`);
      }
    } catch (error) {
      if (moduleOffOf(error) !== null) throw error;
      console.error(`[misa-catalog] slot ${job.data.catalogSlot} attempt ${job.retryCount + 1}`, error);
      if (job.retryCount < MISA_CATALOG_SYNC_RETRY_LIMIT) throw error;
      await deps.runtime.execute(
        'finance.misa_master_catalog.record_sync',
        {
          legalEntityId: job.data.legalEntityId,
          catalogSlot: job.data.catalogSlot,
          fileId: job.data.fileId,
          ...(job.data.requestedAt ? { requestedAt: job.data.requestedAt } : {}),
          outcome: 'failed',
          errorCode: 'MISA_CATALOG_SYNC_DEAD_LETTER',
          errorMessage: 'Đồng bộ danh mục MISA thất bại sau nhiều lần thử; vui lòng tải lên lại tệp.',
        },
        { actor: { type: 'system', component: 'finance.misa_catalog' }, orgId: job.data.orgId },
      );
      throw error;
    }
  });

  // Fiscal year archive packages (#922). A build that keeps failing is logged after its last attempt, as for the org
  // export; the owner sees the request as still in progress until it is recorded, and may ask again an hour later.
  if (finance) await background.add(QUEUES.yearArchive, () => boss.work<YearArchiveJob>(QUEUES.yearArchive, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const { orgId, year, requestCommandId } = job.data;
    try {
      const done = await runYearArchive({ runtime: deps.runtime, store: deps.store, ...(deps.brand ? { brand: deps.brand } : {}) }, orgId, year, { requestCommandId });
      console.log(`[year-archive] org ${orgId} year ${year}: ${done.recorded ? 'built' : 'already built'}`);
    } catch (error) {
      if (job.retryCount < YEAR_ARCHIVE_RETRY_LIMIT) throw error;
      opsAlert(`[year-archive] ALERT archive of org ${orgId} year ${year} failed after ${job.retryCount + 1} attempts`, error);
    }
  }));

  if (finance) {
    await boss.work<ClosingDossierPdfJob>(
      QUEUES.closingDossierPdf,
      { batchSize: 1, localConcurrency: extractWorkers(deps.extract), pollingIntervalSeconds: EXTRACT_POLL_SECONDS, includeMetadata: true },
      async ([job]) => {
        if (!job) return;
        await runClosingDossierPdfJob(
          { runtime: deps.runtime, store: deps.store, extract: deps.extract },
          job.data,
          job.retryCount ?? 0,
        );
      },
    );
  }

  // The raw message is deleted once it is filed or dropped; after the last failed attempt it is kept for
  // investigation (each delivery owns its blob, so no other job can still need it), and the daily retention job
  // deletes it INBOUND_BLOB_MAX_AGE_DAYS later (issue #212).
  await boss.work<InboundJob>(QUEUES.inbound, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const label = job.data.sha256.slice(0, 12);
    try {
      const result = await processInboundEmail(
        { runtime: deps.runtime, store: deps.store, domain: deps.inboundDomain, extract: deps.extract, limits: deps.usageLimits, attachmentAiEnabled: true },
        job.data,
        job.retryCount,
      );
      // Over its org's daily limit (#675): queued again for when the org is back under it, with its blob kept.
      if ('deferred' in result) {
        await boss.send(QUEUES.inbound, job.data, { singletonKey: systemJobKey(QUEUES.inbound, job.data.blobId), startAfter: new Date(result.deferred), retryLimit: INBOUND_RETRY_LIMIT, retryDelay: 20, retryBackoff: true });
        console.log(`[inbound] message ${label}: over the org's daily limit, deferred to ${result.deferred}`);
        return;
      }
      console.log(
        `[inbound] message ${label}: ${'bounce' in result ? `bounce report, ${result.bounce}` : 'unsubscribe' in result ? `unsubscribe, ${result.unsubscribe}` : 'conversation' in result ? `conversation mail, ${result.conversation}${result.reason ? ` (${result.reason})` : ''}` : result.duplicate ? 'duplicate' : `${result.fileIds.length} file(s)`}`,
      );
    } catch (error) {
      // A message no org can receive (unknown or closed recipient, invalid content) is dropped, not retried.
      if (!(error instanceof DomainError && error.status !== 409 && error.status < 500)) {
        console.error(`[inbound] message ${label} attempt ${job.retryCount + 1}`, error);
        throw error;
      }
      console.warn(`[inbound] message ${label} dropped: ${error.code}`);
    }
    await deps.store.delete(inboundKey(job.data.blobId));
  });

  // A delivery event (#539): recorded in its mail's org, or dropped when no mail of Ludy has the provider's id.
  await boss.work<MailEventJob>(QUEUES.mailEvent, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const label = `${job.data.provider}:${job.data.providerEventId.slice(0, 16)}`;
    try {
      const result = await processMailEvent({ runtime: deps.runtime, workerDb: deps.workerDb }, job.data);
      if ('dropped' in result) console.warn(`[mail-event] ${label} dropped: ${result.dropped}`);
    } catch (error) {
      console.error(`[mail-event] ${label} attempt ${job.retryCount + 1}`, error);
      throw error;
    }
  });

  // Queued mail (#548): a sweep queues what is due; system and transactional mail go out at once, marketing one at a
  // time with a gap. Without a mailer (tests, an embedder) queued mail stays queued.
  const mail = deps.mail;
  if (mail) {
    const mailDeps: MailQueueDeps = {
      runtime: deps.runtime,
      ...mail,
      store: deps.store,
      ...(deps.channels?.broker ? { broker: deps.channels.broker } : {}),
      publicUrl: deps.appUrl ?? deps.publicUrl ?? '',
      apiPublicUrl: deps.publicUrl ?? deps.appUrl ?? '',
      workerDb: deps.workerDb,
    };
    const sendMail = async (job: { data: MailJob; retryCount: number } | undefined, gap: number) => {
      if (!job) return;
      const label = job.data.messageId.slice(0, 8);
      try {
        const done = await runMailJob(mailDeps, job.data);
        if (done.action === 'recorded') console.log(`[mail] ${label}: ${done.outcome}${done.code ? ` ${done.code}` : ''}`);
        else if (done.action === 'suppressed') console.log(`[mail] ${label}: suppressed`);
      } catch (error) {
        console.error(`[mail] ${label} attempt ${job.retryCount + 1}: ${mailErrorCode(error)}`);
        throw error;
      } finally {
        if (gap > 0) await new Promise<void>((resolve) => setTimeout(resolve, gap));
      }
    };
    await boss.work<MailJob>(MAIL_SEND_QUEUE, { batchSize: 1 }, async ([job]) => sendMail(job, 0));
    await background.add(MAIL_BULK_QUEUE, () => boss.work<MailJob>(MAIL_BULK_QUEUE, { batchSize: 1 }, async ([job]) => sendMail(job, MAIL_BULK_GAP_MS)));
  }
  let mailSweeping = false;
  const mailSweep = async () => {
    if (mailSweeping || !mail) return;
    mailSweeping = true;
    try {
      await sweepMail(boss, deps.workerDb, deps.runtime, mail.mailer, deps.channels?.broker ?? mail.broker ?? null);
    } catch (error) {
      console.error(`[mail] sweep: ${mailErrorCode(error)}`);
    } finally {
      mailSweeping = false;
    }
  };
  const mailTimer = mail ? setInterval(() => void mailSweep(), MAIL_SWEEP_MS) : null;
  void mailSweep();

  let emailCampaignSweeping = false;
  const emailCampaignSweep = async () => {
    if (emailCampaignSweeping || !mail || !deps.runtime.installed('email')) return;
    emailCampaignSweeping = true;
    try {
      await sweepEmailCampaigns(deps.workerDb, deps.runtime);
    } catch (error) {
      console.error(`[email.campaign] sweep: ${mailErrorCode(error)}`);
    } finally {
      emailCampaignSweeping = false;
    }
  };
  const emailCampaignTimer = mail && deps.runtime.installed('email') ? setInterval(() => void emailCampaignSweep(), EMAIL_CAMPAIGN_SWEEP_MS) : null;
  void emailCampaignSweep();

  let emailSequenceSweeping = false;
  const emailSequenceSweep = async () => {
    if (emailSequenceSweeping || !mail || !deps.runtime.installed('email')) return;
    emailSequenceSweeping = true;
    try {
      await sweepEmailSequences(deps.workerDb, deps.runtime);
    } catch (error) {
      console.error(`[email.sequence] sweep: ${mailErrorCode(error)}`);
    } finally {
      emailSequenceSweeping = false;
    }
  };
  const emailSequenceTimer = mail && deps.runtime.installed('email') ? setInterval(() => void emailSequenceSweep(), EMAIL_SEQUENCE_SWEEP_MS) : null;
  void emailSequenceSweep();

  let emailJourneySweeping = false;
  const emailJourneySweep = async () => {
    if (emailJourneySweeping || !mail || !deps.runtime.installed('email')) return;
    emailJourneySweeping = true;
    try {
      await sweepEmailJourneys(deps.workerDb, deps.runtime);
    } catch (error) {
      console.error(`[email.journey] sweep: ${mailErrorCode(error)}`);
    } finally {
      emailJourneySweeping = false;
    }
  };
  const emailJourneyTimer = mail && deps.runtime.installed('email') ? setInterval(() => void emailJourneySweep(), EMAIL_JOURNEY_SWEEP_MS) : null;
  void emailJourneySweep();

  await boss.work<SignOutJob>(QUEUES.signOut, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const { sessionId, scope } = job.data;
    const label = `${scope} sign-out of session ${sessionId.slice(0, 8)}`;
    // A job the previous release's relay made from an event of this one has the subject `undefined` and no user: its
    // session cannot be signed out upstream.
    if (job.data.subject === 'undefined') {
      opsAlert(`[signout] ALERT ${label}: the job names no account (made by the previous release from a newer event); revoked in Ludy only`);
      return;
    }
    let subject: string | null;
    try {
      subject = job.data.subject ?? (job.data.userId ? await authSubject(deps.workerDb, job.data.userId) : null);
    } catch (error) {
      if (job.retryCount < SIGN_OUT_RETRY_LIMIT) throw error;
      opsAlert(`[signout] ALERT ${label}: the account's subject could not be read after ${job.retryCount + 1} attempts; revoked in Ludy only`, error);
      return;
    }
    if (!subject) {
      console.warn(`[signout] ${label}: the account has no identity provider subject; revoked in Ludy only`);
      return;
    }
    await runSignOut(deps.revoker, { subject, sessionId, scope }, job.retryCount);
  });

  // Org export after kernel.org.offboard (issue #38). After the last failed attempt the owner can ask again (the same
  // command while the org is offboarding).
  await boss.work<OrgExportJob>(QUEUES.orgExport, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const { orgId } = job.data;
    try {
      const record = await runOrgExport(
        { runtime: deps.runtime, store: deps.store, sealer: exportSealer, retentionDays: exportRetentionDays },
        orgId,
      );
      console.log(`[org-export] org ${orgId}: ${record.parts.length} part(s), ${record.fileCount} file(s), ${record.encryption}, expires ${record.expiresAt}`);
    } catch (error) {
      if (job.retryCount < ORG_EXPORT_RETRY_LIMIT) throw error;
      opsAlert(`[org-export] ALERT export of org ${orgId} failed after ${job.retryCount + 1} attempts`, error);
    }
  });

  // Retention purges (plan §4.9), on a schedule registered idempotently at boot; pg_cron is not required. The same run
  // deletes abandoned staging objects of presigned uploads (issue #223), leftover raw inbound mail and expired org
  // exports (issue #212).
  const keepDays = deps.refusalTallyRetentionDays ?? DEFAULT_REFUSAL_TALLY_RETENTION_DAYS;
  await background.add(QUEUES.retention, () => boss.work(QUEUES.retention, { batchSize: 1 }, async () => {
    try {
      await runRetention(deps.workerDb);
      const mailCleared = await purgeMail(deps.workerDb);
      console.log(`[retention] ${Object.entries(mailCleared).map(([store, n]) => `${store}=${n}`).join(' ')}`);
      const pruned = await pruneRefusalTally(deps.workerDb, keepDays);
      const securityEvents = await pruneSecurityEvents(deps.workerDb);
      // Dismissed and old dead-letter Inbox items (#1747), each org in its own system context.
      const inboxItems = await pruneInboxItems({ runtime: deps.runtime, workerDb: deps.workerDb });
      const aiSteps = await pruneAiSteps(deps.workerDb);
      console.log(`[retention] refusal_tally=${pruned} security_event=${securityEvents} inbox_item=${inboxItems} ai_step=${aiSteps}`);
      // Threads past their org's retention (CV6, #2305), each org in its own system context.
      const conversations = await purgeExpiredConversations({ runtime: deps.runtime, workerDb: deps.workerDb });
      console.log(`[retention] conversation_threads=${conversations}`);
    } finally {
      // Each catches its own errors; they run even when a database purge failed.
      // Meeting audio, video and text past the periods stamped on them (#2579), each in its meeting's own org. It runs even when a database purge above
      // failed (a shred is not to wait for an unrelated failure), and its own failure is alerted and never stops the rest.
      if (deps.runtime.installed('meetings')) {
        await runMeetingsRetention({ runtime: deps.runtime, workerDb: deps.workerDb }).catch((error: unknown) => {
          opsAlert('[meetings-retention] ALERT the nightly shred failed; the error is in the worker log', error);
        });
        await pruneStaleCalendarAgenda({ workerDb: deps.workerDb }).catch((error: unknown) => {
          opsAlert('[meetings-retention] ALERT the nightly calendar agenda prune failed; the error is in the worker log', error);
        });
        await pruneStaleBriefDrafts({ workerDb: deps.workerDb }).catch((error: unknown) => {
          opsAlert('[meetings-retention] ALERT the nightly brief draft prune failed; the error is in the worker log', error);
        });
      }
      // The original file and the per-order amounts of marketplace reports decided 90 days ago (#2516, ADR-0045 point 8). The database lists only decided reports of the two
      // marketplace kinds; its own failure is alerted and never stops the rest.
      if (deps.runtime.installed('finance')) {
        await runMarketplaceRetention({ runtime: deps.runtime, workerDb: deps.workerDb, store: deps.store }).catch((error: unknown) => {
          opsAlert('[marketplace-retention] ALERT the nightly deletion failed; the error is in the worker log', error);
        });
        // What a disconnected connection's poll brought in and no member imported (#4284): destroyed a week after the disconnect, inside the platform's 14 days; a report a member imported is never touched.
        await runMarketplacePurge({ runtime: deps.runtime, workerDb: deps.workerDb, store: deps.store }).catch((error: unknown) => {
          opsAlert('[marketplace-purge] ALERT the nightly purge of a disconnected connection\'s files failed; the error is in the worker log', error);
        });
        // The column checks of unrecognised order reports older than a week, with their previews (#4036): personal data kept seven days at most.
        await pruneMarketplaceColumnChecks({ workerDb: deps.workerDb }).catch((error: unknown) => {
          opsAlert('[marketplace-retention] ALERT the nightly deletion of column checks failed; the error is in the worker log', error);
        });
        // The staged rows of bank statements a member decided 90 days ago (#2195): the names, descriptions and account numbers of the other side. The decision's summary and the booked lines stay;
        // its own failure is alerted and never stops the rest.
        await runBankStatementRetention({ runtime: deps.runtime, workerDb: deps.workerDb }).catch((error: unknown) => {
          opsAlert('[bank-statement-retention] ALERT the nightly deletion of staged statement rows failed; the error is in the worker log', error);
        });
        // Stale bank feed account listings left on revoked, disconnected, or expired connections (#2086, #5364):
        // retroactive nightly catch-up for rows pre-dating inline prune or deferred while finance was off.
        await sweepStaleBankFeedListings({ runtime: deps.runtime, workerDb: deps.workerDb })
          .then((res) => {
            if (res.removed > 0) console.log(`[bank-feed-retention] connections=${res.connections} removed=${res.removed} skipped=${res.skipped}`);
          })
          .catch((error: unknown) => {
            opsAlert('[bank-feed-retention] ALERT the nightly sweep of stale bank feed account listings failed; the error is in the worker log', error);
          });
      }
      if (deps.runtime.installed('projects')) {
        await sweepRoadmapOtpCleanup({ runtime: deps.runtime, workerDb: deps.workerDb })
          .then((res) => {
            if (res.deleted > 0) console.log(`[projects-roadmap-cleanup] orgs=${res.orgs} otps=${res.deleted}`);
          })
          .catch((error: unknown) => {
            opsAlert('[projects-roadmap-cleanup] ALERT the nightly roadmap OTP cleanup failed; the error is in the worker log', error);
          });
        await sweepPortalOtpCleanup({ runtime: deps.runtime, workerDb: deps.workerDb })
          .then((res) => {
            if (res.deleted > 0) console.log(`[projects-portal-cleanup] orgs=${res.orgs} otps=${res.deleted}`);
          })
          .catch((error: unknown) => {
            opsAlert('[projects-portal-cleanup] ALERT the nightly client portal OTP cleanup failed; the error is in the worker log', error);
          });
      }
      if (deps.runtime.installed('social')) {
        await (async () => {
          let totalDeleted = 0;
          for (let page = 0; page < 20; page += 1) {
            const { rows } = await sql<{ deleted: number }>`SELECT ludy_social.listening_items_purge_expired(90, 500) AS deleted`.execute(
              deps.workerDb,
            );
            const deleted = Number(rows[0]?.deleted ?? 0);
            totalDeleted += deleted;
            if (deleted < 500) break;
          }
          if (totalDeleted > 0) console.log(`[social-listening-retention] deleted=${totalDeleted}`);
        })().catch((error: unknown) => {
          opsAlert('[social-listening-retention] ALERT the nightly purge of expired listening items failed; the error is in the worker log', error);
        });
      }
      if (deps.runtime.installed('notes')) {
        await sweepNoteShareOtpCleanup({ runtime: deps.runtime, workerDb: deps.workerDb })
          .then((res) => {
            if (res.deleted > 0) console.log(`[notes-share-otp-cleanup] orgs=${res.orgs} otps=${res.deleted}`);
          })
          .catch((error: unknown) => {
            opsAlert('[notes-share-otp-cleanup] ALERT the nightly note share OTP cleanup failed; the error is in the worker log', error);
          });
      }
      if (deps.runtime.installed('ads')) {
        await pruneAdsStateReads({ runtime: deps.runtime, workerDb: deps.workerDb }).catch((error: unknown) => {
          opsAlert('[ads-state-prune] ALERT the nightly ads state-read ledger prune failed; the error is in the worker log', error);
        });
      }
      await sweepStaging(deps.store);
      await sweepInboundBlobs(deps.store, deps.workerDb);
      await sweepTmpBlobs(deps.store);
      await sweepExpiredCoworkerAttachments(deps.store, deps.workerDb).catch((error: unknown) => {
        opsAlert('[retention] ALERT coworker attachment expiry sweep failed; the error is in the worker log', error);
      });
      await sweepCoworkerOrphanBlobs(deps.store, deps.workerDb);
      await sweepMessengerOrphanBlobs(deps.store, deps.workerDb).catch((error: unknown) => {
        opsAlert('[retention] ALERT messenger orphan attachment blob sweep failed; the error is in the worker log', error);
      });
      await sweepOrgOrphanBlobs(deps.store, deps.workerDb);
      await expireExports(deps.store, deps.runtime, exportRetentionDays);
      // Outbox events past their keep period (#997): archived to the WORM store, then deleted. Needs the archive.
      if (deps.archive) {
        try {
          const outbox = await archiveOutbox(deps.workerDb, deps.archive.store);
          console.log(`[retention] outbox archived=${outbox.archived} purged=${outbox.purged}${outbox.deferred ? ` deferred=${outbox.deferred}` : ''}`);
        } catch (error) {
          // The error (a database or bucket message may quote values) stays in the log; the post says where to look.
          opsAlert('[retention] ALERT outbox archive failed; the error is in the worker log', error);
        }
      }
    }
  }));
  await boss.schedule(QUEUES.retention, RETENTION_CRON, null, { tz: RETENTION_TZ, missed: 'once' });

  // The WORM fact stream (plan §4.10, #891): batches every minute, the verifier nightly. A failure fails the job: a
  // batch write after its retries, a verifier mismatch at once (retryLimit 0). pg-boss keeps the failed job and the
  // prober alerts on the dead letter (docs/runbooks/worm-archive.md).
  if (deps.archive) {
    const { store, lagSeconds } = deps.archive;
    await background.add(QUEUES.archiveWrite, () => boss.work(QUEUES.archiveWrite, { batchSize: 1 }, async () => {
      const written = await writeArchive(deps.workerDb, store, { lagSeconds });
      if (written > 0) console.log(`[archive] wrote ${written} batch(es)`);
    }));
    await boss.schedule(QUEUES.archiveWrite, ARCHIVE_WRITE_CRON, null, { tz: RETENTION_TZ });
    await background.add(QUEUES.archiveVerify, () => boss.work<{ full?: boolean } | null>(QUEUES.archiveVerify, { batchSize: 1 }, async ([job]) => {
      // A job queued by hand with {"full": true} reads every batch tonight (docs/runbooks/worm-archive.md): the
      // conservative direction, so the payload needs no check beyond its value.
      const forceFull = job?.data?.full === true;
      // Each night reads only the batches after the last passing run, and about monthly every batch (#2121), so its time
      // follows the new batches, not the archive: logged on every run (runNightlyVerification).
      await runNightlyVerification({
        db: deps.workerDb,
        store,
        ...(deps.archive?.restoreAlertDays === undefined ? {} : { restoreAlertDays: deps.archive.restoreAlertDays }),
        forceFull,
        opsAlert,
        log: (line) => console.log(line),
        logFailure: (elapsed, message) => console.error(`[archive] ALERT after ${elapsed}: ${message}`),
      });
    }));
    // The nightly run is short now, but the monthly full pass reads the whole archive (a year is about 105,000 objects):
    // pg-boss counts a run as expired after four hours (its default is 15 minutes) (#2121).
    await boss.schedule(QUEUES.archiveVerify, ARCHIVE_VERIFY_CRON, null, { tz: RETENTION_TZ, missed: 'once', retryLimit: 0, expireInSeconds: 14400 });
  }

  // The period balance reconciliation (#1284, incremental in #1415): nightly, checks entries posted since the last
  // clean run (and runs a full pass every 7 days or when queued with {"full": true}). A difference fails the job at once
  // (retryLimit 0); pg-boss keeps the failed job and the prober alerts on the dead letter (docs/runbooks/incidents.md).
  // A finance job: worked only with the module (#1471).
  if (finance) {
    await background.add(QUEUES.periodBalanceVerify, () => boss.work<{ full?: boolean } | null>(QUEUES.periodBalanceVerify, { batchSize: 1 }, async ([job]) => {
      const started = Date.now();
      const elapsed = () => `${Math.round((Date.now() - started) / 1000)} s`;
      const forceFull = job?.data?.full === true;
      try {
        const result = await runWorkerPeriodBalanceReconciliation(deps.workerDb, { forceFull, overlapSeconds: 60 });
        console.log(`[period-balance] verified (${result.mode}) ${result.checkedEntries} entry/entries in ${result.durationMs} ms (${elapsed()})`);
      } catch (error) {
        console.error(`[period-balance] ALERT after ${elapsed()}: ${error instanceof Error ? error.message : 'reconciliation could not run'}`);
        throw error;
      }
    }));
    await boss.schedule(QUEUES.periodBalanceVerify, PERIOD_BALANCE_VERIFY_CRON, null, { tz: RETENTION_TZ, missed: 'once', retryLimit: 0, expireInSeconds: 3600 });
    await background.add(QUEUES.financeRecurringSales, () =>
      boss.work<null>(QUEUES.financeRecurringSales, { batchSize: 1 }, async () => {
        const created = await sweepFinanceRecurringSales({ runtime: deps.runtime, workerDb: deps.workerDb });
        if (created > 0) console.log(`[finance-recurring-sales] generated ${created} draft(s)`);
      }),
    );
    await boss.schedule(QUEUES.financeRecurringSales, FINANCE_RECURRING_SALES_CRON, null, {
      tz: FINANCE_RECURRING_SALES_TZ,
      missed: 'once',
      expireInSeconds: 1800,
    });
  } else {
    await dropCron(QUEUES.periodBalanceVerify);
    await dropCron(QUEUES.financeRecurringSales);
  }

  // Inbox triage: tasks for the agents whose template subscribes to the event. The command reads the event from the
  // outbox; the job carries only its id.
  await background.add(QUEUES.agentDispatch, () => boss.work<AgentDispatchJob>(QUEUES.agentDispatch, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    await deps.runtime.execute('kernel.agent.dispatch_event', { eventId: job.data.eventId }, { actor: { type: 'system', component: 'kernel.agent' }, orgId: job.data.orgId });
  }));

  // Link preview cards (#641): fetch a requested link's page through the egress guard and read its head in crove-extract.
  if (social) {
    await boss.work<LinkPreviewJob>(QUEUES.socialLinkPreview, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runLinkPreviewJob({ runtime: deps.runtime, extract: deps.extract }, job.data.orgId, job.data.previewId);
      if (done !== 'none') console.log(`[social-link-preview] ${job.data.previewId.slice(0, 8)}: ${done}`);
    });
  }

  // Bookings of the public booking page (#1318): one job per request, run as the system; the page polls its status.
  if (crm) {
    await boss.work<BookingJob>(QUEUES.crmBooking, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const actor = { type: 'system' as const, component: 'crm.booking' };
      if ('memberEventId' in job.data) {
        await deps.runtime.execute('crm.booking_feed.revoke_for_member', { eventId: job.data.memberEventId }, { actor, orgId: job.data.orgId });
      } else if (job.data.requestId) {
        await deps.runtime.execute('crm.booking.manage', { bookingId: job.data.bookingId, requestId: job.data.requestId }, { actor, orgId: job.data.orgId });
      } else {
        await deps.runtime.execute('crm.booking.confirm', { bookingId: job.data.bookingId }, { actor, orgId: job.data.orgId });
      }
    });
    // The same two jobs for a visitor's request or ask (#2139), after the slot is checked live at the hosts' connected
    // calendars: a busy answer lands in their stored blocks, so the command below refuses the slot as taken. Any trouble with
    // the check (no connection, a slow or failing provider) leaves the stored blocks to decide; the booking never waits on
    // Google for more than the check's short timeout. The crm-booking queue above keeps the member events and jobs queued
    // before this queue existed.
    // Several jobs at once (#2172): one org's slow Google answers (3 s at most each) must not hold every other org's confirmations
    // in one line. The runtime serializes decisions of one booking, and liveGuard caps the live calls of the whole process.
    const liveGuard = createLiveGuard();
    await boss.work<BookingJob>(QUEUES.crmBookingLive, { batchSize: 1, localConcurrency: BOOKING_LIVE_CONCURRENCY }, async ([job]) => {
      if (!job || 'memberEventId' in job.data) return;
      const { orgId, bookingId, requestId } = job.data;
      if (deps.channels && Object.keys(deps.channels.calendars ?? {}).length > 0) {
        await runLiveCheck({ runtime: deps.runtime, broker: deps.channels.broker, adapters: deps.channels.calendars ?? {}, guard: liveGuard }, { orgId, bookingId, ...(requestId ? { requestId } : {}) }).catch((error: unknown) =>
          console.error(`[calendar-live] booking ${bookingId.slice(0, 8)}: ${error instanceof Error ? error.name : 'error'}`),
        );
      }
      const actor = { type: 'system' as const, component: 'crm.booking' };
      if (requestId) await deps.runtime.execute('crm.booking.manage', { bookingId, requestId }, { actor, orgId });
      else await deps.runtime.execute('crm.booking.confirm', { bookingId }, { actor, orgId });
    });
    // A booking's Google Meet that did not come in time (C7, #1375): settled as failed, so the confirmation mails the booking was
    // holding back go out with the type's fixed link, if it has one. A booking whose Meet was settled meanwhile is left alone.
    await boss.work<BookingMeetJob>(QUEUES.crmBookingMeet, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      if (job.data.action === 'check_meet') {
        await deps.runtime.execute('crm.booking.deposit_meet_prepare', { bookingId: job.data.bookingId }, { actor: { type: 'system', component: 'crm.booking' }, orgId: job.data.orgId });
        return;
      }
      await deps.runtime.execute('crm.booking.meeting_settle', { bookingId: job.data.bookingId, url: null }, { actor: { type: 'system', component: 'crm.booking' }, orgId: job.data.orgId });
    });
    // Reminders (#1319): a job per booking, time and lead, run when it is due; the command mails only while the booking
    // is confirmed and still starts then.
    await boss.work<BookingRemindJob>(QUEUES.crmBookingRemind, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const { orgId, ...input } = job.data;
      await deps.runtime.execute('crm.booking.remind', input, { actor: { type: 'system', component: 'crm.booking' }, orgId });
    });
    // Zero-egress evaluator for automatic Zalo ZNS order notices and cap-reached owner notifications (#8178):
    // runs crm.order.zns_auto_queue (R2 external) or crm.zns.cap_reached_notify (system) outside R1/user commands.
    await boss.work<OrderZnsAutoJob>(QUEUES.crmOrderZnsAuto, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      if (job.data.kind === 'cap_check') {
        await deps.runtime.execute(
          'crm.zns.cap_reached_notify',
          {},
          { actor: { type: 'system', component: 'crm.order.zns' }, orgId: job.data.orgId },
        );
        return;
      }
      const { orgId, orderId, noticeType, shipmentId } = job.data;
      await deps.runtime.execute(
        'crm.order.zns_auto_queue',
        { orderId, noticeType, ...(shipmentId ? { shipmentId } : {}) },
        { actor: { type: 'system', component: 'crm.order.zns' }, orgId },
      );
    });
    // Zalo ZNS booking reminders and order notices (#6829, #8178): sends one fixed Zalo-approved template using the org's sealed Zalo OA token.
    // Never retried blindly (retryLimit: 0): unclear provider responses settle as 'unknown' and still count toward the monthly cap.
    await boss.work<BookingZnsRemindJob>(QUEUES.crmBookingZnsRemind, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const { orgId, sendId, noticeType } = job.data;
      const actor = { type: 'system' as const, component: noticeType ? 'crm.order.zns' : 'crm.booking.zns' };
      let channelConnectionId: string;
      let templateId: string;
      let phone: string;
      let templateData: Record<string, string>;
      if (noticeType) {
        const orderPayload = await deps.runtime.query<{
          sendId: string;
          channelConnectionId: string;
          templateId: string;
          phone: string;
          templateData: Record<string, string>;
        } | null>('crm.order.zns_send_read', { sendId }, { actor, orgId });
        if (!orderPayload) {
          await deps.runtime.execute('crm.booking.zns_send_settle', { sendId, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND', onlyUnclaimed: true }, { actor, orgId });
          return;
        }
        channelConnectionId = orderPayload.channelConnectionId;
        templateId = orderPayload.templateId;
        phone = orderPayload.phone;
        templateData = orderPayload.templateData;
      } else {
        const payload = await deps.runtime.query<{
          sendId: string;
          channelConnectionId: string;
          templateId: string;
          phone: string;
          customerName: string;
          bookingTitle: string;
          startsAt: string;
          timeZone: string;
          businessName: string;
          location: string | null;
        } | null>('crm.booking.zns_send_read', { sendId }, { actor, orgId });
        if (!payload) {
          // Release any queued monthly cap reservation cleanly when ZNS was disabled, booking cancelled/passed, or consent/phone removed before send.
          await deps.runtime.execute('crm.booking.zns_send_settle', { sendId, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND', onlyUnclaimed: true }, { actor, orgId });
          return;
        }
        const formattedTime = new Intl.DateTimeFormat('vi-VN', {
          timeZone: payload.timeZone || 'Asia/Ho_Chi_Minh',
          dateStyle: 'short',
          timeStyle: 'short',
        }).format(new Date(payload.startsAt));
        channelConnectionId = payload.channelConnectionId;
        templateId = payload.templateId;
        phone = payload.phone;
        templateData = {
          customer_name: payload.customerName,
          booking_title: payload.bookingTitle,
          booking_time: formattedTime,
          business_name: payload.businessName,
          ...(payload.location ? { booking_location: payload.location } : {}),
        };
      }
      const broker = deps.channels?.broker;
      const publisher = deps.channels?.publishers?.zalo_oa;
      if (!broker || !publisher?.sendZnsTemplate) {
        await deps.runtime.execute('crm.booking.zns_send_settle', { sendId, status: 'failed', errorCode: 'ZALO_ZNS_NOT_CONFIGURED', onlyUnclaimed: true }, { actor, orgId });
        return;
      }
      let secret: string;
      try {
        const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: channelConnectionId }, { actor, orgId });
        secret = broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'ZALO_CREDENTIAL_ERROR';
        await deps.runtime.execute('crm.booking.zns_send_settle', { sendId, status: 'failed', errorCode: code.slice(0, 64), onlyUnclaimed: true }, { actor, orgId });
        return;
      }
      // Stamp claimed_at right before outbound HTTP delivery (#8366): staleness is measured from this claim timestamp
      // rather than queue time, and an already-claimed or settled send is never dispatched twice.
      const claim = await deps.runtime.execute<{ claimed: boolean }>('crm.booking.zns_send_claim', { sendId }, { actor, orgId });
      if (!claim.claimed) return;
      const result = await publisher.sendZnsTemplate({
        secret,
        phone,
        templateId,
        templateData,
        trackingId: sendId,
      });
      await deps.runtime.execute(
        'crm.booking.zns_send_settle',
        {
          sendId,
          status: result.kind,
          providerMsgId: result.kind === 'sent' ? result.msgId : null,
          errorCode: result.kind === 'sent' ? null : result.code,
        },
        { actor, orgId },
      );
    });
    // WhatsApp Business outbound template delivery (#9795): re-verifies all guards inside DB, claims atomically with
    // PDPL consent/erasure re-check before HTTP, sends via allowlisted Meta Graph API strictly outside any DB
    // transaction (or opt-in non-production stub settled as 'simulated' with zero cap spend), and settles outcomes.
    await boss.work<WhatsAppTemplateSendJob>(QUEUES.crmWhatsAppTemplateSend, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const { orgId, sendId } = job.data;
      if (!(await deps.runtime.appOn(orgId, 'crm', { fresh: true }))) return;
      const actor = { type: 'system' as const, component: 'crm.whatsapp.template' };
      const payload = await deps.runtime.query<{
        sendId: string;
        transportMode: 'live' | 'stub';
        channelConnectionId: string | null;
        externalAccountId: string | null;
        phone: string;
        templateName: string;
        languageCode: string;
        bodyParams: string[];
      } | null>('crm.whatsapp.template_send_read', { sendId }, { actor, orgId });
      if (!payload) {
        await deps.runtime.execute('crm.whatsapp.template_send_settle', { sendId, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND', onlyUnclaimed: true }, { actor, orgId });
        return;
      }
      const adapter = deps.channels?.conversationAdapters?.whatsapp;
      if (payload.transportMode === 'stub') {
        if (adapter?.sendTemplate || !isWhatsAppTemplateStubAllowed()) {
          // Refuse stub mode whenever live WhatsApp credentials exist or the explicit non-production switch is off.
          await deps.runtime.execute('crm.whatsapp.template_send_settle', { sendId, status: 'failed', errorCode: 'WHATSAPP_CHANNEL_REQUIRED', onlyUnclaimed: true }, { actor, orgId });
          return;
        }
        const claim = await deps.runtime.execute<{ claimed: boolean }>('crm.whatsapp.template_send_claim', { sendId }, { actor, orgId });
        if (!claim.claimed) return;
        await deps.runtime.execute(
          'crm.whatsapp.template_send_settle',
          { sendId, status: 'simulated', providerMsgId: null, errorCode: 'STUB_SIMULATED' },
          { actor, orgId },
        );
        return;
      }
      const broker = deps.channels?.broker;
      if (!broker || !adapter?.sendTemplate || !payload.channelConnectionId || !payload.externalAccountId) {
        await deps.runtime.execute('crm.whatsapp.template_send_settle', { sendId, status: 'failed', errorCode: 'WHATSAPP_NOT_CONFIGURED', onlyUnclaimed: true }, { actor, orgId });
        return;
      }
      let secret: string;
      try {
        const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: payload.channelConnectionId }, { actor, orgId });
        secret = broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'WHATSAPP_CREDENTIAL_ERROR';
        await deps.runtime.execute('crm.whatsapp.template_send_settle', { sendId, status: 'failed', errorCode: code.slice(0, 64), onlyUnclaimed: true }, { actor, orgId });
        return;
      }
      const claim = await deps.runtime.execute<{ claimed: boolean }>('crm.whatsapp.template_send_claim', { sendId }, { actor, orgId });
      if (!claim.claimed) return;
      let result;
      try {
        result = await adapter.sendTemplate({
          secret,
          externalAccountId: payload.externalAccountId,
          phone: payload.phone,
          templateName: payload.templateName,
          languageCode: payload.languageCode,
          bodyParams: payload.bodyParams,
        });
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'WHATSAPP_NETWORK_ERROR';
        await deps.runtime.execute('crm.whatsapp.template_send_settle', { sendId, status: 'unknown', errorCode: code.slice(0, 64) }, { actor, orgId });
        return;
      }
      await deps.runtime.execute(
        'crm.whatsapp.template_send_settle',
        {
          sendId,
          status: result.kind,
          providerMsgId: result.kind === 'sent' ? result.msgId : null,
          errorCode: result.kind === 'sent' ? null : result.code,
        },
        { actor, orgId },
      );
    });
    // Multi-carrier shipping fee quote (#6823, #12305): calls the carrier's read-only fee quote API using the org's sealed token.
    await boss.work<{ orgId: string; shipmentId: string }>(QUEUES.crmOrderShipmentQuote, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const { orgId, shipmentId } = job.data;
      const actor = { type: 'system' as const, component: 'crm.order.shipment' };
      const payload = await deps.runtime.query<OrderShipmentWorkerPayload | null>(
        'crm.order.shipment_send_read',
        { shipmentId, expectedStatus: 'quoting' },
        { actor, orgId },
      );
      if (!payload) {
        await deps.runtime.execute('crm.order.shipment_quote_settle', { shipmentId, status: 'failed', errorCode: 'SKIPPED_BEFORE_QUOTE', onlyUnclaimed: true }, { actor, orgId });
        return;
      }
      const broker = deps.channels?.broker;
      const adapter = deps.channels?.shippingCarriers?.[payload.carrier];
      if (!broker || !adapter) {
        const notConfigured = payload.carrier === 'ghn' ? 'GHN_NOT_CONFIGURED' : 'CARRIER_NOT_CONFIGURED';
        await deps.runtime.execute('crm.order.shipment_quote_settle', { shipmentId, status: 'failed', errorCode: notConfigured, onlyUnclaimed: true }, { actor, orgId });
        return;
      }
      let token: string;
      try {
        const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: payload.channelConnectionId }, { actor, orgId });
        token = broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
      } catch (error) {
        const code = error instanceof DomainError ? error.code : payload.carrier === 'ghn' ? 'GHN_CREDENTIAL_ERROR' : 'CARRIER_CREDENTIAL_ERROR';
        await deps.runtime.execute('crm.order.shipment_quote_settle', { shipmentId, status: 'failed', errorCode: code.slice(0, 64), onlyUnclaimed: true }, { actor, orgId });
        return;
      }
      const claim = await deps.runtime.execute<{ claimed: boolean }>('crm.order.shipment_claim', { shipmentId, expectedStatus: 'quoting' }, { actor, orgId });
      if (!claim.claimed) return;
      const quoted = await adapter.quoteFee({
        token,
        shopId: payload.shopId,
        fromDistrictId: payload.fromDistrictId,
        fromWardCode: payload.fromWardCode,
        fromProvince: payload.fromProvince,
        fromDistrict: payload.fromDistrict,
        fromProvinceId: payload.fromProvinceId,
        toDistrictId: payload.toDistrictId,
        toWardCode: payload.toWardCode,
        toProvince: payload.toProvince,
        toDistrict: payload.toDistrict,
        toProvinceId: payload.toProvinceId,
        weightGrams: payload.weightGrams,
        serviceTypeId: payload.serviceTypeId,
        insuranceValueVnd: payload.orderTotalVnd,
        codAmountVnd: payload.codAmountVnd,
      });
      await deps.runtime.execute(
        'crm.order.shipment_quote_settle',
        {
          shipmentId,
          status: quoted.kind,
          quotedFeeVnd: quoted.kind === 'quoted' ? quoted.quotedFeeVnd : null,
          expectedDeliveryAt: quoted.kind === 'quoted' ? quoted.expectedDeliveryAt : null,
          errorCode: quoted.kind === 'failed' ? quoted.code : null,
        },
        { actor, orgId },
      );
    });
    // Multi-carrier shipment creation (#6823, #12305): creates a carrier shipment only after human approval (or direct AI-off click).
    // Never retried blindly (retryLimit: 0): ambiguous provider responses settle as 'unknown'.
    await boss.work<{ orgId: string; shipmentId: string }>(QUEUES.crmOrderShipmentCreate, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      await processOrderShipmentCreateJob(
        {
          runtime: deps.runtime,
          broker: deps.channels?.broker ?? null,
          shippingCarriers: deps.channels?.shippingCarriers ?? null,
        },
        job.data,
      );
    });
    // Live carrier shipment cancellation (#12305): calls carrier cancel API using the org's sealed token.
    await boss.work<{ orgId: string; shipmentId: string }>(QUEUES.crmOrderShipmentCancel, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const { orgId, shipmentId } = job.data;
      const actor = { type: 'system' as const, component: 'crm.order.shipment' };
      const payload = await deps.runtime.query<OrderShipmentWorkerPayload | null>(
        'crm.order.shipment_send_read',
        { shipmentId, expectedStatus: 'cancel' },
        { actor, orgId },
      );
      if (!payload || !payload.trackingCode) {
        await deps.runtime.execute(
          'crm.order.shipment_cancel_settle',
          { shipmentId, outcome: 'failed', errorCode: 'SKIPPED_BEFORE_CANCEL' },
          { actor, orgId },
        );
        return;
      }
      const broker = deps.channels?.broker;
      const adapter = deps.channels?.shippingCarriers?.[payload.carrier];
      if (!broker || !adapter || !adapter.cancelShipment) {
        await deps.runtime.execute('crm.order.shipment_cancel_settle', { shipmentId, outcome: 'failed', errorCode: 'CARRIER_CANCEL_UNSUPPORTED' }, { actor, orgId });
        return;
      }
      let token: string;
      try {
        const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: payload.channelConnectionId }, { actor, orgId });
        token = broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'CARRIER_CREDENTIAL_ERROR';
        await deps.runtime.execute('crm.order.shipment_cancel_settle', { shipmentId, outcome: 'failed', errorCode: code.slice(0, 64) }, { actor, orgId });
        return;
      }
      const res = await adapter.cancelShipment({
        token,
        shopId: payload.shopId,
        trackingCode: payload.trackingCode,
        carrierOrderId: payload.carrierOrderId,
      });
      await deps.runtime.execute(
        'crm.order.shipment_cancel_settle',
        {
          shipmentId,
          outcome: res.kind === 'cancelled' ? 'cancelled' : 'failed',
          errorCode: res.kind === 'cancelled' ? null : res.code,
        },
        { actor, orgId },
      );
    });
    // Worker-executed shipping carrier connection test (#12305): opens sealed token only inside worker and records closed test status.
    await boss.work<{ orgId: string; carrier: ShippingCarrierId }>(QUEUES.crmShippingCarrierTest, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const { orgId, carrier } = job.data;
      const actor = { type: 'system' as const, component: 'crm.shipping.carrier_test' };
      const payload = await deps.runtime.query<ShippingCarrierTestPayload | null>(
        'crm.shipping.carrier_test_read',
        { carrier },
        { actor, orgId },
      );
      if (!payload) return;
      const broker = deps.channels?.broker;
      const adapter = deps.channels?.shippingCarriers?.[payload.carrier];
      if (!broker || !adapter || !adapter.testConnection) {
        await deps.runtime.execute('crm.shipping.carrier_test_record', { carrier, configVersion: payload.configVersion, status: 'failed', errorCode: 'CARRIER_NOT_CONFIGURED' }, { actor, orgId });
        return;
      }
      let token: string;
      try {
        const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: payload.channelConnectionId }, { actor, orgId });
        token = broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'CARRIER_CREDENTIAL_ERROR';
        await deps.runtime.execute('crm.shipping.carrier_test_record', { carrier, configVersion: payload.configVersion, status: 'failed', errorCode: code.slice(0, 64) }, { actor, orgId });
        return;
      }
      const tested = await adapter.testConnection({ token, shopId: payload.shopId });
      await deps.runtime.execute(
        'crm.shipping.carrier_test_record',
        {
          carrier,
          configVersion: payload.configVersion,
          status: tested.status,
          errorCode: tested.status === 'ok' ? null : tested.code,
        },
        { actor, orgId },
      );
    });
    // Contact import (#2251) and S6 shipment recipient PII redaction (#8195): once a day, clear expired staged imports and scrub failed/cancelled/abandoned quoted shipment PII.
    await boss.work(QUEUES.crmImportExpire, { batchSize: 1 }, async () => {
      const removed = await sweepCrmImports({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (removed > 0) console.log(`[crm-import-expire] removed ${removed} staged rows`);
      const redacted = await sweepCrmShipmentPii({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (redacted > 0) console.log(`[crm-shipment-pii-redact] redacted ${redacted} shipment rows`);
    });
    await boss.schedule(QUEUES.crmImportExpire, CRM_IMPORT_EXPIRE_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // Stale deals (#2381): once a day, a next step for the open deals nobody touched for N days or past their expected close.
    await boss.work(QUEUES.crmDealStale, { batchSize: 1 }, async () => {
      const { orgs, raised } = await raiseCrmNextSteps({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (raised > 0) console.log(`[crm-deal-stale] raised ${raised} next steps in ${orgs} orgs`);
      const dyTriaged = await sweepDyStaleDealTriage({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (dyTriaged.triaged > 0) console.log(`[crm-dy-stale-triage] triaged ${dyTriaged.triaged} stale deals in ${dyTriaged.orgs} orgs`);
      const expired = await sweepExpiredDyBundles({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (expired.expired > 0) console.log(`[crm-dy-bundle-expire] expired ${expired.expired} bundles in ${expired.orgs} orgs`);
      const decayed = await sweepCrmLeadScoreDecay({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (decayed.recomputed > 0) console.log(`[crm-lead-score-decay] recomputed ${decayed.recomputed} leads in ${decayed.orgs} orgs`);
    });
    await boss.schedule(QUEUES.crmDealStale, CRM_DEAL_STALE_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // Dy's brief before a customer booking (#6512): every 15 minutes, the confirmed bookings with a known contact that start within 18 hours, in the orgs that turned it on. A missed tick needs
    // no catch-up: the next one finds what is due, and each booking is prepared once per start time.
    await boss.work(QUEUES.crmBookingPrep, { batchSize: 1 }, async () => {
      // One sweep at a time across worker processes (a session advisory lock on one connection, as calendarExclusive does; worker.ts may open it), so two never meter a model call for the same booking.
      await deps.workerDb.connection().execute(async (db) => {
        const { rows: lock } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('ludy.crm-booking-prep', 0)) AS locked`.execute(db);
        if (!lock[0]?.locked) return;
        try {
          const { orgs, prepared } = await sweepBookingPrep({ runtime: deps.runtime, workerDb: deps.workerDb, reader: deps.bookingBriefReader ?? null, meter: deps.bookingBriefReader ? aiMeter : null });
          if (prepared > 0) console.log(`[crm-booking-prep] prepared ${prepared} bookings in ${orgs} orgs`);
          // Then the words of the bookings that have ended or been cancelled are cleared (data minimization).
          const ended = await sweepBookingPrepEnded({ runtime: deps.runtime, workerDb: deps.workerDb });
          if (ended.cleared > 0) console.log(`[crm-booking-prep] cleared the words of ${ended.cleared} ended or cancelled bookings in ${ended.orgs} orgs`);
          // Wake-driven Dy pre-meeting brief drafts (#9751): stage upcoming booking & org-visible CRM meeting briefs, then scrub expired ones.
          const preBriefs = await sweepPreMeetingBriefs({ runtime: deps.runtime, workerDb: deps.workerDb, reader: deps.bookingBriefReader ?? null, meter: deps.bookingBriefReader ? aiMeter : null });
          if (preBriefs.staged > 0) console.log(`[crm-pre-meeting-brief] staged ${preBriefs.staged} briefs in ${preBriefs.orgs} orgs`);
          const preBriefsExpired = await sweepPreMeetingBriefsExpired({ runtime: deps.runtime, workerDb: deps.workerDb });
          if (preBriefsExpired.expired > 0) console.log(`[crm-pre-meeting-brief] expired ${preBriefsExpired.expired} briefs in ${preBriefsExpired.orgs} orgs`);
        } finally {
          await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended('ludy.crm-booking-prep', 0))`.execute(db);
        }
      });
    });
    await boss.schedule(QUEUES.crmBookingPrep, CRM_BOOKING_PREP_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // GHN shipment tracking poll (#8176): every 2 hours between 07:00 and 21:00 Vietnam time (Asia/Ho_Chi_Minh), bounded per org and per pass.
    await boss.work(QUEUES.crmOrderShipmentTrack, { batchSize: 1 }, async () => {
      await deps.workerDb.connection().execute(async (db) => {
        const { rows: lock } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('ludy.crm-order-shipment-track', 0)) AS locked`.execute(db);
        if (!lock[0]?.locked) return;
        try {
          const { orgs, polled, changed } = await sweepShipmentTracking({
            runtime: deps.runtime,
            workerDb: deps.workerDb,
            broker: deps.channels?.broker ?? null,
            carriers: deps.channels?.shippingCarriers ?? null,
          });
          if (changed > 0) console.log(`[crm-order-shipment-track] polled ${polled} shipments, updated ${changed} in ${orgs} orgs`);
        } finally {
          await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended('ludy.crm-order-shipment-track', 0))`.execute(db);
        }
      });
    });
    await boss.schedule(QUEUES.crmOrderShipmentTrack, CRM_SHIPMENT_TRACK_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // Zalo ZNS sends (booking reminders and order notices) that stayed queued after claim (#8201, #8366, #8428): every 30 minutes,
    // the ones past their timeout are settled as unknown so the monthly cap and reminder/order notice states stay true.
    await boss.work(QUEUES.crmZnsStale, { batchSize: 1 }, async () => {
      const { orgs, settled } = await sweepStaleZnsQueued({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (settled > 0) console.log(`[crm-zns-stale] settled ${settled} stale queued sends in ${orgs} orgs`);
      const recovered = await sweepPendingQuoteSelfAccepts({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (recovered.recovered > 0) console.log(`[crm-quote-self-accept-recover] recovered ${recovered.recovered} self-accepted quote order(s) in ${recovered.orgs} orgs`);
    });
    await boss.schedule(QUEUES.crmZnsStale, CRM_ZNS_STALE_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // WhatsApp Business outbound template sends that stayed queued after claim (#9795): settle as unknown after 30 minutes.
    await boss.work(QUEUES.crmWhatsAppTemplateStale, { batchSize: 1 }, async () => {
      const { orgs, settled } = await sweepStaleWhatsAppTemplateQueued({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (settled > 0) console.log(`[crm-whatsapp-template-stale] settled ${settled} stale queued sends in ${orgs} orgs`);
    });
    await boss.schedule(QUEUES.crmWhatsAppTemplateStale, CRM_WHATSAPP_TEMPLATE_STALE_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // GHN shipments that stayed quoting or queued after claim (#8428): every 30 minutes, settle stale quoting as failed (redacting PII) and stale claimed queued as unknown.
    await boss.work(QUEUES.crmOrderShipmentStale, { batchSize: 1 }, async () => {
      const { orgs, settled } = await sweepStaleOrderShipments({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (settled > 0) console.log(`[crm-order-shipment-stale] settled ${settled} stale shipments in ${orgs} orgs`);
    });
    await boss.schedule(QUEUES.crmOrderShipmentStale, CRM_SHIPMENT_STALE_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // Batch 1-click and scheduled B2B company enrichment (#9546): probes HTTPS public company websites and MST outside transactions.
    await boss.work<CrmEnrichmentBatchJob>(QUEUES.crmEnrichmentBatchScan, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      await runCrmEnrichmentBatchJob(
        { runtime: deps.runtime, defaultTaxLimiter: batchTaxLimiter, websiteProbe: batchWebsiteProbe },
        job.data.orgId,
        job.data.runId,
      );
    });
    // Every 30 minutes, settles stale batch runs, prunes erased/expired run results, and dispatches due weekly/biweekly enrichment scans (#9546).
    await boss.work(QUEUES.crmEnrichmentBatchSweep, { batchSize: 1 }, async () => {
      const { staleSettled, prunedRuns, scrubbedEntries, started } = await sweepCrmEnrichmentBatches({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
      });
      if (staleSettled > 0 || prunedRuns > 0 || scrubbedEntries > 0 || started > 0) {
        console.log(
          `[crm-enrichment-sweep] settled=${staleSettled} pruned=${prunedRuns} scrubbed=${scrubbedEntries} started=${started}`,
        );
      }
    });
    await boss.schedule(QUEUES.crmEnrichmentBatchSweep, CRM_ENRICHMENT_SWEEP_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // Daily CRM recurring retainer auto-renewal sweep (#12304, Wave E2): opens due renewal deals and files Dy quote + check-in proposals in Inbox.
    await boss.work(QUEUES.crmRetainerRenewal, { batchSize: 1 }, async () => {
      await deps.workerDb.connection().execute(async (db) => {
        const { rows: lock } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('ludy.crm-retainer-renewal', 0)) AS locked`.execute(db);
        if (!lock[0]?.locked) return;
        try {
          const { orgs, cyclesOpened, proposalsFiled } = await sweepCrmRetainerRenewals({
            runtime: deps.runtime,
            workerDb: deps.workerDb,
            retainerRenewalWriter: deps.retainerRenewalWriter ?? null,
            meter: deps.retainerRenewalWriter ? aiMeter : null,
          });
          if (cyclesOpened > 0 || proposalsFiled > 0) {
            console.log(`[crm-retainer-renewal] orgs=${orgs} cycles=${cyclesOpened} proposals=${proposalsFiled}`);
          }
        } finally {
          await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended('ludy.crm-retainer-renewal', 0))`.execute(db);
        }
      });
    });
    await boss.schedule(QUEUES.crmRetainerRenewal, CRM_RETAINER_RENEWAL_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    // Booking deposit hold expiry sweep (#12388, Wave F2): every 5 minutes releases expired pending deposit holds (zero egress).
    await boss.work(QUEUES.crmBookingDepositExpire, { batchSize: 1 }, async () => {
      const { orgs, expired } = await sweepBookingDepositExpiry({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (expired > 0) console.log(`[crm-booking-deposit-expire] expired ${expired} holds in ${orgs} orgs`);
    });
    await boss.schedule(QUEUES.crmBookingDepositExpire, CRM_BOOKING_DEPOSIT_EXPIRE_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
  } else {
    await dropCron(QUEUES.crmImportExpire);
    await dropCron(QUEUES.crmDealStale);
    await dropCron(QUEUES.crmBookingPrep);
    await dropCron(QUEUES.crmOrderShipmentTrack);
    await dropCron(QUEUES.crmZnsStale);
    await dropCron(QUEUES.crmWhatsAppTemplateStale);
    await dropCron(QUEUES.crmOrderShipmentStale);
    await dropCron(QUEUES.crmEnrichmentBatchSweep);
    await dropCron(QUEUES.crmRetainerRenewal);
    await dropCron(QUEUES.crmBookingDepositExpire);
  }

  // Meetings transcription (#2578, M4b): one job per run the recorder started, never retried by the queue (a retry would send the audio again).
  if (deps.runtime.installed('meetings') && deps.meetingsTranscribe && deps.channels?.broker) {
    const transcribeDeps: MeetingsTranscribeDeps = {
      runtime: deps.runtime,
      store: deps.store,
      broker: deps.channels.broker,
      provider: deps.meetingsTranscribe.provider,
      measurer: deps.meetingsTranscribe.measurer,
      summaryWriter: deps.meetingsSummaryWriter ?? null,
      price: { inputPerMTok: deps.aiPrice?.inputPerMTok ?? '0', outputPerMTok: deps.aiPrice?.outputPerMTok ?? '0', audioPerMinute: deps.aiPrice?.audioPerMinute ?? '0' },
      billingSnapshot,
    };
    await boss.work<MeetingsTranscribeJob>(QUEUES.meetingsTranscribe, { batchSize: 1 }, async ([job]) => {
      // The audio is opened through a kernel command, which no gate refuses: an org whose Meetings is off (ADR-0053) must not have it sent to a provider.
      if (!job || !(await deps.runtime.appOn(job.data.orgId, 'meetings', { fresh: true }))) return;
      const outcome = await runMeetingsTranscribe(transcribeDeps, job.data);
      // Bounded delayed re-enqueue on VY_RUN_BUSY (#13488): only for autoStart jobs before audio_used_at is stamped or any audio is read/sent.
      // retryLimit stays 0 and each deferred round uses its own singletonKey tail so pg-boss accepts it while this job is active.
      if (outcome === 'busy') {
        const deferral = meetingsTranscribeBusyDeferral(job.data);
        if (deferral) {
          await boss.send(QUEUES.meetingsTranscribe, deferral.data, {
            singletonKey: jobKey(job.data.orgId, QUEUES.meetingsTranscribe, deferral.keyTail),
            startAfter: deferral.startAfterSeconds,
            retryLimit: 0,
            expireInSeconds: 4 * 3600,
          });
          console.log(
            `[meetings-transcribe] org ${job.data.orgId.slice(0, 8)} auto-transcribe re-enqueued after VY_RUN_BUSY (attempt ${deferral.data.deferAttempt}, delay ${deferral.startAfterSeconds}s)`,
          );
        } else {
          console.log(`[meetings-transcribe] org ${job.data.orgId.slice(0, 8)} auto-transcribe busy deferral cap reached; manual transcription remains available`);
        }
      }
    });
    // Live notes (#3110, L4a-2): one job per window the recorder's tick started, on the same provider and never retried for the same reason.
    const liveDeps: MeetingsLiveNotesDeps = { ...transcribeDeps };
    await boss.work<MeetingsLiveNotesJob>(QUEUES.meetingsLiveNotes, { batchSize: 1 }, async ([job]) => {
      if (job && (await deps.runtime.appOn(job.data.orgId, 'meetings', { fresh: true }))) await runMeetingsLiveNotes(liveDeps, job.data);
    });
  }

  // A .docx transcript a member uploaded (#7688, gate T12): read through crove-extract in this process, which holds EXTRACT_URL, from the bytes the upload route staged. One job per upload, retried once (a sandbox that was busy);
  // the job checks the Meetings switch itself (ADR-0053) and records how it ended, so the route's poll finds the text or the typed refusal.
  if (deps.runtime.installed('meetings')) {
    await boss.work<MeetingsTranscriptExtractJob>(
      QUEUES.meetingsTranscriptExtract,
      { batchSize: 1, localConcurrency: extractWorkers(deps.extract), pollingIntervalSeconds: EXTRACT_POLL_SECONDS, includeMetadata: true },
      async ([job]) => {
        if (!job) return;
        const done = await runMeetingsTranscriptExtractJob({ runtime: deps.runtime, store: deps.store, extract: deps.extract }, job.data, job.retryCount ?? 0);
        // Ids and the outcome only: never a word of the text.
        console.log(`[meetings-transcript-extract] ${job.data.jobId.slice(0, 8)}: ${done.status}`);
      },
    );
  }

  // Notes (#1671): a former member's private notes 30 days after they left, the daily trash and the to-do reminders
  // (notes-worker.ts).
  if (notes) {
    await boss.work<NotesMemberPurgeJob>(QUEUES.notesMemberPurge, { batchSize: 1 }, async ([job]) => {
      if (job) await runNotesMemberPurge(deps.runtime, job.data);
    });
    await boss.work<NotesTodoFeedRevokeJob>(QUEUES.notesTodoFeedRevoke, { batchSize: 1 }, async ([job]) => {
      if (job) await runNotesTodoFeedRevoke(deps.runtime, job.data);
    });
    await boss.work(QUEUES.notesTrash, { batchSize: 1 }, async () => {
      console.log(`[notes-trash] removed ${await sweepNotesTrash({ runtime: deps.runtime, workerDb: deps.workerDb })}`);
      // Then the former members whose removal queued no purge (#1733).
      const purged = await sweepNotesFormerMembers({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (purged > 0) console.log(`[notes-member-purge] swept ${purged}`);
      await sweepNoteAttachmentBlobs({ workerDb: deps.workerDb, store: deps.store, force: true });
    });
    await boss.schedule(QUEUES.notesTrash, NOTES_TRASH_CRON, null, { tz: NOTES_TRASH_TZ, missed: 'once' });
    // To-do reminders (#1675): every 5 minutes; a missed tick needs no catching up, the next one claims what is due.
    await boss.work(QUEUES.notesRemind, { batchSize: 1 }, async () => {
      const sent = await sweepNotesReminders({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (sent > 0) console.log(`[notes-remind] sent ${sent}`);
      // Attachments still waiting for their text (#3561), asked for again.
      const asked = await requestDueNoteAttachmentExtracts({ runtime: deps.runtime, workerDb: deps.workerDb, boss });
      if (asked > 0) console.log(`[notes-attachment-extract] asked again for ${asked}`);
    });
    await boss.schedule(QUEUES.notesRemind, NOTES_REMIND_CRON, null, { tz: NOTES_TRASH_TZ });
    const notesExtractConcurrency = extractWorkers(deps.extract);
    await boss.work<NotesAttachmentExtractJob>(
      QUEUES.notesAttachmentExtract,
      { batchSize: 1, localConcurrency: notesExtractConcurrency, pollingIntervalSeconds: EXTRACT_POLL_SECONDS },
      async ([job]) => {
        if (!job) return;
        const done = await runNoteAttachmentExtract(
          { runtime: deps.runtime, store: deps.store, extract: deps.extract },
          job.data,
          job.retryCount,
        );
        if (done.status !== 'skipped_not_pending' && done.status !== 'app_off') {
          console.log(`[notes-attachment-extract] ${job.data.attachmentId.slice(0, 8)}: ${done.status}`);
        }
      },
    );
  } else {
    // The member purges stay queued (they carry whose notes to purge) for when notes is installed again.
    await dropCron(QUEUES.notesTrash);
    await dropCron(QUEUES.notesRemind);
  }

  // HR (#4446 Stage 5D): sandboxed CV PDF/DOCX extraction through crove-extract in the worker process (T12).
  const coworkerAttachmentExtractConcurrency = extractWorkers(deps.extract);
  await boss.work<CoworkerAttachmentExtractJob>(
    QUEUES.coworkerAttachmentExtract,
    { batchSize: 1, localConcurrency: coworkerAttachmentExtractConcurrency, pollingIntervalSeconds: EXTRACT_POLL_SECONDS },
    async ([job]) => {
      if (!job) return;
      await runCoworkerAttachmentExtractJob({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        store: deps.store,
        extract: deps.extract,
        visionEnabled: deps.coworkerVision === true,
        orgId: job.data.orgId,
        attachmentId: job.data.attachmentId,
      });
    },
  );

  if (hr) {
    const hrCvConcurrency = extractWorkers(deps.extract);
    await boss.work<HrCvExtractJob>(
      QUEUES.hrCvExtract,
      { batchSize: 1, localConcurrency: hrCvConcurrency, pollingIntervalSeconds: EXTRACT_POLL_SECONDS, includeMetadata: true },
      async ([job]) => {
        if (!job) return;
        await runHrCvExtractJob({ runtime: deps.runtime, store: deps.store, extract: deps.extract }, job.data, job.retryCount ?? 0);
      },
    );
  }

  // eSign (#3323, ADR-0053): PDF inspect and PDF seal are module work gated on org_app_on(orgId, 'sign'); expiry and
  // stale secret cleanup sweeps run across all active orgs regardless of whether the org turned Sign off.
  if (sign) {
    const signConcurrency = extractWorkers(deps.extract);
    await boss.work<SignPdfInspectJob | SignDocxConvertJob | SignDocxMergeJob | SignVaultPageIndexJob>(
      QUEUES.signPdfInspect,
      { batchSize: 1, localConcurrency: signConcurrency, pollingIntervalSeconds: EXTRACT_POLL_SECONDS, includeMetadata: true },
      async ([job]) => {
        if (!job) return;
        if (isSignVaultPageIndexJob(job.data)) {
          const done = await runSignVaultPageIndexJob(
            { runtime: deps.runtime, store: deps.store, extract: deps.extract },
            job.data,
          );
          if (done.status !== 'skipped') {
            console.log(`[sign-vault-index] ${job.data.envelopeId.slice(0, 8)}: ${done.status}`);
          }
          return;
        }
        if (isSignDocxConvertJob(job.data)) {
          const done = await runSignDocxConvertJob(
            { runtime: deps.runtime, store: deps.store, extract: deps.extract },
            job.data,
            job.retryCount ?? 0,
          );
          if (done.status !== 'skipped_app_off') {
            console.log(`[sign-docx] ${job.data.jobId.slice(0, 8)}: ${done.status}`);
          }
          return;
        }
        if (isSignDocxMergeJob(job.data)) {
          const done = await runSignDocxMergeJob(
            { runtime: deps.runtime, store: deps.store, extract: deps.extract },
            job.data,
            job.retryCount ?? 0,
          );
          if (done.status !== 'skipped_app_off') {
            console.log(`[sign-docx-merge] ${job.data.envelopeId.slice(0, 8)}: ${done.status}`);
          }
          return;
        }
        const done = await runSignPdfInspectJob(
          { workerDb: deps.workerDb, runtime: deps.runtime, store: deps.store, extract: deps.extract },
          job.data,
        );
        if (done.status !== 'skipped_not_pending') {
          const id = isSignTemplateInspectJob(job.data)
            ? job.data.templateId
            : isSignTemplateDocumentInspectJob(job.data) || isSignEnvelopeDocumentInspectJob(job.data)
              ? job.data.documentId
              : job.data.envelopeId;
          console.log(`[sign-inspect] ${id.slice(0, 8)}: ${done.status}`);
        }
      },
    );
    await boss.work<SignEnvelopeJob>(
      QUEUES.signPdfSeal,
      {
        batchSize: 1,
        localConcurrency: signConcurrency,
        pollingIntervalSeconds: EXTRACT_POLL_SECONDS,
        includeMetadata: true,
      },
      async ([job]) => {
        if (!job) return;
        const sealPublicUrl = deps.appUrl ?? deps.publicUrl;
        const jobMeta = job as { retryCount?: number; retryLimit?: number };
        const retryLimit = typeof jobMeta.retryLimit === 'number' ? jobMeta.retryLimit : SIGN_JOB_RETRY_LIMIT;
        const finalAttempt = typeof jobMeta.retryCount === 'number' && jobMeta.retryCount >= retryLimit;
        const done = await runSignPdfSealJob(
          {
            workerDb: deps.workerDb,
            runtime: deps.runtime,
            store: deps.store,
            extract: deps.extract,
            broker: deps.channels?.broker,
            finalAttempt,
            enqueueCscSeal: (orgId, envelopeId) => enqueueSignSealCsc(boss, orgId, envelopeId),
            ...(sealPublicUrl ? { publicUrl: sealPublicUrl } : {}),
          },
          job.data,
        );
        if (done.status !== 'skipped') {
          console.log(`[sign-seal] ${job.data.envelopeId.slice(0, 8)}: ${done.status}`);
        }
      },
    );
    await boss.work<SignEnvelopeJob>(
      QUEUES.signPdfSealCsc,
      {
        batchSize: 1,
        localConcurrency: signConcurrency,
        pollingIntervalSeconds: EXTRACT_POLL_SECONDS,
        includeMetadata: true,
      },
      async ([job]) => {
        if (!job) return;
        const sealPublicUrl = deps.appUrl ?? deps.publicUrl;
        const jobMeta = job as { retryCount?: number; retryLimit?: number };
        const retryLimit = typeof jobMeta.retryLimit === 'number' ? jobMeta.retryLimit : SIGN_JOB_RETRY_LIMIT;
        const finalAttempt = typeof jobMeta.retryCount === 'number' && jobMeta.retryCount >= retryLimit;
        const done = await runSignPdfSealCscJob(
          {
            workerDb: deps.workerDb,
            runtime: deps.runtime,
            store: deps.store,
            extract: deps.extract,
            broker: deps.channels?.broker,
            finalAttempt,
            ...(sealPublicUrl ? { publicUrl: sealPublicUrl } : {}),
          },
          job.data,
        );
        if (done.status !== 'skipped') {
          console.log(`[sign-seal-csc] ${job.data.envelopeId.slice(0, 8)}: ${done.status}`);
        }
      },
    );
    await boss.work<SignCaReconcileJob>(
      QUEUES.signCaReconcile,
      { batchSize: 1, localConcurrency: signConcurrency, pollingIntervalSeconds: EXTRACT_POLL_SECONDS },
      async ([job]) => {
        if (!job) return;
        const done = await runSignCaReconcileJob(
          {
            workerDb: deps.workerDb,
            runtime: deps.runtime,
            store: deps.store,
            extract: deps.extract,
            broker: deps.channels?.broker,
          },
          job.data,
        );
        if (done.status === 'pending') {
          const parsedNextPollMs = done.nextPollAt ? Date.parse(done.nextPollAt) : Number.NaN;
          const startAfter = Number.isFinite(parsedNextPollMs)
            ? Math.max(1, Math.ceil((parsedNextPollMs - Date.now()) / 1000) + 1)
            : 15;
          await boss.send(
            QUEUES.signCaReconcile,
            job.data,
            {
              startAfter,
              singletonKey: jobKey(job.data.orgId, QUEUES.signCaReconcile, `${job.data.requestId}:poll:${done.pollAttempts ?? 1}`),
              retryLimit: SIGN_JOB_RETRY_LIMIT,
              retryDelay: 5,
              retryBackoff: true,
            },
          );
        }
        if (done.status !== 'skipped') {
          console.log(`[sign-ca] ${job.data.requestId.slice(0, 8)}: ${done.status}`);
        }
      },
    );
    await boss.work(QUEUES.signExpireSweep, { batchSize: 1 }, async () => {
      let failure: unknown;
      try {
        const expired = await sweepSignExpire({ workerDb: deps.workerDb, runtime: deps.runtime });
        if (expired > 0) console.log(`[sign-expire-sweep] expired ${expired} envelope(s)`);
      } catch (error) {
        failure ??= error;
      }
      try {
        const scheduled = await sweepSignScheduledSends({ workerDb: deps.workerDb, runtime: deps.runtime });
        if (scheduled.due > 0) {
          console.log(
            `[sign-scheduled-send] due=${scheduled.due} sent=${scheduled.sent} failed=${scheduled.failed} skipped=${scheduled.skipped} errors=${scheduled.errors}`,
          );
        }
      } catch (error) {
        failure ??= error;
      }
      try {
        const reminded = await sweepSignPreExpiryReminders({ workerDb: deps.workerDb, runtime: deps.runtime });
        if (reminded.remindedSigners > 0) {
          console.log(
            `[sign-pre-expiry-remind] envelopes=${reminded.envelopes} signers=${reminded.remindedSigners} queued=${reminded.queuedEmails} suppressed=${reminded.suppressedEmails}`,
          );
        }
      } catch (error) {
        failure ??= error;
      }
      try {
        const cadence = await sweepSignCadenceReminders({ workerDb: deps.workerDb, runtime: deps.runtime });
        if (cadence.remindedSigners > 0) {
          console.log(
            `[sign-cadence-remind] envelopes=${cadence.envelopes} signers=${cadence.remindedSigners} queued=${cadence.queuedEmails} suppressed=${cadence.suppressedEmails}`,
          );
        }
      } catch (error) {
        failure ??= error;
      }
      try {
        const instReminded = await sweepSignInstallmentReminders({ workerDb: deps.workerDb, runtime: deps.runtime });
        if (instReminded.installmentsReminded > 0) {
          console.log(
            `[sign-installment-remind] orgs=${instReminded.orgs} installments=${instReminded.installmentsReminded} preDue=${instReminded.preDueSent} overdue=${instReminded.overdueSent} queued=${instReminded.queuedEmails} suppressed=${instReminded.suppressedEmails}`,
          );
        }
      } catch (error) {
        failure ??= error;
      }
      try {
        const recovered = await sweepSignPendingWork({
          workerDb: deps.workerDb,
          appOn: (orgId) => deps.runtime.appOn(orgId, 'sign', { fresh: true }),
          enqueueInspect: (orgId, envelopeId) => enqueueSignInspect(boss, orgId, envelopeId),
          enqueueSeal: (orgId, envelopeId) => enqueueSignSeal(boss, orgId, envelopeId),
          enqueueTemplateInspect: (orgId, templateId) => enqueueSignTemplateInspect(boss, orgId, templateId),
          enqueueCaReconcile: (orgId, requestId) => enqueueSignCaReconcile(boss, orgId, requestId),
          enqueueBulkDispatch: (orgId, bulkSendId) => enqueueSignBulkBatch(boss, orgId, bulkSendId),
        });
        if (recovered.inspect > 0 || recovered.seal > 0 || recovered.caReconcile > 0 || recovered.bulk > 0) {
          console.log(
            `[sign-work-recovery] re-queued inspect=${recovered.inspect} seal=${recovered.seal} ca=${recovered.caReconcile} bulk=${recovered.bulk}`,
          );
        }
      } catch (error) {
        failure ??= error;
      }
      try {
        const kycRecovered = await sweepSignPendingKycWork({
          workerDb: deps.workerDb,
          runtime: deps.runtime,
          appOn: (orgId) => deps.runtime.appOn(orgId, 'sign', { fresh: true }),
          enqueueKycInspect: (orgId, envelopeId, fieldId) =>
            enqueueSignKycAttachmentInspect(boss, orgId, envelopeId, fieldId),
        });
        if (kycRecovered.requeued > 0 || kycRecovered.timedOut > 0) {
          console.log(
            `[sign-kyc-recovery] requeued=${kycRecovered.requeued} timedOut=${kycRecovered.timedOut}`,
          );
        }
      } catch (error) {
        failure ??= error;
      }
      if (failure !== undefined) throw failure;
    });
    await boss.schedule(QUEUES.signExpireSweep, SIGN_EXPIRE_SWEEP_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    await boss.work(QUEUES.signCleanup, { batchSize: 1 }, async () => {
      const res = await sweepSignCleanup({ workerDb: deps.workerDb, runtime: deps.runtime });
      if (res.otps + res.tokens + res.drafts > 0) {
        console.log(`[sign-cleanup] orgs=${res.orgs} otps=${res.otps} tokens=${res.tokens} drafts=${res.drafts}`);
      }
      await sweepSignBlobs({ workerDb: deps.workerDb, store: deps.store, force: true });
    });
    await boss.schedule(QUEUES.signCleanup, SIGN_CLEANUP_CRON, null, { tz: RETENTION_TZ, missed: 'once' });
    await boss.work<SignBulkDispatchJob>(
      QUEUES.signBulkDispatch,
      { batchSize: 1, localConcurrency: 2 },
      async ([job]) => {
        if (!job) return;
        const done = await runSignBulkDispatchJob({ runtime: deps.runtime }, job.data);
        if (done.status !== 'skipped_app_off') {
          console.log(
            `[sign-bulk] ${job.data.bulkSendId.slice(0, 8)} (${job.data.kind}): processed=${done.processed} failed=${done.failed}`,
          );
        }
      },
    );
  } else {
    await dropCron(QUEUES.signExpireSweep);
    await dropCron(QUEUES.signCleanup);
  }

  // Vy working for one member (ADR-0049, #2822), kernel-level and independent of the Notes module: once a day the expired results, then the data of
  // the people who left more than 30 days ago (member-vy-worker.ts).
  await boss.work(QUEUES.memberVySweep, { batchSize: 1 }, async () => {
    // Each sweep runs even if the other fails; the first failure is rethrown so the job is retried and seen.
    let failure: unknown;
    let results = 0;
    let former = 0;
    let briefLinesPurged = 0;
    try {
      results = await sweepMemberVyResults({ runtime: deps.runtime, workerDb: deps.workerDb });
    } catch (error) {
      failure = error;
    }
    try {
      former = await sweepMemberVyFormerMembers({ runtime: deps.runtime, workerDb: deps.workerDb });
    } catch (error) {
      failure ??= error;
    }
    if (deps.runtime.installed('meetings')) {
      try {
        // In bounded batches until none is due (#5788); a run that stops at its cap says so, and the 5-minute sweep goes on with the rest. Where no brief writer is set the sweep does not run,
        // nothing new is written, and this nightly run (up to 100 000 rows) clears what is left.
        const drain = await drainExpiredMorningBriefLines(deps.workerDb, { maxBatches: BRIEF_LINES_NIGHTLY_MAX_BATCHES });
        briefLinesPurged = drain.deleted;
        if (!drain.drained) console.warn(`[meetings-brief-purge] nightly run stopped at ${drain.batches} batches after deleting ${drain.deleted} expired rows: a backlog remains`);
        const previewDrain = await drainExpiredSummaryMailPreviews(deps.workerDb, { maxBatches: BRIEF_LINES_NIGHTLY_MAX_BATCHES });
        briefLinesPurged += previewDrain.deleted;
        if (!previewDrain.drained) console.warn(`[meetings-summary-preview-purge] nightly run stopped at ${previewDrain.batches} batches after deleting ${previewDrain.deleted} expired rows: a backlog remains`);
      } catch (error) {
        failure ??= error;
      }
    }
    if (results > 0 || former > 0 || briefLinesPurged > 0) {
      console.log(
        `[member-vy-sweep] removed ${results} expired results, ${former} rows of former members, and ${briefLinesPurged} expired morning brief lines`,
      );
    }
    if (failure) throw failure;
  });
  await boss.schedule(QUEUES.memberVySweep, MEMBER_VY_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, missed: 'once', expireInSeconds: MEMBER_VY_SWEEP_EXPIRE_SECONDS });
  // Stale member-Vy run sweep (#2906, #5817, #5822): every 5 minutes, closes expired runs of any member-Vy feature still stuck in running via kernel.member_vy.run.finish, unconditionally.
  await boss.work(QUEUES.memberVyRunsSweep, { batchSize: 1 }, async () => {
    const done = await runMemberVyRunsSweep({ runtime: deps.runtime, workerDb: deps.workerDb });
    if (done.closed + done.failures > 0) console.log(`[member-vy-runs-sweep] closed ${done.closed}, failures ${done.failures}`);
  });
  await boss.schedule(QUEUES.memberVyRunsSweep, MEMBER_VY_RUNS_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ });
  // Org provisioning (#7278, plan ludy-cloud-dos-claw.md): every 5 minutes, the default Vy of a new org is made at the agent gateway and the agent of a disabled entitlement is ended, through the
  // provisioning port. Only where AGENT_GATEWAY_URL is set (the no-op port makes no call, so nothing is scheduled). One sweep at a time across worker processes, by a session advisory lock.
  if (deps.agentProvisioning && deps.agentProvisioning !== NOOP_AGENT_PROVISIONING_PORT) {
    const provisionBackoff = createCoworkerProvisionBackoff();
    await boss.work(QUEUES.coworkerProvisionSweep, { batchSize: 1 }, async () => {
      const port = deps.agentProvisioning;
      if (!port) return;
      await deps.workerDb.connection().execute(async (db) => {
        const { rows: lock } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('ludy.coworker-provision', 0)) AS locked`.execute(db);
        if (!lock[0]?.locked) return;
        try {
          const pass = await sweepCoworkerProvisioning({
            runtime: deps.runtime,
            workerDb: deps.workerDb,
            port,
            broker: deps.channels?.broker ?? null,
            backoff: provisionBackoff,
          });
          if (pass.provisioned > 0 || pass.removed > 0 || pass.ended > 0 || pass.failed > 0) {
            console.log(`[coworker-provision] provisioned ${pass.provisioned}, removed ${pass.removed}, ended ${pass.ended}, failed ${pass.failed}${pass.stopped ? ', pass stopped by the gateway' : ''}`);
          }
        } finally {
          await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended('ludy.coworker-provision', 0))`.execute(db);
        }
      });
    });
    await boss.schedule(QUEUES.coworkerProvisionSweep, COWORKER_PROVISION_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, expireInSeconds: COWORKER_PROVISION_SWEEP_EXPIRE_SECONDS });
  } else {
    await dropCron(QUEUES.coworkerProvisionSweep);
  }

  // The wake-up webhook of an MCP grant (ADR-0051 decision 4, #3024): a sweep every minute stores and hands over what is due (mcp-wake-sweep.ts), and one job per delivery posts
  // it to the receiver the org set (mcp-wake.ts). Without a credential key no secret can be opened, so neither runs and nothing is sent; the queue's retries are bounded.
  const wakeBroker = deps.channels?.broker;
  // One delivery handed to the kernel-mcp-wake queue (a singleton job per delivery), by the sweep and by the wake-up for published minutes (#3803).
  const sendWake = (job: WakeJob) =>
    boss.send(QUEUES.mcpWake, job, { singletonKey: jobKey(job.orgId, QUEUES.mcpWake, job.id), retryLimit: WAKE_RETRY_LIMIT, retryDelay: WAKE_RETRY_DELAY_SECONDS, retryBackoff: true, expireInSeconds: WAKE_JOB_EXPIRE_SECONDS });
  // One browser push job for a kernel notification (#3736, #4082): used by event-driven notify dispatch and cron-triggered morning notices.
  const sendKernelPush = async (orgId: string, notificationId: string): Promise<void> => {
    await boss.send(QUEUES.kernelPush, { orgId, notificationId } satisfies PushJob, {
      singletonKey: jobKey(orgId, QUEUES.kernelPush, notificationId),
      singletonSeconds: PUSH_SINGLETON_SECONDS,
      retryLimit: 0,
      expireInSeconds: PUSH_JOB_EXPIRE_SECONDS,
    });
  };
  // Event-driven Dy pre-staged action bundles (#9313): registered after wakeBroker/sendWake initialization.
  await boss.work<DyBundleEvalJob>(QUEUES.crmDyBundleEval, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const wakeActive = Boolean(wakeBroker && wakeBroker.id !== 'none');
    await runDyBundleEval(
      {
        runtime: deps.runtime,
        hasAiWriter: deps.dyBundleWriter !== null && deps.dyBundleWriter !== undefined,
        wakeEnabled: wakeActive,
        ...(wakeActive ? { sendWake } : {}),
      },
      job.data,
    );
  });
  await boss.work<DyBundleGenerateJob>(QUEUES.crmDyBundleGenerate, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    await runDyBundleGenerate(
      {
        runtime: deps.runtime,
        dyBundleWriter: deps.dyBundleWriter ?? null,
        meter: deps.dyBundleWriter ? aiMeter : null,
      },
      job.data,
    );
  });
  // 2-way sales rep mailbox sync, outbound reply delivery, disconnect revocation, and metered Dy extraction (#13111, Wave J4).
  await boss.work<RepMailboxSyncJob>(QUEUES.crmRepMailboxSync, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    await runRepMailboxSyncJob(
      {
        runtime: deps.runtime,
        broker: wakeBroker ?? null,
        workerDb: deps.workerDb,
      },
      job.data,
    );
  });
  await boss.work<RepMailboxExtractJob>(QUEUES.crmRepMailboxExtract, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    await runRepMailboxExtractJob(
      {
        runtime: deps.runtime,
        dyBundleWriter: deps.dyBundleWriter ?? null,
        meter: deps.dyBundleWriter ? aiMeter : null,
      },
      job.data,
    );
  });
  // Event-driven Uy campaign reply opt-out evaluation and optional metered AI classification (#9834).
  await boss.work<EmailCampaignReplyEvalJob>(QUEUES.emailCampaignReplyEval, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    await runEmailCampaignReplyEval(
      {
        runtime: deps.runtime,
        hasAiWriter: deps.emailReplyOptOutWriter !== null && deps.emailReplyOptOutWriter !== undefined,
      },
      job.data,
    );
  });
  await boss.work<EmailCampaignReplyAiJob>(QUEUES.emailCampaignReplyAi, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    await runEmailCampaignReplyAi(
      {
        runtime: deps.runtime,
        emailReplyOptOutWriter: deps.emailReplyOptOutWriter ?? null,
        meter: deps.emailReplyOptOutWriter ? aiMeter : null,
      },
      job.data,
    );
  });
  if (wakeBroker && wakeBroker.id !== 'none') {
    await boss.work<WakeJob>(QUEUES.mcpWake, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      await runWakeDelivery({ runtime: deps.runtime, broker: wakeBroker }, job.data, { retryCount: job.retryCount, retryLimit: WAKE_RETRY_LIMIT });
    });
    await boss.work(QUEUES.mcpWakeSweep, { batchSize: 1 }, async () => {
      const done = await runWakeSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        feeds: [engageWakeFeed(deps.runtime)],
        send: sendWake,
      });
      if (done.handedOver + done.expired + done.schedules + done.signals + done.lines + done.failures > 0) {
        console.log(`[mcp-wake-sweep] handed over ${done.handedOver}, expired ${done.expired}, schedules ${done.schedules}, signals ${done.signals}, lines ${done.lines}, failures ${done.failures}`);
      }
    });
    await boss.schedule(QUEUES.mcpWakeSweep, MCP_WAKE_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, missed: 'once', expireInSeconds: MCP_WAKE_SWEEP_EXPIRE_SECONDS });
  } else {
    await dropCron(QUEUES.mcpWakeSweep);
  }

  // The series nudge (#3542): every 5 minutes, one in-app notice per person with open items from the previous meeting of a recurring series, about 30 minutes before the next one
  // (meetings-series-nudge.ts). It needs no credential and reaches nothing, so it runs whenever the meetings module is installed; a missed tick needs no catching up, the next one finds what is due.
  if (deps.runtime.installed('meetings')) {
    await boss.work(QUEUES.meetingsSeriesNudge, { batchSize: 1 }, async () => {
      const done = await runMeetingsSeriesNudgeSweep({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (done.sent + done.failures > 0) console.log(`[meetings-series-nudge] sent ${done.sent}, failures ${done.failures}`);
    });
    await boss.schedule(QUEUES.meetingsSeriesNudge, MEETINGS_SERIES_NUDGE_CRON, null, { tz: MEMBER_VY_SWEEP_TZ });
  } else {
    await dropCron(QUEUES.meetingsSeriesNudge);
  }
  // The opt-in morning notice of the day's meetings (#3955, part B): every 5 minutes, a count and a link to each member whose chosen time has come (meetings-morning.ts). It needs no credential and reaches
  // nothing (the mail queues send the mail), so it runs whenever the meetings module is installed; a missed tick needs no catching up, the next one finds what is due. Nothing here runs Vy.
  if (deps.runtime.installed('meetings')) {
    await boss.work(QUEUES.meetingsMorning, { batchSize: 1 }, async () => {
      const done = await runMeetingsMorningSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        ...(deps.push ? { onNotified: ({ orgId, notificationId }) => sendKernelPush(orgId, notificationId) } : {}),
      });
      if (done.sent + done.failures > 0) console.log(`[meetings-morning] sent ${done.sent}, failures ${done.failures}`);
    });
    await boss.schedule(QUEUES.meetingsMorning, MEETINGS_MORNING_CRON, null, { tz: MEMBER_VY_SWEEP_TZ });
  } else {
    await dropCron(QUEUES.meetingsMorning);
  }
  // The opt-in weekly notice of the week's meetings (#4967): every 5 minutes, the counts of the "this week" card and a link to each member whose Monday time has come (meetings-weekly.ts). The same rules as the
  // morning notice: no credential, nothing reached (the mail queues send the mail), a missed tick is found again by the next one, and nothing here runs Vy.
  if (deps.runtime.installed('meetings')) {
    await boss.work(QUEUES.meetingsWeekly, { batchSize: 1 }, async () => {
      const done = await runMeetingsWeeklySweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        ...(deps.push ? { onNotified: ({ orgId, notificationId }) => sendKernelPush(orgId, notificationId) } : {}),
      });
      if (done.sent + done.failures > 0) console.log(`[meetings-weekly] sent ${done.sent}, failures ${done.failures}`);
    });
    await boss.schedule(QUEUES.meetingsWeekly, MEETINGS_WEEKLY_CRON, null, { tz: MEMBER_VY_SWEEP_TZ });
  } else {
    await dropCron(QUEUES.meetingsWeekly);
  }
  // Daily member-Vy prep lines sweep for morning briefings (#5073): every 5 minutes, prepares checked <= 240-char prep lines for
  // opted-in members in their morning window when AI is enabled, writing through meetings.brief.store_lines and storing counts only.
  const briefWriter = deps.meetingsBriefWriter;
  if (deps.runtime.installed('meetings') && briefWriter) {
    await boss.work(QUEUES.meetingsBriefDaily, { batchSize: 1 }, async () => {
      const done = await runMeetingsBriefDailySweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        writer: briefWriter,
        price: deps.aiPrice ? { inputPerMTok: deps.aiPrice.inputPerMTok, outputPerMTok: deps.aiPrice.outputPerMTok } : undefined,
        billingSnapshot,
      });
      if (done.prepared + done.failures > 0) console.log(`[meetings-brief-daily] prepared ${done.prepared}, failures ${done.failures}`);
      // The lines this sweep writes expire after 36 hours: delete the expired ones here too, a few batches a pass (#5788), so an expiry is not left to the nightly run.
      // A failure here never fails the sweep; the nightly run tries again.
      try {
        const drain = await drainExpiredMorningBriefLines(deps.workerDb, { maxBatches: BRIEF_LINES_SWEEP_MAX_BATCHES });
        if (drain.deleted > 0) console.log(`[meetings-brief-purge] deleted ${drain.deleted} expired rows in ${drain.batches} batches${drain.drained ? '' : ', a backlog remains'}`);
        const previewDrain = await drainExpiredSummaryMailPreviews(deps.workerDb, { maxBatches: BRIEF_LINES_SWEEP_MAX_BATCHES });
        if (previewDrain.deleted > 0) {
          console.log(`[meetings-summary-preview-purge] deleted ${previewDrain.deleted} expired rows in ${previewDrain.batches} batches${previewDrain.drained ? '' : ', a backlog remains'}`);
        }
      } catch (error) {
        console.warn('[meetings-brief-purge] sweep purge failed', error instanceof Error ? error.name : 'error');
      }
    });
    await boss.schedule(QUEUES.meetingsBriefDaily, MEETINGS_BRIEF_DAILY_CRON, null, { tz: MEMBER_VY_SWEEP_TZ });
  } else {
    await dropCron(QUEUES.meetingsBriefDaily);
  }
  // Vy Routines 1-minute sweep (#13418, Refs #13366): runs always (100% deterministic Mode A even when AI is off; Mode B wake when wake broker is configured and org has an active gm company wake grant).
  await boss.work(QUEUES.vyRoutineSweep, { batchSize: 1 }, async () => {
    const wakeActive = Boolean(wakeBroker && wakeBroker.id !== 'none');
    const done = await sweepVyRoutines({
      runtime: deps.runtime,
      workerDb: deps.workerDb,
      writer: deps.vyRoutineWriter ?? null,
      price: deps.aiPrice ? { inputPerMTok: deps.aiPrice.inputPerMTok, outputPerMTok: deps.aiPrice.outputPerMTok } : undefined,
      billingSnapshot,
      wakeEnabled: wakeActive,
      ...(wakeActive ? { sendWake } : {}),
    });
    if (done.claimed + done.executedModeA + done.dispatchedModeB + done.halted + done.failures + done.deferredByBudget > 0) {
      console.log(
        `[vy-routines] claimed ${done.claimed}, modeA ${done.executedModeA}, modeB ${done.dispatchedModeB}, fallback ${done.fallbackFromMcp}, halted ${done.halted}, failures ${done.failures}${done.deferredByBudget > 0 ? `, deferredBudget ${done.deferredByBudget}` : ''}`,
      );
    }
  });
  await boss.schedule(QUEUES.vyRoutineSweep, VY_ROUTINE_SWEEP_CRON, null, {
    tz: MEMBER_VY_SWEEP_TZ,
    missed: 'once',
    expireInSeconds: VY_ROUTINE_SWEEP_EXPIRE_SECONDS,
  });
  // A member's minutes webhook (meetings integrations A6, #3164): a sweep every minute hands over the deliveries stored at publish (meeting-hook-sweep.ts), and one job per delivery posts it to the
  // address the member set (meeting-hook.ts, through the signing helper of mcp-wake.ts). The same rule as the wake-up (without a credential key no secret can be opened, so neither runs), and only when the meetings module is installed: its commands are what the sweep and the job run.
  if (deps.runtime.installed('meetings') && wakeBroker && wakeBroker.id !== 'none') {
    await boss.work<MeetingHookJob>(QUEUES.meetingHook, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      await runMeetingHookDelivery({ runtime: deps.runtime, broker: wakeBroker }, job.data, { retryCount: job.retryCount, retryLimit: WAKE_RETRY_LIMIT });
    });
    await boss.work(QUEUES.meetingHookSweep, { batchSize: 1 }, async () => {
      const done = await runMeetingHookSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        send: (job: MeetingHookJob) =>
          boss.send(QUEUES.meetingHook, job, { singletonKey: jobKey(job.orgId, QUEUES.meetingHook, job.id), retryLimit: WAKE_RETRY_LIMIT, retryDelay: WAKE_RETRY_DELAY_SECONDS, retryBackoff: true, expireInSeconds: WAKE_JOB_EXPIRE_SECONDS }),
      });
      if (done.handedOver + done.expired + done.failures > 0) console.log(`[meeting-hook-sweep] handed over ${done.handedOver}, expired ${done.expired}, failures ${done.failures}`);
    });
    await boss.schedule(QUEUES.meetingHookSweep, MEETING_HOOK_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, missed: 'once', expireInSeconds: MEETING_HOOK_SWEEP_EXPIRE_SECONDS });
  } else {
    await dropCron(QUEUES.meetingHookSweep);
  }
  // Minutes posted to a Slack or Teams channel (meetings integrations B4, #3168): a sweep every minute hands over the posts stored at the recorder's click (meeting-chat-sweep.ts), and one job per post sends
  // it to the address an owner or admin saved (meeting-chat-job.ts, through the egress guard). The worker opens the sealed address (ADR-0025). Without a credential key no address can be opened, so neither
  // runs, and only when the meetings module is installed: its commands are what the sweep and the job run.
  if (deps.runtime.installed('meetings') && wakeBroker && wakeBroker.id !== 'none') {
    await boss.work<ChatJob>(QUEUES.meetingChat, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      await runMeetingChat({ runtime: deps.runtime, broker: wakeBroker }, job.data, { retryCount: job.retryCount, retryLimit: CHAT_RETRY_LIMIT });
    });
    await boss.work(QUEUES.meetingChatSweep, { batchSize: 1 }, async () => {
      const done = await runMeetingChatSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        send: (job: ChatJob) =>
          boss.send(QUEUES.meetingChat, job, { singletonKey: jobKey(job.orgId, QUEUES.meetingChat, job.id), retryLimit: CHAT_RETRY_LIMIT, retryDelay: CHAT_RETRY_DELAY_SECONDS, retryBackoff: true, expireInSeconds: CHAT_JOB_EXPIRE_SECONDS }),
      });
      if (done.handedOver + done.expired + done.lost + done.failures > 0) console.log(`[meeting-chat-sweep] handed over ${done.handedOver}, expired ${done.expired}, lost ${done.lost}, failures ${done.failures}`);
    });
    await boss.schedule(QUEUES.meetingChatSweep, MEETING_CHAT_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, missed: 'once', expireInSeconds: MEETING_CHAT_SWEEP_EXPIRE_SECONDS });
  } else {
    await dropCron(QUEUES.meetingChatSweep);
  }
  // Outbound eSign lifecycle webhooks (eSign Slice 5b, #4440): a sweep every minute hands queued deliveries to sign-hook-deliver, and one job per delivery posts signed safe metadata to the
  // endpoint an owner or admin configured through sign.webhook.create (sign-hook.ts, using postSigned of mcp-wake.ts). Without a credential key no secret can be opened, so neither runs.
  if (deps.runtime.installed('sign') && wakeBroker && wakeBroker.id !== 'none') {
    await boss.work<SignHookJob>(QUEUES.signHookDeliver, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      await runSignHookDelivery({ runtime: deps.runtime, broker: wakeBroker }, job.data, { retryCount: job.retryCount, retryLimit: WAKE_RETRY_LIMIT });
    });
    await boss.work(QUEUES.signHookSweep, { batchSize: 1 }, async () => {
      const done = await runSignHookSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        send: (job: SignHookJob) =>
          boss.send(QUEUES.signHookDeliver, job, { singletonKey: jobKey(job.orgId, QUEUES.signHookDeliver, job.id), retryLimit: WAKE_RETRY_LIMIT, retryDelay: WAKE_RETRY_DELAY_SECONDS, retryBackoff: true, expireInSeconds: WAKE_JOB_EXPIRE_SECONDS }),
      });
      if (done.handedOver + done.expired + done.failures > 0) console.log(`[sign-hook-sweep] handed over ${done.handedOver}, expired ${done.expired}, failures ${done.failures}`);
    });
    await boss.schedule(QUEUES.signHookSweep, SIGN_HOOK_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, missed: 'once', expireInSeconds: SIGN_HOOK_SWEEP_EXPIRE_SECONDS });
  } else {
    await dropCron(QUEUES.signHookSweep);
  }
  if (deps.runtime.installed('ads')) {
    await boss.work<AdsConversionEnqueueJob>(QUEUES.adsConversionEnqueue, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      await runAdsConversionEnqueue({ runtime: deps.runtime }, job.data);
    });
    await boss.work<AdsConversionDeliverJob>(QUEUES.adsConversionDeliver, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      await runAdsConversionDeliver(
        { runtime: deps.runtime, workerDb: deps.workerDb, broker: wakeBroker ?? null },
        job.data,
      );
    });
    await boss.work(QUEUES.adsConversionSweep, { batchSize: 1 }, async () => {
      const done = await runAdsConversionSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        send: (job: AdsConversionDeliverJob) =>
          boss.send(QUEUES.adsConversionDeliver, job, {
            singletonKey: jobKey(job.orgId, QUEUES.adsConversionDeliver, job.eventLogId),
            retryLimit: 0,
            expireInSeconds: ADS_CONVERSION_DELIVER_EXPIRE_SECONDS,
          }),
      });
      if (done.handedOver + done.failures > 0) {
        console.log(`[ads-conversion-sweep] handed over ${done.handedOver}, failures ${done.failures}`);
      }
    });
    await boss.schedule(QUEUES.adsConversionSweep, ADS_CONVERSION_SWEEP_CRON, null, {
      tz: MEMBER_VY_SWEEP_TZ,
      missed: 'once',
      expireInSeconds: ADS_CONVERSION_SWEEP_EXPIRE_SECONDS,
    });
  } else {
    await dropCron(QUEUES.adsConversionSweep);
  }
  // Outbound External Email API v1.1 delivery webhooks (#10370): a sweep every minute hands queued deliveries to email-hook-deliver, and one job per delivery posts signed PII-minimal metadata
  // to the endpoint an owner or admin configured through email.webhook.create (email-hook.ts, using postSigned of mcp-wake.ts). Without a credential key no secret can be opened, so neither runs.
  if (deps.runtime.installed('email') && wakeBroker && wakeBroker.id !== 'none') {
    await boss.work<EmailHookJob>(QUEUES.emailHookDeliver, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      await runEmailHookDelivery({ runtime: deps.runtime, broker: wakeBroker }, job.data, { retryCount: job.retryCount, retryLimit: WAKE_RETRY_LIMIT });
    });
    await boss.work(QUEUES.emailHookSweep, { batchSize: 1 }, async () => {
      const done = await runEmailHookSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        send: (job: EmailHookJob) =>
          boss.send(QUEUES.emailHookDeliver, job, { singletonKey: jobKey(job.orgId, QUEUES.emailHookDeliver, job.id), retryLimit: WAKE_RETRY_LIMIT, retryDelay: WAKE_RETRY_DELAY_SECONDS, retryBackoff: true, expireInSeconds: WAKE_JOB_EXPIRE_SECONDS }),
      });
      if (done.handedOver + done.expired + done.failures > 0) console.log(`[email-hook-sweep] handed over ${done.handedOver}, expired ${done.expired}, failures ${done.failures}`);
    });
    await boss.schedule(QUEUES.emailHookSweep, EMAIL_HOOK_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, missed: 'once', expireInSeconds: EMAIL_HOOK_SWEEP_EXPIRE_SECONDS });
  } else {
    await dropCron(QUEUES.emailHookSweep);
  }
  // Outbound Messenger Pillar 2 webhooks (#11757): a sweep every minute hands queued deliveries to messenger-hook-deliver, and one job per delivery posts signed safe metadata
  // to the endpoint an owner or admin configured through messenger.outgoing_webhook.create (messenger-hook.ts, using postSigned of mcp-wake.ts). Without a credential key no secret can be opened, so neither runs.
  if (deps.runtime.installed('messenger') && wakeBroker && wakeBroker.id !== 'none') {
    await boss.work<MessengerHookJob>(QUEUES.messengerHookDeliver, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      await runMessengerHookDelivery({ runtime: deps.runtime, broker: wakeBroker }, job.data, { retryCount: job.retryCount, retryLimit: WAKE_RETRY_LIMIT });
    });
    await boss.work(QUEUES.messengerHookSweep, { batchSize: 1 }, async () => {
      const done = await runMessengerHookSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        send: (job: MessengerHookJob) =>
          boss.send(QUEUES.messengerHookDeliver, job, { singletonKey: jobKey(job.orgId, QUEUES.messengerHookDeliver, job.id), retryLimit: WAKE_RETRY_LIMIT, retryDelay: WAKE_RETRY_DELAY_SECONDS, retryBackoff: true, expireInSeconds: WAKE_JOB_EXPIRE_SECONDS }),
      });
      if (done.handedOver + done.expired + done.failures > 0) console.log(`[messenger-hook-sweep] handed over ${done.handedOver}, expired ${done.expired}, failures ${done.failures}`);
    });
    await boss.schedule(QUEUES.messengerHookSweep, MESSENGER_HOOK_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, missed: 'once', expireInSeconds: MESSENGER_HOOK_SWEEP_EXPIRE_SECONDS });
  } else {
    await dropCron(QUEUES.messengerHookSweep);
  }

  // Opt-in BYO Zalo ZNS & SMS OTP / signer push delivery (eSign Wave 35B Slice 102, #10247, Gap A10):
  // - sign-zns-deliver (QUEUE_EGRESS: CHANNELS) sends fixed Zalo-approved templates via channels.publishers.zalo_oa.sendZnsTemplate with retryLimit: 0.
  // - sign-sms-deliver (QUEUE_EGRESS: ['tenant_url']) sends signed HTTPS webhooks via postSigned (egressFetch) + CredentialBroker with retryLimit: 0.
  if (deps.runtime.installed('sign')) {
    await boss.work<SignMessagingDeliverJob>(QUEUES.signZnsDeliver, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const { orgId, deliveryId } = job.data;
      const actor = { type: 'system' as const, component: 'sign.messaging.zns' };
      const ctx = { actor, orgId };
      if (!(await deps.runtime.appOn(orgId, 'sign', { fresh: true }))) {
        return;
      }
      const payload = await deps.runtime.query<SignMessagingDeliveryReadResult | null>(
        'sign.messaging.delivery_read',
        { deliveryId },
        ctx,
      );
      if (!payload || payload.channel !== 'zns' || !payload.znsChannelConnectionId || !payload.znsTemplateId) {
        await deps.runtime.execute(
          'sign.messaging.delivery_settle',
          { deliveryId, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND', onlyUnclaimed: true },
          ctx,
        );
        return;
      }
      const broker = deps.channels?.broker;
      const publisher = deps.channels?.publishers?.zalo_oa;
      if (!broker || !publisher?.sendZnsTemplate) {
        await deps.runtime.execute(
          'sign.messaging.delivery_settle',
          { deliveryId, status: 'failed', errorCode: 'ZALO_ZNS_NOT_CONFIGURED', onlyUnclaimed: true },
          ctx,
        );
        return;
      }
      let secret: string;
      try {
        const sealed = await deps.runtime.query<SealedChannelCredential>(
          'kernel.channel.credential',
          { connectionId: payload.znsChannelConnectionId },
          ctx,
        );
        secret = broker.open(
          { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
          { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
        );
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'ZALO_CREDENTIAL_ERROR';
        await deps.runtime.execute(
          'sign.messaging.delivery_settle',
          { deliveryId, status: 'failed', errorCode: code.slice(0, 64), onlyUnclaimed: true },
          ctx,
        );
        return;
      }
      const claim = await deps.runtime.execute<{ claimed: boolean }>(
        'sign.messaging.delivery_claim',
        { deliveryId },
        ctx,
      );
      if (!claim.claimed) return;
      let otpCode: string | null = null;
      if (payload.kind === 'otp') {
        const minted = payload.otpId
          ? await deps.runtime.execute<{ code: string; expiresAt: string } | null>(
              'sign.public.otp_mail_data',
              { signerId: payload.signerId, otpId: payload.otpId },
              ctx,
            )
          : null;
        if (!minted?.code) {
          await deps.runtime.execute(
            'sign.messaging.delivery_settle',
            { deliveryId, status: 'failed', errorCode: 'OTP_EXPIRED_BEFORE_SEND' },
            ctx,
          );
          return;
        }
        otpCode = minted.code;
      }
      const templateData: Record<string, string> =
        payload.kind === 'otp' && otpCode
          ? {
              otp: otpCode,
              doc_title: payload.docTitle,
              org_name: payload.orgName,
            }
          : {
              signer_name: payload.signerName,
              doc_title: payload.docTitle,
              org_name: payload.orgName,
              notice_kind: payload.kind,
            };
      let result: { kind: 'sent'; msgId: string } | { kind: 'failed' | 'unknown'; code: string };
      try {
        result = await publisher.sendZnsTemplate({
          secret,
          phone: payload.phone,
          templateId: payload.znsTemplateId,
          templateData,
          trackingId: payload.deliveryId,
        });
      } catch (error) {
        const code = error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'ZALO_ZNS_ERROR';
        result = { kind: 'unknown', code: code.slice(0, 64) };
      }
      await deps.runtime.execute(
        'sign.messaging.delivery_settle',
        {
          deliveryId,
          status: result.kind,
          providerMsgId: result.kind === 'sent' ? result.msgId : null,
          errorCode: result.kind === 'sent' ? null : result.code,
        },
        ctx,
      );
    });
    await boss.work<SignMessagingDeliverJob>(QUEUES.signSmsDeliver, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      if (!wakeBroker || wakeBroker.id === 'none') {
        if (!(await deps.runtime.appOn(job.data.orgId, 'sign', { fresh: true }))) return;
        await deps.runtime.execute(
          'sign.messaging.delivery_settle',
          { deliveryId: job.data.deliveryId, status: 'failed', errorCode: 'SMS_NOT_CONFIGURED', onlyUnclaimed: true },
          { actor: { type: 'system', component: 'sign.messaging.sms' }, orgId: job.data.orgId },
        );
        return;
      }
      await runSignSmsDelivery({ runtime: deps.runtime, broker: wakeBroker }, job.data);
    });
  }

  // Post-seal eSign independent hash anchoring (ADR-0069, #9230): two-stage worker mirroring sign-hook.
  // Default SIGN_HASH_ANCHOR_PROVIDER=none leaves the sweep unscheduled with zero network calls and zero DB writes.
  if (deps.runtime.installed('sign') && getSignHashAnchorProvider().kind !== 'none') {
    await boss.work<SignAnchorSubmitJob>(QUEUES.signAnchorSubmit, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      await runSignAnchorSubmit(
        { runtime: deps.runtime },
        job.data,
        { retryCount: job.retryCount, retryLimit: SIGN_ANCHOR_RETRY_LIMIT },
      );
    });
    await boss.work(QUEUES.signAnchorSweep, { batchSize: 1 }, async () => {
      const done = await runSignAnchorSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        send: (job: SignAnchorSubmitJob) =>
          boss.send(QUEUES.signAnchorSubmit, job, {
            singletonKey: jobKey(job.orgId, QUEUES.signAnchorSubmit, job.batchId),
            retryLimit: SIGN_ANCHOR_RETRY_LIMIT,
            retryDelay: SIGN_ANCHOR_RETRY_DELAY_SECONDS,
            retryBackoff: true,
            expireInSeconds: SIGN_ANCHOR_JOB_EXPIRE_SECONDS,
          }),
      });
      if (done.batches + done.failures > 0) {
        console.log(`[sign-anchor-sweep] batches=${done.batches} envelopes=${done.envelopes} failures=${done.failures}`);
      }
    });
    await boss.schedule(QUEUES.signAnchorSweep, SIGN_ANCHOR_SWEEP_CRON, null, {
      tz: MEMBER_VY_SWEEP_TZ,
      missed: 'once',
      expireInSeconds: SIGN_ANCHOR_SWEEP_EXPIRE_SECONDS,
    });
  } else {
    await dropCron(QUEUES.signAnchorSweep);
  }

  // Projects GitHub Integration webhooks and hydration (#5158, ADR-0060):
  // - projects-github-webhook runs with egress 'none' (database/broker only), sweeps expired >10m raw deliveries every 10m, verifies App/PAT HMACs, applies inbound sync, and enqueues projects-github-hydrate when API enrichment is needed.
  // - projects-github-hydrate opens stored credentials and calls api.github.com via guarded transport ('provider:github').
  if (projects) {
    await boss.work(QUEUES.projectsGithubWebhook, { batchSize: 1 }, async () => {
      const done = await processGithubWebhookBatch({
        workerDb: deps.workerDb,
        runtime: deps.runtime,
        broker: deps.channels?.broker,
        sendHydrate: (hydrateJob) =>
          boss.send(QUEUES.projectsGithubHydrate, hydrateJob, projectsGithubHydrateJobOptions(hydrateJob)),
      });
      if (done.swept + done.appProcessed + done.patOk + done.patRefused + done.patDropped > 0) {
        console.log(
          `[projects-github-webhook] swept=${done.swept} app=${done.appProcessed} patOk=${done.patOk} patRefused=${done.patRefused} patDropped=${done.patDropped}`,
        );
      }
    });
    await boss.schedule(QUEUES.projectsGithubWebhook, PROJECTS_GITHUB_WEBHOOK_SWEEP_CRON, null, {
      tz: RETENTION_TZ,
      missed: 'once',
      expireInSeconds: PROJECTS_GITHUB_WEBHOOK_SWEEP_EXPIRE_SECONDS,
    });
    await boss.work<ProjectsGithubSweepJob | null>(QUEUES.projectsGithubSweep, { batchSize: 1 }, async ([job]) => {
      if (job?.data?.mode === 'agent_task_transition') {
        await runGithubAgentTransitionEnqueue({ runtime: deps.runtime }, job.data);
      }
      const done = await runGithubOutboundSweep({
        workerDb: deps.workerDb,
        runtime: deps.runtime,
        sendOutbound: (outboundJob) =>
          boss.send(QUEUES.projectsGithubOutbound, outboundJob, projectsGithubOutboundJobOptions(outboundJob)),
      });
      if (done.handedOver + done.skippedOff > 0) {
        console.log(`[projects-github-sweep] handedOver=${done.handedOver} skippedOff=${done.skippedOff}`);
      }
    });
    await boss.schedule(QUEUES.projectsGithubSweep, PROJECTS_GITHUB_OUTBOUND_SWEEP_CRON, null, {
      tz: RETENTION_TZ,
      missed: 'once',
      expireInSeconds: PROJECTS_GITHUB_OUTBOUND_SWEEP_EXPIRE_SECONDS,
    });
    const hydrateGithub = deps.channels?.github;
    const hydrateGitlab = deps.channels?.gitlab;
    const hydrateBitbucket = deps.channels?.bitbucket;
    const hydrateBroker = deps.channels?.broker;
    if (hydrateGithub && hydrateBroker && hydrateBroker.id !== 'none') {
      await boss.work<ProjectsGithubHydrateJob>(QUEUES.projectsGithubHydrate, { batchSize: 1 }, async ([job]) => {
        if (!job) return;
        const outcome = await runGithubHydrateJob(
          {
            runtime: deps.runtime,
            workerDb: deps.workerDb,
            broker: hydrateBroker,
            github: hydrateGithub,
            gitlab: hydrateGitlab,
            bitbucket: hydrateBitbucket,
          },
          job.data,
        );
        console.log(`[projects-github-hydrate] ${job.data.mode} ${job.data.projectId.slice(0, 8)}: ${outcome}`);
      });
      await boss.work<ProjectsGithubOutboundJob>(QUEUES.projectsGithubOutbound, { batchSize: 1, includeMetadata: true }, async ([job]) => {
        if (!job) return;
        const outcome = await runGithubOutboundJob(
          {
            runtime: deps.runtime,
            workerDb: deps.workerDb,
            broker: hydrateBroker,
            github: hydrateGithub,
            gitlab: hydrateGitlab,
            bitbucket: hydrateBitbucket,
          },
          job.data,
          { retryCount: job.retryCount, retryLimit: PROJECTS_GITHUB_OUTBOUND_RETRY_LIMIT },
        );
        console.log(`[projects-github-outbound] ${job.data.deliveryId.slice(0, 8)}: ${outcome}`);
      });
    }
  } else {
    await dropCron(QUEUES.projectsGithubWebhook);
    await dropCron(QUEUES.projectsGithubSweep);
  }

  // Ludy Flows deterministic event-driven runner (#13408, #13534, Refs #13365): zero-egress execution via kernel.flow.dispatch,
  // handing off AI steps to QUEUES.automationFlowAi (provider:ai).
  await boss.work<AutomationFlowRunJob>(
    QUEUES.automationFlowRun,
    { batchSize: 1 },
    async ([job]) => {
      if (!job) return;
      const res = await runAutomationFlowJob({ runtime: deps.runtime }, job.data);
      const deferral = nextAutomationFlowDeferral(job.data, res);
      if (deferral) {
        // Round-specific singletonKey: pg-boss drops sends reusing the active job's singletonKey (#13610).
        await boss.send(QUEUES.automationFlowRun, deferral.data satisfies AutomationFlowRunJob, {
          singletonKey: jobKey(job.data.orgId, QUEUES.automationFlowRun, deferral.keyTail),
          startAfter: deferral.startAfterSeconds,
          retryLimit: AGENT_RETRY_LIMIT,
          retryDelay: 10,
          retryBackoff: true,
        });
        return;
      }
      if (res.status === 'waiting_ai' && res.pendingAiStep) {
        const pending = res.pendingAiStep;
        await boss.send(
          QUEUES.automationFlowAi,
          {
            orgId: job.data.orgId,
            flowId: pending.flowId,
            runId: pending.runId,
            stepIndex: pending.stepIndex,
            idempotencyKey: pending.idempotencyKey,
            triggerEventId: pending.triggerEventId,
            triggerEventType: pending.triggerEventType,
            rawPayload: pending.rawPayload,
            triggerActorUserId: pending.triggerActorUserId,
          } satisfies AutomationFlowAiJob,
          {
            singletonKey: jobKey(job.data.orgId, QUEUES.automationFlowAi, `${pending.runId}:${pending.stepIndex}`),
            // automation-flow-ai uses pg-boss 'standard' queue policy: pair singletonSeconds with singletonKey
            // so duplicate waiting_ai re-emits coalesce inside the 120s claim lease window (#13631).
            // retryLimit: 4 with 30s exponential backoff (30+60+120+240s) outlasts the 120s claim lease on worker restart/DB errors.
            singletonSeconds: 120,
            retryLimit: 4,
            retryDelay: 30,
            retryBackoff: true,
          },
        );
      }
    },
  );
  // Ludy Flows metered AI step worker (#13534, Refs #13365): isolated provider:ai queue with 4-level kill switches,
  // AI budget metering, deterministic AI-off fallback, and resumption back to QUEUES.automationFlowRun.
  await boss.work<AutomationFlowAiJob>(
    QUEUES.automationFlowAi,
    { batchSize: 1 },
    async ([job]) => {
      if (!job) return;
      const res = await runAutomationFlowAiJob(
        {
          runtime: deps.runtime,
          flowAiRunner: deps.flowAiRunner ?? null,
          aiMeter,
        },
        job.data,
      );
      if (!res.resume && res.reasonCode === 'AI_STEP_CLAIM_ACTIVE') {
        // Throw so pg-boss retries with exponential backoff past the 120s claim lease if the active owner
        // crashed or hit a transient DB error before committing record_ai_step (#13631).
        // True duplicates remain harmless: once the first worker commits, the retry gets RUN_NOT_WAITING_AI / ALREADY_RECORDED.
        throw new Error(`AUTOMATION_FLOW_AI_CLAIM_ACTIVE:${job.data.runId}:${job.data.stepIndex}`);
      }
      if (res.resume && res.dispatchJob) {
        await boss.send(QUEUES.automationFlowRun, res.dispatchJob, {
          singletonKey: jobKey(
            job.data.orgId,
            QUEUES.automationFlowRun,
            `resume:${job.data.runId}:${job.data.stepIndex + 1}`,
          ),
          retryLimit: 2,
          retryDelay: 30,
          retryBackoff: true,
        });
      }
    },
  );
  // Ludy Flows bounded cross-org schedule sweep (#13534, Refs #13365): every 15m evaluates due scheduled flows
  // with bounded concurrency and time budget, enqueuing deterministic runs on QUEUES.automationFlowRun.
  await boss.work(QUEUES.automationFlowSchedule, { batchSize: 1 }, async () => {
    const done = await sweepAutomationFlowSchedules({
      workerDb: deps.workerDb,
      runtime: deps.runtime,
      enqueueRun: async (runJob) => {
        await boss.send(QUEUES.automationFlowRun, runJob, {
          singletonKey: jobKey(
            runJob.orgId,
            QUEUES.automationFlowRun,
            `${runJob.flowId}:${runJob.idempotencyKey ?? runJob.triggerEventId}`,
          ),
          retryLimit: 2,
          retryDelay: 30,
          retryBackoff: true,
        });
      },
    });
    if (done.candidatesEnqueued + done.failures > 0 || done.budgetExceeded) {
      console.log(
        `[automation-flow-schedule] checked=${done.flowsChecked} enqueued=${done.candidatesEnqueued} failures=${done.failures} budgetExceeded=${done.budgetExceeded}`,
      );
    }
  });
  await boss.schedule(QUEUES.automationFlowSchedule, AUTOMATION_FLOW_SCHEDULE_CRON, null, {
    tz: AUTOMATION_FLOW_SCHEDULE_TZ,
    missed: 'once',
  });
  // Ludy Flows 90-day retention sweep (#13534, Refs #13365): prunes terminal flow runs in bounded batches
  // without touching immutable ludy_kernel.proposal rows.
  await boss.work(QUEUES.automationFlowRetention, { batchSize: 1 }, async () => {
    const done = await sweepAutomationFlowRetention({ workerDb: deps.workerDb });
    if (done.deleted > 0) {
      console.log(`[automation-flow-retention] pruned=${done.deleted} batches=${done.batches}`);
    }
  });
  await boss.schedule(QUEUES.automationFlowRetention, RETENTION_CRON, null, {
    tz: RETENTION_TZ,
    missed: 'once',
  });

  // Projects 2-Tier Automation Engine (#6621, ADR-0066 D-3):
  // - projects-automation-dispatch (egress: 'none'): executes deterministic Tier 1 rules via Runtime.
  // - projects-automation-overdue (egress: 'none'): 15m sweep of overdue project tasks (<= 200/pass).
  // - projects-automation-webhook (egress: ['tenant_url']): delivers HTTPS webhooks via egressFetch.
  if (projects) {
    await boss.work<ProjectsAutomationDispatchJob>(
      QUEUES.projectsAutomationDispatch,
      { batchSize: 1 },
      async ([job]) => {
        if (!job) return;
        await runProjectsAutomationDispatchJob({ runtime: deps.runtime, workerDb: deps.workerDb }, job.data);
      },
    );
    await boss.work(QUEUES.projectsAutomationOverdue, { batchSize: 1 }, async () => {
      const done = await sweepProjectsAutomationOverdue({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (done.applied + done.deferredLocked > 0) {
        console.log(
          `[projects-automation-overdue] checked=${done.checked} applied=${done.applied} deferredLocked=${done.deferredLocked}`,
        );
      }
      const dueSoonDone = await sweepProjectsAutomationDueSoon({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (dueSoonDone.applied + dueSoonDone.deferredLocked > 0) {
        console.log(
          `[projects-automation-due-soon] checked=${dueSoonDone.checked} applied=${dueSoonDone.applied} deferredLocked=${dueSoonDone.deferredLocked}`,
        );
      }
      // The overdue action items of published minutes (#7090, step 2b-sweep) ride the same 15-minute job: no queue or schedule of their own. Only where Meetings is installed too.
      if (deps.runtime.installed('meetings')) {
        const meetingsDone = await sweepMeetingActionItemOverdue({ runtime: deps.runtime, workerDb: deps.workerDb });
        if (meetingsDone.applied + meetingsDone.deferredLocked + meetingsDone.failures > 0) {
          console.log(
            `[meetings-action-item-overdue] orgs=${meetingsDone.orgs} checked=${meetingsDone.checked} ruleLookups=${meetingsDone.ruleLookups} applied=${meetingsDone.applied} deferredLocked=${meetingsDone.deferredLocked} failures=${meetingsDone.failures}`,
          );
        }
      }
      // Client Portal overdue approval/payment/doc reminders & stale ZNS settlement (#11180, Wave 36B Slice 1) ride the same zero-egress 15-minute job.
      try {
        const portalRemindersDone = await sweepProjectsPortalNotificationOverdue({ runtime: deps.runtime, workerDb: deps.workerDb });
        if (portalRemindersDone.created + portalRemindersDone.failures > 0) {
          console.log(
            `[projects-portal-reminders] orgs=${portalRemindersDone.orgs} scanned=${portalRemindersDone.scanned} created=${portalRemindersDone.created} notified=${portalRemindersDone.notified} failures=${portalRemindersDone.failures}`,
          );
        }
      } catch (error) {
        console.error('[projects-portal-reminders] sweep failed', error);
      }
      try {
        const portalZnsStaleDone = await sweepProjectsPortalZnsStale({ runtime: deps.runtime, workerDb: deps.workerDb });
        if (portalZnsStaleDone.settled + portalZnsStaleDone.failures > 0) {
          console.log(
            `[projects-portal-zns-stale] orgs=${portalZnsStaleDone.orgs} settled=${portalZnsStaleDone.settled} failures=${portalZnsStaleDone.failures}`,
          );
        }
      } catch (error) {
        console.error('[projects-portal-zns-stale] sweep failed', error);
      }
    });
    await boss.schedule(QUEUES.projectsAutomationOverdue, PROJECTS_AUTOMATION_OVERDUE_CRON, null, {
      tz: RETENTION_TZ,
      missed: 'once',
      expireInSeconds: PROJECTS_AUTOMATION_OVERDUE_EXPIRE_SECONDS,
    });
    await boss.work<ProjectsPortalZnsDeliverJob>(
      QUEUES.projectsPortalZnsDeliver,
      { batchSize: 1 },
      async ([job]) => {
        if (!job) return;
        await runProjectsPortalZnsDeliverJob(
          {
            runtime: deps.runtime,
            broker: deps.channels?.broker,
            publisher: deps.channels?.publishers?.zalo_oa,
          },
          job.data,
        );
      },
    );
    await boss.work<ProjectsAutomationWebhookJob>(
      QUEUES.projectsAutomationWebhook,
      { batchSize: 1 },
      async ([job]) => {
        if (!job) return;
        await runProjectsAutomationWebhookJob({}, job.data);
      },
    );
  } else {
    await dropCron(QUEUES.projectsAutomationOverdue);
  }

  // Meeting platform recordings (meetings integrations C1, #3173): a sweep every minute hands over the recordings a member chose to import, lists each due connection's finished recordings as suggestions and
  // expires what was not claimed (meetings-import-sweep.ts); one job per recording downloads it to staging (meetings-import.ts). Nothing is downloaded before the member's click. Needs the credential
  // key (a token can only be opened with it) and at least one platform adapter.
  const meetingPlatforms = deps.channels?.meetingPlatforms;
  const meetingsInstalled = deps.runtime.installed('meetings');
  if ((meetingsInstalled || sign) && meetingPlatforms && Object.keys(meetingPlatforms).length > 0 && wakeBroker && wakeBroker.id !== 'none') {
    // The renewal of a token that is about to expire (issue #3878): a command that closes over this worker's broker and adapters, so only this runtime registers it.
    deps.runtime.register({ commands: [meetingPlatformRefreshCommand({ broker: wakeBroker, adapters: meetingPlatforms })] });
    const importDeps = { runtime: deps.runtime, broker: wakeBroker, store: deps.store, adapters: meetingPlatforms, extractor: deps.meetingsImportExtractor ?? null, mediaInputBytes: deps.meetingsImportMediaInputBytes };
    await boss.work<MeetingsImportJob | SignDriveImportJob>(QUEUES.meetingsImport, { batchSize: 1, localConcurrency: MEETINGS_IMPORT_CONCURRENCY, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      if (isSignDriveImportJob(job.data)) {
        const done = await runSignDriveImportJob(
          { runtime: deps.runtime, broker: wakeBroker, store: deps.store, extract: deps.extract, adapters: meetingPlatforms },
          job.data,
          job.retryCount ?? 0,
          job.signal,
        );
        if (done.status !== 'skipped_app_off') {
          console.log(`[sign-drive-import] ${job.data.jobId.slice(0, 8)}: ${done.status}`);
        }
        return;
      }
      if (!meetingsInstalled) return;
      // Every call of an import is a kernel command, which no gate refuses: an org whose Meetings is off (ADR-0053) downloads nothing.
      if (!(await deps.runtime.appOn(job.data.orgId, 'meetings', { fresh: true }))) return;
      await runMeetingsImport(importDeps, job.data, { retryCount: job.retryCount, retryLimit: MEETINGS_IMPORT_RETRY_LIMIT, ...(job.signal ? { signal: job.signal } : {}) });
    });
    if (meetingsInstalled) {
      await boss.work(QUEUES.meetingsImportSweep, { batchSize: 1 }, async () => {
        const done = await runMeetingsImportSweep({
          ...importDeps,
          workerDb: deps.workerDb,
          send: (job: MeetingsImportJob) =>
            boss.send(QUEUES.meetingsImport, job, { singletonKey: jobKey(job.orgId, QUEUES.meetingsImport, job.id), retryLimit: MEETINGS_IMPORT_RETRY_LIMIT, retryDelay: 60, retryBackoff: true, expireInSeconds: MEETINGS_IMPORT_EXPIRE_SECONDS }),
        });
        if (done.handedOver + done.expired + done.listed + done.failures + done.skippedRows > 0) {
          console.log(
            `[meetings-import-sweep] handed over ${done.handedOver}, expired ${done.expired}, listed ${done.listed}, failures ${done.failures}, skippedRows ${done.skippedRows}`,
            ...(done.skippedRows > 0 ? [done.skippedCodes] : []),
          );
        }
      });
      await boss.schedule(QUEUES.meetingsImportSweep, MEETINGS_IMPORT_SWEEP_CRON, null, { tz: MEMBER_VY_SWEEP_TZ, missed: 'once', expireInSeconds: MEETINGS_IMPORT_SWEEP_EXPIRE_SECONDS });
    } else {
      await dropCron(QUEUES.meetingsImportSweep);
    }
  } else {
    await dropCron(QUEUES.meetingsImportSweep);
  }

  // Bank feeds (ADR-0039, #2044): a connection's sync, queued by the relay above and, once a day, for every active
  // bank feed connection of an active org. The adapters are the deployment's; with none on, the sweep queues nothing.
  // The offline sandbox (reaches nothing) and the real adapters (each reaches its own provider's hosts, #2045) are two fields, so each is classified for what it can reach.
  const bankFeeds = { ...deps.channels?.bankFeeds, ...deps.channels?.bankFeedHosted };
  const bankFeedBroker = deps.channels?.broker;
  if (finance && bankFeedBroker && Object.keys(bankFeeds).length > 0) {
    await boss.work<BankFeedSyncJob | { sweep: true }>(QUEUES.bankFeedSync, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      if ('sweep' in job.data) {
        // Notices of a hook that waited more than ten minutes (a worker that was away) go first, whatever they hold (#4203).
        const swept = await sweepBankFeedHookNotices(deps.workerDb);
        if (swept > 0) console.log(`[bank-feed-hook] swept ${swept} old notice(s)`);
        const sweptCollection = await sweepPaymentCollectionHookNotices(deps.workerDb);
        if (sweptCollection > 0) console.log(`[payment-collection-hook] swept ${sweptCollection} old notice(s)`);
        // Every active bank feed, a page of connections at a time by key.
        let after: { orgId: string; connectionId: string } | null = null;
        for (;;) {
          const page = await bankFeedsDue(deps.workerDb, after);
          for (const row of page.filter((r) => Object.hasOwn(bankFeeds, r.provider))) {
            await boss.send(QUEUES.bankFeedSync, { orgId: row.orgId, connectionId: row.connectionId } satisfies BankFeedSyncJob, {
              singletonKey: jobKey(row.orgId, QUEUES.bankFeedSync, row.connectionId),
              retryLimit: BANK_FEED_SYNC_RETRY_LIMIT,
              retryDelay: 30,
              retryBackoff: true,
            });
          }
          const last = page.at(-1);
          if (!last || page.length < BANK_FEEDS_DUE_PAGE) break;
          after = { orgId: last.orgId, connectionId: last.connectionId };
        }
        return;
      }
      const done = await runBankFeedSync({ runtime: deps.runtime, broker: bankFeedBroker, providers: bankFeeds }, job.data);
      console.log(`[bank-feed] ${job.data.connectionId}: ${done.accounts} account(s), ${done.pages} page(s), ${done.stored} line(s) stored`);
    });
    await boss.schedule(QUEUES.bankFeedSync, BANK_FEED_SYNC_CRON, { sweep: true }, { tz: RETENTION_TZ, missed: 'once' });
  } else {
    await dropCron(QUEUES.bankFeedSync);
  }

  // Supplier batch payout ("Chi ho") dispatch and status reconciliation (Wave 26-1, #12946).
  const disbursementSandbox = deps.channels?.paymentDisbursementSandbox;
  const disbursementHosted = deps.channels?.paymentDisbursement;
  const disbursementBroker = deps.channels?.broker;
  const disbursementProviders: Record<string, PaymentDisbursementProvider> = {
    ...(disbursementSandbox ? { [disbursementSandbox.id]: disbursementSandbox } : {}),
    ...(disbursementHosted ? { [disbursementHosted.id]: disbursementHosted } : {}),
  };
  if (finance && disbursementBroker && Object.keys(disbursementProviders).length > 0) {
    const disbursementDeps: DisbursementWorkerDeps = {
      workerDb: deps.workerDb,
      runtime: deps.runtime,
      broker: disbursementBroker,
      providers: disbursementProviders,
    };

    await boss.work<{ orgId: string; batchId: string }>(
      QUEUES.financeDisbursementDispatch,
      { batchSize: 1 },
      async ([job]) => {
        if (!job) return;
        await runDisbursementDispatch(disbursementDeps, job.data);
      },
    );

    await boss.work<{ sweep?: true; orgId?: string; batchId?: string }>(
      QUEUES.financeDisbursementReconcile,
      { batchSize: 1 },
      async ([job]) => {
        if (!job) return;
        if (job.data.orgId && job.data.batchId) {
          await runDisbursementDispatch(disbursementDeps, { orgId: job.data.orgId, batchId: job.data.batchId });
          return;
        }
        // 1. Transactionally claim and verify parked webhook notices (1 notice per trx; rollback preserves notice on transient error).
        const { hadError: hookError } = await relayDisbursementHookNotices(disbursementDeps);

        // 2. Recover stale submitting items (>2 minutes) -> ambiguous via Runtime.execute() without blind re-posting.
        const { rows: staleOrgs } = await sql<{ org_id: string }>`
          SELECT org_id FROM ludy_finance.disbursement_stale_submitting_orgs(50)
        `.execute(deps.workerDb);
        for (const row of staleOrgs) {
          await deps.runtime.execute(
            'finance.disbursement.sweep_stale_submitting',
            {},
            { actor: DISBURSEMENT_SYSTEM, orgId: row.org_id },
          );
        }

        // 3. Fairly poll in-flight submitted/ambiguous items and retry voucher proposal creation for succeeded items missing voucher_proposal_id.
        const { stillInFlight } = await pollDisbursementInFlightItems(disbursementDeps, 50);

        // 4. Re-enqueue ready queued batches onto financeDisbursementReconcile (already in OTHER_SENDS) so deferred batches dispatch cleanly.
        const { hadError: queuedSweepError } = await enqueueDueQueuedDisbursementBatches(
          deps.workerDb,
          (data, opts) => boss.send(QUEUES.financeDisbursementReconcile, data, opts),
          50,
          disbursementProviders,
        );
        if (stillInFlight || hookError || queuedSweepError) {
          await boss.send(
            QUEUES.financeDisbursementReconcile,
            { sweep: true },
            { singletonKey: systemJobKey(QUEUES.financeDisbursementReconcile, 'backoff'), startAfter: 60 },
          );
        }
      },
    );
    await boss.schedule(QUEUES.financeDisbursementReconcile, '*/5 * * * *', { sweep: true }, { tz: RETENTION_TZ, missed: 'once' });
  } else {
    await dropCron(QUEUES.financeDisbursementReconcile);
  }

  // Live payment collection outbound dispatch (Wave 25-1, #12908, ADR-0025): strictly worker-only credential
  // opening for Tingee createLink, createVirtualAccount, and closeVirtualAccount.
  const paymentCollectionHosted = deps.channels?.paymentCollectionHosted;
  if (finance && bankFeedBroker && paymentCollectionHosted && Object.keys(paymentCollectionHosted).length > 0) {
    await boss.work<PaymentCollectionDispatchJob>(
      QUEUES.paymentCollectionDispatch,
      { batchSize: 1, includeMetadata: true },
      async ([job]) => {
        if (!job) return;
        const isFinalAttempt = (job.retryCount ?? 0) >= PAYMENT_COLLECTION_DISPATCH_RETRY_LIMIT;
        await runPaymentCollectionDispatch(
          { runtime: deps.runtime, broker: bankFeedBroker, providers: paymentCollectionHosted },
          job.data,
          { isFinalAttempt },
        );
      },
    );
  }

  // E-invoices (ADR-0044, #2502): a draft a person's approved issue moved to `submitting`, queued by the relay below, and, every minute, every draft whose time to ask
  // the provider has come (or whose signed XML is still to store). The adapters are the deployment's; with none on, nothing is queued and nothing is sent.
  const einvoiceProviders = deps.channels?.einvoiceProviders;
  const einvoiceBroker = deps.channels?.broker;
  if (finance && einvoiceProviders && einvoiceBroker && Object.keys(einvoiceProviders).length > 0) {
    await boss.work<EInvoiceIssueJob | { sweep: true }>(QUEUES.einvoiceIssue, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      if ('sweep' in job.data) {
        let after: { orgId: string; draftId: string } | null = null;
        for (;;) {
          const page = await einvoiceDue(deps.workerDb, after);
          for (const row of page) {
            await boss.send(QUEUES.einvoiceIssue, { orgId: row.orgId, draftId: row.draftId } satisfies EInvoiceIssueJob, {
              singletonKey: jobKey(row.orgId, QUEUES.einvoiceIssue, row.draftId),
              retryLimit: EINVOICE_ISSUE_RETRY_LIMIT,
              retryDelay: 30,
              retryBackoff: true,
            });
          }
          const last = page.at(-1);
          if (!last || page.length < EINVOICE_DUE_PAGE) break;
          after = { orgId: last.orgId, draftId: last.draftId };
        }
        return;
      }
      const done = await runEInvoiceIssue({ runtime: deps.runtime, broker: einvoiceBroker, store: deps.store, providers: einvoiceProviders }, job.data);
      console.log(`[einvoice] draft ${job.data.draftId.slice(0, 8)}: ${done.action}, ${done.state}`);
    });
    await boss.schedule(QUEUES.einvoiceIssue, EINVOICE_SWEEP_CRON, { sweep: true }, { tz: RETENTION_TZ, missed: 'once' });
  } else {
    await dropCron(QUEUES.einvoiceIssue);
  }

  // Marketplaces (ADR-0045 point 7, #2519): a connection's pull of orders, queued by the relay below when an owner or admin asks and, every fifteen minutes, for every active connection of an
  // active org. The adapters are the deployment's; with none on, nothing is queued and nothing is asked. A pull only stages a file for a member; it confirms nothing.
  const marketplaceProviders = deps.channels?.marketplaceProviders;
  const hasMarketplaceProviders = Boolean(marketplaceProviders && Object.keys(marketplaceProviders).length > 0);
  const marketplaceBroker = deps.channels?.broker;
  if (finance && marketplaceBroker) {
    await boss.work<MarketplacePollJob | PosJob | { sweep: true }>(QUEUES.marketplacePoll, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      // Read-only Vietnamese SME POS connection test / 1-month sync preview (Wave 40-2, Refs #13957).
      // Handled before marketplace checks so POS works even on deployments with zero marketplace adapters configured.
      const posParsed = zPosJob.safeParse(job.data);
      if (posParsed.success) {
        const posDeps = {
          runtime: deps.runtime,
          broker: marketplaceBroker,
          store: deps.store,
          ...(deps.channels?.posConnectorOptions ? { connectorOptions: deps.channels.posConnectorOptions } : {}),
        };
        if (posParsed.data.kind === 'pos_test') {
          const tested = await runPosConnectionTest(posDeps, posParsed.data);
          console.log(`[pos] test ${posParsed.data.connectionId.slice(0, 8)}: ${tested.state}`);
          return;
        }
        const synced = await runPosConnectionSync(posDeps, posParsed.data);
        console.log(`[pos] sync ${posParsed.data.connectionId.slice(0, 8)}: ${synced.state}${'orderCount' in synced ? `, ${synced.orderCount} order(s)` : ''}`);
        return;
      }
      if (!hasMarketplaceProviders || !marketplaceProviders) {
        throw new Error('marketplace job: no marketplace adapters are configured on this worker');
      }
      // Only the exact scheduled `{ sweep: true }` is the sweep; any other payload (a null, `{ sweep: false }`) is checked below as a poll or a test, and refused when it is neither.
      const isSweep = typeof job.data === 'object' && job.data !== null && Object.keys(job.data).length === 1 && (job.data as { sweep?: unknown }).sweep === true;
      if (isSweep) {
        // Pushes of a hook that waited more than ten minutes (a worker that was away) go first, whatever they hold (#4327).
        // A failure here must not skip the poll sweep below, so it is logged by its class only (never a message: a push is never in a log).
        try {
          const sweptPushes = await sweepMarketplaceHookNotices(deps.workerDb);
          if (sweptPushes > 0) console.log(`[marketplace-push] swept ${sweptPushes} old push(es)`);
        } catch (error) {
          console.log(`[marketplace-push] sweep failed (${error instanceof Error ? error.name : 'unknown'})`);
        }
        let after: { orgId: string; id: string } | null = null;
        for (;;) {
          const page = await marketplacePollDue(deps.workerDb, after);
          for (const row of page) {
            const adapter = row.provider.startsWith('marketplace_') ? row.provider.slice('marketplace_'.length) : '';
            if (!Object.hasOwn(marketplaceProviders, adapter)) continue;
            await boss.send(QUEUES.marketplacePoll, { orgId: row.orgId, connectionId: row.id } satisfies MarketplacePollJob, {
              singletonKey: jobKey(row.orgId, QUEUES.marketplacePoll, row.id),
              retryLimit: MARKETPLACE_POLL_RETRY_LIMIT,
              retryDelay: 30,
              retryBackoff: true,
            });
          }
          const last = page.at(-1);
          if (!last || page.length < MARKETPLACE_POLL_DUE_PAGE) break;
          after = { orgId: last.orgId, id: last.id };
        }
        return;
      }
      // The payload is closed (ids and a known kind): anything else fails the job (it ends in the dead letters, where it is seen), with a fixed message: its content is neither logged nor kept.
      const parsed = zMarketplaceJob.safeParse(job.data);
      if (!parsed.success) throw new Error('marketplace job: the payload is not one this worker knows');
      const marketplaceDeps = { runtime: deps.runtime, broker: marketplaceBroker, store: deps.store, providers: marketplaceProviders };
      // A test only asks the provider's one cheap read and records its state: no page, no file, no cursor.
      if (marketplaceJobKind(parsed.data) === 'test') {
        const tested = await runMarketplaceTest(marketplaceDeps, parsed.data);
        console.log(`[marketplace] test ${parsed.data.connectionId.slice(0, 8)}: ${tested.state}`);
        return;
      }
      // The finish of a seller's authorization: the code is traded for the token pair, which replaces the connection's credential (one command); no page, no file.
      if (marketplaceJobKind(parsed.data) === 'authorize') {
        const authorized = await runMarketplaceAuthorize(marketplaceDeps, parsed.data);
        console.log(`[marketplace] authorize ${parsed.data.connectionId.slice(0, 8)}: ${authorized.state}`);
        return;
      }
      const done = await runMarketplacePoll(marketplaceDeps, parsed.data);
      console.log(`[marketplace] ${parsed.data.connectionId.slice(0, 8)}: ${done.state}${'orders' in done ? `, ${done.orders} order(s)` : ''}`);
    });
  }
  if (finance && hasMarketplaceProviders && marketplaceBroker) {
    await boss.schedule(QUEUES.marketplacePoll, MARKETPLACE_POLL_CRON, { sweep: true }, { tz: RETENTION_TZ, missed: 'once' });
  } else {
    await dropCron(QUEUES.marketplacePoll);
  }

  // MISA AMIS Kế toán (#3854, S2b, #3885): a connection's test, queued by the relay below when an owner or admin asks. It reads a token and the company's information and records a state.
  const misaAmisClient = deps.channels?.misaAmis;
  const misaAspClient = deps.channels?.misaAsp;
  // The test of a MISA ASP connection (#4111, S2 of #4103) runs here too, with the ASP client: the job picks the client of the connection's product, so a product the deployment does not hold is left alone.
  if (finance && (misaAmisClient || misaAspClient) && marketplaceBroker) {
    await boss.work<MisaAmisTestJob>(QUEUES.misaAmisTest, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runMisaAmisTest({ runtime: deps.runtime, broker: marketplaceBroker, client: misaAmisClient ?? null, aspClient: misaAspClient ?? null }, job.data);
      console.log(`[misa-amis] ${job.data.connectionId.slice(0, 8)}: ${done.state}`);
    });
  }

  // MISA AMIS Kế toán (#4112, S3a of #4103) and MISA ASP (#4152): the check of a connection's vouchers against the firm's catalogue, queued by the relay below when an owner or admin asks. It reads catalogue
  // pages in memory with the client of the connection's product and records only what it matched; a product the deployment holds no ClientID for is left alone.
  if (finance && (misaAmisClient || misaAspClient) && marketplaceBroker) {
    await boss.work<MisaAmisMatchJob>(QUEUES.misaAmisMatch, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const matchDeps = { runtime: deps.runtime, broker: marketplaceBroker, client: misaAmisClient ?? null, aspClient: misaAspClient ?? null };
      let done = await runMisaAmisMatch(matchDeps, job.data);
      // A record the request time did not match was dropped: the request was filed again while this run read the catalogue, and the new one has no job of its own (this run holds the key). Run again, a few times at most.
      for (let again = 0; again < MISA_AMIS_MATCH_SUPERSEDED_RUNS && 'superseded' in done && done.superseded; again++) {
        done = await runMisaAmisMatch(matchDeps, job.data);
      }
      console.log(`[misa-amis] match ${job.data.connectionId.slice(0, 8)}: ${done.state}`);
      // Still superseded after the runs above (the request was filed again every time): fail the job so the queue runs it again after its retry delay, instead of leaving the check waiting.
      if ('superseded' in done && done.superseded) throw new Error('misa-amis match: the request was filed again during every run');
    });
  }

  // Browsing the items of a MISA connection's catalogue to pick its default item (#4153): queued by the relay below when an owner or admin asks. It reads the item catalogue in memory with the client of the
  // connection's product and records at most 300 active entries for that member; a product the deployment holds no ClientID for is left alone. The delayed expiry queued with each request empties what is still there.
  if (finance && (misaAmisClient || misaAspClient) && marketplaceBroker) {
    await boss.work<MisaAmisItemLookupJob>(QUEUES.misaAmisItemLookup, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runMisaAmisItemLookup({ runtime: deps.runtime, broker: marketplaceBroker, client: misaAmisClient ?? null, aspClient: misaAspClient ?? null }, job.data);
      console.log(`[misa-amis] items ${job.data.connectionId.slice(0, 8)}: ${done.state}`);
    });
  }
  // The expiry reaches no provider and opens nothing, so it runs wherever the finance module does (a list is emptied even where the connector has since been switched off).
  if (finance) {
    await boss.work<MisaAmisItemLookupJob>(QUEUES.misaAmisItemLookupExpire, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      await runMisaAmisItemLookupExpire({ runtime: deps.runtime }, job.data);
    });
  }

  // The check of a column mapping on a marketplace order report no profile fits (#4036, slice 1c of #3850), queued by the relay below when a member asks. The API cannot reach the extract sandbox: this job reads
  // the file from the blob store, sends it to the sandbox's `marketplace_columns` kind and records the masked sheet and the verdict. Ids only in the job.
  if (finance) {
    await boss.work<MarketplaceColumnsJob>(QUEUES.marketplaceColumns, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const columnsDeps = { runtime: deps.runtime, store: deps.store, extract: deps.extract };
      let done = await runMarketplaceColumns(columnsDeps, job.data);
      // A record the request time did not match was dropped: the request was filed again while this run read the file, and the new one has no job of its own (this run holds the key). Run again, a few times at most.
      for (let again = 0; again < MARKETPLACE_COLUMNS_SUPERSEDED_RUNS && 'superseded' in done && done.superseded; again++) {
        done = await runMarketplaceColumns(columnsDeps, job.data);
      }
      console.log(`[marketplace-columns] ${job.data.fileId.slice(0, 8)}: ${done.state}`);
      if ('superseded' in done && done.superseded) throw new Error('marketplace columns: the request was filed again during every run');
    });
  }

  // MISA AMIS Kế toán (#3854, S3b, #3902): the push of the vouchers a person confirmed, queued by the relay below. One run sends the queued batches and asks MISA for the results of the rows it took; while
  // rows wait for MISA's answer it queues itself again a little later (a separate key, so it may be queued while this run is active; the table's states keep two runs from sending a row twice).
  // The job serves both products (#4113, S4 of #4103); each product's client is handed over only where that product's own push switch is on, so a connection of a product whose push is off is left alone.
  const amisPushClient = deps.channels?.misaAmisPush ? (misaAmisClient ?? null) : null;
  const aspPushClient = deps.channels?.misaAspPush ? (misaAspClient ?? null) : null;
  if (finance && marketplaceBroker && (amisPushClient || aspPushClient)) {
    await boss.work<MisaAmisPushJob>(QUEUES.misaAmisPush, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runMisaAmisPush({ runtime: deps.runtime, broker: marketplaceBroker, client: amisPushClient, aspClient: aspPushClient }, job.data);
      // The follow-up has a key of its own round: a send under the key of a queued or ACTIVE job is dropped by the exclusive queue.
      const again = pushFollowUp(job.data, done);
      if (again) {
        await boss.send(QUEUES.misaAmisPush, again.data satisfies MisaAmisPushJob, {
          singletonKey: jobKey(job.data.orgId, QUEUES.misaAmisPush, again.keyTail),
          startAfter: again.startAfterSeconds,
          retryLimit: MISA_AMIS_PUSH_RETRY_LIMIT,
          retryDelay: 30,
          retryBackoff: true,
        });
      } else {
        const gaveUp = pushGiveUp(job.data, done);
        if (gaveUp) console.warn(gaveUp);
      }
    });
  }

  // Marketplace stock write-back (#7360, #7361, Build 14e-1/14e-2, Refs #2525): commit-before-send stock push job using dedicated write-only writers.
  // Drains >100-item batches across bounded rounds (up to MAX_STOCK_PUSH_ROUNDS * 100 = 500 items, matching MAX_LISTINGS_PER_BATCH) without extra out-of-relay sends.
  const marketplaceStockWriters = deps.channels?.marketplaceStockWriters;
  if (finance && marketplaceBroker && marketplaceStockWriters && Object.keys(marketplaceStockWriters).length > 0) {
    await boss.work<MarketplaceStockPushJob>(QUEUES.marketplaceStockPush, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const startRound = typeof job.data.round === 'number' && Number.isInteger(job.data.round) && job.data.round >= 1 ? job.data.round : 1;
      for (let round = startRound; round <= MAX_STOCK_PUSH_ROUNDS; round++) {
        const outcome = await runMarketplaceStockPush(
          { runtime: deps.runtime, broker: marketplaceBroker, writers: marketplaceStockWriters },
          { ...job.data, round },
        );
        if (!outcome.hasMore) break;
      }
    });
  }

  // Ads (ADR-0040, #2217): an ad account's sync, queued by the relay below when an account is linked or a refresh is asked
  // for, and every hour for every active ad account of an active org. The adapters are the deployment's; with none on,
  // the sweep queues nothing.
  const adPlatforms = deps.channels?.adPlatforms;
  const adsBroker = deps.channels?.broker;
  if (ads && adPlatforms && adsBroker && Object.keys(adPlatforms).length > 0) {
    await boss.work<AdsSyncJob | { sweep: true }>(QUEUES.adsSync, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      if ('sweep' in job.data) {
        // Every active ad account, a page of connections at a time by key.
        let after: { orgId: string; connectionId: string } | null = null;
        // The orgs with an ad account, once each, for the automatic Boost rules below.
        const boostOrgs = new Set<string>();
        for (;;) {
          const page = await adsDue(deps.workerDb, after);
          for (const row of page.filter((r) => Object.hasOwn(adPlatforms, r.provider))) {
            boostOrgs.add(row.orgId);
            await boss.send(QUEUES.adsSync, { orgId: row.orgId, connectionId: row.connectionId } satisfies AdsSyncJob, {
              singletonKey: jobKey(row.orgId, QUEUES.adsSync, row.connectionId),
              retryLimit: ADS_SYNC_RETRY_LIMIT,
              retryDelay: 30,
              retryBackoff: true,
            });
          }
          const last = page.at(-1);
          if (!last || page.length < ADS_DUE_PAGE) break;
          after = { orgId: last.orgId, connectionId: last.connectionId };
        }
        // The automatic Boost rules (#6539, #6832): queue one stately job per eligible org so a slow org never delays the rest and one org's failure never stops the others.
        await enqueueAdsAutoboostOrgs(boss, boostOrgs);
        // Uy Autopilot stop-loss and lower-first rebalance (#13209, Wave K4): queue one stately job per eligible org.
        await enqueueAdsAutopilotOrgs(boss, boostOrgs);
        // The runs older than 90 days.
        const pruned = await pruneAdsRuns(deps.workerDb, new Date());
        if (pruned > 0) console.log(`[ads] pruned ${pruned} old sync run(s)`);
        return;
      }
      // The figures of the account, then what the platform says of the objects of its launches (#3301). The second never fails the first or the job: it records its own failures.
      try {
        const done = await runAdsSync({ runtime: deps.runtime, broker: adsBroker, platforms: adPlatforms }, job.data);
        console.log(`[ads] ${job.data.connectionId}: ${done.slices} slice(s), ${done.rows} row(s) stored`);
      } finally {
        const adStateReaders = deps.channels?.adStateReaders;
        if (adStateReaders && Object.keys(adStateReaders).length > 0) {
          const states = await runAdsStateSync({ runtime: deps.runtime, broker: adsBroker, readers: adStateReaders }, job.data).catch(() => null);
          if (states && states.launches > 0) console.log(`[ads-state] ${job.data.connectionId}: ${states.launches} launch(es) read, ${states.changed} object(s) changed, ${states.failed} failed read(s), ${states.ended}`);
        }
      }
    });
    await boss.schedule(QUEUES.adsSync, ADS_SYNC_CRON, { sweep: true }, { tz: RETENTION_TZ, missed: 'once' });
  } else {
    await dropCron(QUEUES.adsSync);
  }

  // Automatic Boost per-org sweep (#6539, #6832): each eligible org runs in its own stately job (at most 50 rules, 10 posts per rule) so a slow or failing org never delays or blocks the others.
  if (ads) {
    await boss.work<AdsAutoboostJob>(QUEUES.adsAutoboost, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      try {
        const boosted = await runAdsAutoboostForOrg({ runtime: deps.runtime }, job.data.orgId);
        if (boosted.rules > 0 || boosted.asked > 0) {
          console.log(
            `[ads-autoboost] ${job.data.orgId}: ${boosted.rules} rule(s), ${boosted.offered} post(s) offered, ${boosted.launched} launched, ${boosted.waiting} waiting for a person, ${boosted.skipped} skipped, ${boosted.failed} refused, ${boosted.asked} Inbox item(s) filed`,
          );
        }
      } catch (error) {
        console.warn(`[ads-autoboost] ${job.data.orgId}: the run failed (${error instanceof Error ? error.name : 'error'}); pg-boss will retry`);
        throw error;
      }
    });

    // Uy Autopilot per-org sweep (#13209, Wave K4): deterministic stop-loss, lower-first rebalance, and optional metered Uy Vietnamese commentary.
    await boss.work<AdsAutopilotJob>(QUEUES.adsAutopilot, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      try {
        const res = await runAdsAutopilotForOrg(
          {
            runtime: deps.runtime,
            noteWriter: deps.adsAutopilotNoteWriter ?? null,
            meter: deps.adsAutopilotNoteWriter ? aiMeter : null,
          },
          job.data.orgId,
        );
        if (!res.skipped && (res.actionsCreated > 0 || res.actionsReconciled > 0 || res.policiesExpired > 0)) {
          console.log(
            `[ads-autopilot] ${job.data.orgId}: ${res.policiesEvaluated} policy(s) evaluated, ${res.policiesExpired} expired, ${res.actionsCreated} action(s) created, ${res.actionsReconciled} reconciled, ${res.queuedChanges} manage change(s) queued, ${res.notesAttached} note(s) attached`,
          );
        }
      } catch (error) {
        console.warn(`[ads-autopilot] ${job.data.orgId}: the run failed (${error instanceof Error ? error.name : 'error'}); pg-boss will retry`);
        throw error;
      }
    });
  }

  // Email sender domains (email plan 3.4, #540): the sweep that reads the DNS records of the domains that are due and records what it found. Without the
  // deployment's DNS reader (deps.mail.dns) nothing is claimed and the domains wait.
  const emailDns = deps.mail?.dns;
  if (email && emailDns) {
    await boss.work(QUEUES.emailDomainCheck, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runEmailDomainChecks({ runtime: deps.runtime, workerDb: deps.workerDb, dns: emailDns });
      if (done.checked > 0 || done.failed > 0) console.log(`[email] ${done.checked} domain(s) checked, ${done.failed} failed`);
    });
    await boss.schedule(QUEUES.emailDomainCheck, EMAIL_DOMAIN_CHECK_CRON, {}, { tz: RETENTION_TZ, missed: 'once' });
  } else {
    await dropCron(QUEUES.emailDomainCheck);
  }

  // Ludy Mail hosted custom domains (Phase 2 Slice 5b, #13551): verifies MX/SPF/DKIM/DMARC records via resolver lookups only.
  const mailRecordDns = emailDns && 'readMx' in emailDns ? emailDns : null;
  if (ludyMail && mailRecordDns) {
    await boss.work(QUEUES.mailDomainCheck, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runMailDomainChecks({ runtime: deps.runtime, workerDb: deps.workerDb, dns: mailRecordDns });
      if (done.checked > 0 || done.failed > 0) console.log(`[mail] ${done.checked} hosted domain(s) checked, ${done.failed} failed`);
    });
    await boss.schedule(QUEUES.mailDomainCheck, MAIL_DOMAIN_CHECK_CRON, {}, { tz: RETENTION_TZ, missed: 'once' });
  } else {
    await dropCron(QUEUES.mailDomainCheck);
  }

  // Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071): incremental mailbox sync, crash-safe outbound send, and member-removal credential revocation.
  const mailProviders = deps.channels?.mailProviders;
  const sentCopyScheduler = ludyMail && mailProviders ? createSentCopyScheduler() : null;
  if (ludyMail && mailProviders) {
    await boss.work<MailSyncJob>(QUEUES.mailSync, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      await runMailSyncJob(
        {
          workerDb: deps.workerDb,
          runtime: deps.runtime,
          store: deps.store,
          extract: deps.extract,
          broker: deps.channels?.broker ?? null,
          mailProviders,
        },
        job.data,
      );
    });
    await boss.schedule(QUEUES.mailSync, '*/5 * * * *', { sweep: true }, { tz: RETENTION_TZ, missed: 'once' });
    await boss.work<MailSendJob>(
      QUEUES.mailSend,
      { batchSize: 1, localConcurrency: MAIL_SEND_CONCURRENCY, includeMetadata: true },
      async ([job]) => {
        if (!job) return;
        await runMailSendJob(
          {
            runtime: deps.runtime,
            store: deps.store,
            broker: deps.channels?.broker ?? null,
            mailProviders,
            ...(sentCopyScheduler ? { scheduleSentCopy: sentCopyScheduler.schedule } : {}),
          },
          job.data,
        );
      },
    );
  } else {
    await dropCron(QUEUES.mailSync);
  }
  if (ludyMail) {
    await boss.work<MailRevokeJob>(QUEUES.mailRevoke, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      await runMailRevokeJob({ runtime: deps.runtime }, job.data);
    });
    await boss.work<MailHostedRevokeJob>(QUEUES.mailHostedRevoke, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      await runMailHostedRevokeJob(
        {
          runtime: deps.runtime,
          workerDb: deps.workerDb,
          provisioning: deps.channels?.mailProvisioning,
        },
        job.data,
      );
    });
    await boss.work<MailAiTriageJob>(QUEUES.mailAiTriage, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const outcome = await runMailAiTriageJob(
        {
          runtime: deps.runtime,
          triageWriter: deps.vyRoutineWriter?.triageMail ?? null,
          price: deps.aiPrice ? { inputPerMTok: deps.aiPrice.inputPerMTok, outputPerMTok: deps.aiPrice.outputPerMTok } : undefined,
          defaultMonthlyBudget: defaultAiBudget,
          billingSnapshot: deps.aiPrice?.billingSnapshot,
        },
        job.data,
      );
      if (outcome.status === 'deferred') {
        throw new Error(`MAIL_AI_TRIAGE_DEFERRED:${outcome.reason ?? 'VY_RUN_BUSY'}`);
      }
    });
  }

  // The revoke at the platform of a closed ads connection's token (#2296, W2-1): a sweep with no data, every minute, whether or not a platform is
  // configured: with no revoker or no credential key the copies wait (nothing is recorded, so a configuration fix restores the revoke) and the seventh day ends them.
  if (ads) {
    await boss.work(QUEUES.adsRevoke, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runAdsRevoke({ runtime: deps.runtime, workerDb: deps.workerDb, broker: deps.channels?.broker, revokers: deps.channels?.adRevokers ?? {} });
      if (done.expired + done.closed + done.tried > 0) console.log(`[ads-revoke] ${done.tried} tried, ${done.done} done, ${done.closed} closed (member left), ${done.expired} past their age`);
    });
    // retryLimit 0: the policy retries (backoff in the database, each try counted when the copy is opened), never the queue.
    await boss.schedule(QUEUES.adsRevoke, ADS_REVOKE_CRON, null, { tz: RETENTION_TZ, missed: 'once', retryLimit: 0 });
  } else {
    await dropCron(QUEUES.adsRevoke);
  }

  // The launch of an approved campaign at the ad platform (#2296, W2-3): ids only in the job (the org and the launch), queued by the relay below when the approval
  // wrote ads.launch.queued, and again by a sweep every ten minutes for a launch whose event or job was lost (ludy_ads.launch_requeue writes the same event for
  // the providers this worker has a writer for; the job's begin decides what is due). The writers are the deployment's: the sandbox's offline one, and Meta's
  // only where ADS_LIVE_LAUNCH is on; a provider without one has its launches left queued, untouched. Every object the job creates is paused.
  const adWriters = deps.channels?.adWriters;
  if (ads && adWriters && adsBroker && Object.keys(adWriters).length > 0) {
    await boss.work<AdsLaunchJob | { sweep: true }>(QUEUES.adsLaunch, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      if ('sweep' in job.data) {
        const { rows } = await sql<{ n: number }>`SELECT ludy_ads.launch_requeue(${Object.keys(adWriters)}::text[], 200) AS n`.execute(deps.workerDb);
        if ((rows[0]?.n ?? 0) > 0) console.log(`[ads-launch] ${rows[0]?.n} waiting launch(es) queued again`);
        return;
      }
      const done = await runAdsLaunch({ runtime: deps.runtime, broker: adsBroker, writers: adWriters, store: deps.store }, job.data);
      console.log(`[ads-launch] ${job.data.launchId}: ${done.steps} call(s), ${done.ended}`);
    });
    await boss.schedule(QUEUES.adsLaunch, ADS_LAUNCH_SWEEP_CRON, { sweep: true }, { tz: RETENTION_TZ, missed: 'once', retryLimit: 0 });
  } else {
    await dropCron(QUEUES.adsLaunch);
  }

  // The pause of what a stopped launch made at the platform (#2296, W2-4a): ids only in the job (the org and the launch), queued by the relay below when a stop wrote
  // ads.pause.queued, and again by a sweep every five minutes for a stopped launch whose event or job was lost or whose next run is due (ludy_ads.wind_down_requeue writes
  // the same event; the job's begin decides what is due). The job finds the objects that carry the launch's tag and sets them PAUSED with the credential of the write
  // connection, and nothing else; a connection that a switch-off closed is paused by the revoke sweep with the sealed copy of its token, before it revokes.
  const adPausers = deps.channels?.adPausers;
  if (ads && adPausers && adsBroker && Object.keys(adPausers).length > 0) {
    await boss.work<AdsPauseJob | { sweep: true }>(QUEUES.adsPause, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      if ('sweep' in job.data) {
        const { rows } = await sql<{ n: number }>`SELECT ludy_ads.wind_down_requeue(200) AS n`.execute(deps.workerDb);
        if ((rows[0]?.n ?? 0) > 0) console.log(`[ads-pause] ${rows[0]?.n} stopped launch(es) queued again`);
        return;
      }
      const done = await runAdsPause({ runtime: deps.runtime, broker: adsBroker, pausers: adPausers }, job.data);
      console.log(`[ads-pause] ${job.data.launchId}: ${done.ended}`);
    });
    await boss.schedule(QUEUES.adsPause, ADS_PAUSE_SWEEP_CRON, { sweep: true }, { tz: RETENTION_TZ, missed: 'once', retryLimit: 0 });
  } else {
    await dropCron(QUEUES.adsPause);
  }

  // The activation of an approved launch at the ad platform (#2296, W2-4b): ids only in the job (the org and the launch), queued by the relay below when the launch job left a
  // launch's objects created and paused (ads.activate.queued), and again by a sweep every ten minutes for a launch whose flight has begun and whose event or job was lost
  // (ludy_ads.activate_requeue writes the same event for the providers this worker has an activator for; the job's begin decides what is due, and re-checks the stop
  // conditions, the plan and the caps before every call). The job switches the launch's own objects on with the credential of the write connection, and nothing else.
  const adActivators = deps.channels?.adActivators;
  if (ads && adActivators && adsBroker && Object.keys(adActivators).length > 0) {
    await boss.work<AdsActivateJob | { sweep: true }>(QUEUES.adsActivate, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      if ('sweep' in job.data) {
        const { rows } = await sql<{ n: number }>`SELECT ludy_ads.activate_requeue(${Object.keys(adActivators)}::text[], 200) AS n`.execute(deps.workerDb);
        if ((rows[0]?.n ?? 0) > 0) console.log(`[ads-activate] ${rows[0]?.n} waiting launch(es) queued again`);
        return;
      }
      const done = await runAdsActivate({ runtime: deps.runtime, broker: adsBroker, activators: adActivators }, job.data);
      console.log(`[ads-activate] ${job.data.launchId}: ${done.steps} call(s), ${done.ended}`);
    });
    await boss.schedule(QUEUES.adsActivate, ADS_ACTIVATE_SWEEP_CRON, { sweep: true }, { tz: RETENTION_TZ, missed: 'once', retryLimit: 0 });
  } else {
    await dropCron(QUEUES.adsActivate);
  }

  // The management of a live launch at the ad platform (#3835, W4): ids only in the job (the org and the change), queued by the relay below when a person's change is written
  // (ads.manage.queued), and again by a sweep every ten minutes for a change whose event or job was lost (ludy_ads.manage_requeue writes the same event for the providers this
  // worker has a manager for; the job's begin decides what is due, and re-checks the stop conditions and the caps before the call). The job makes the one platform call the
  // change stands for with the credential of the write connection, and nothing else.
  const adManagers = deps.channels?.adManagers;
  if (ads && adManagers && adsBroker && Object.keys(adManagers).length > 0) {
    await boss.work<AdsManageJob | { sweep: true }>(QUEUES.adsManage, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      if ('sweep' in job.data) {
        const { rows } = await sql<{ n: number }>`SELECT ludy_ads.manage_requeue(${Object.keys(adManagers)}::text[], 200) AS n`.execute(deps.workerDb);
        if ((rows[0]?.n ?? 0) > 0) console.log(`[ads-manage] ${rows[0]?.n} waiting change(s) queued again`);
        // A change that ended unclear is settled by reading its object (#3898): the pick names the ones due (a call old enough, nothing newer of the family, an active write connection
        // of a provider this worker has a manager for), ids only, and each is its own job that reads and calls nothing. A read that cannot be made leaves it unclear and it comes round again.
        const due = await sql<{ org_id: string; change_id: string }>`SELECT org_id, change_id FROM ludy_ads.manage_unclear_pick(${Object.keys(adManagers)}::text[], 50)`.execute(deps.workerDb);
        for (const pick of due.rows) {
          await boss.send(QUEUES.adsManage, { orgId: pick.org_id, changeId: pick.change_id, settle: true } satisfies AdsManageJob, {
            singletonKey: jobKey(pick.org_id, QUEUES.adsManage, `settle:${pick.change_id}`),
            retryLimit: 1,
            retryDelay: 60,
          });
        }
        if (due.rows.length > 0) console.log(`[ads-manage] ${due.rows.length} unclear change(s) queued to be read`);
        return;
      }
      const done = await runAdsManage({ runtime: deps.runtime, broker: adsBroker, managers: adManagers }, job.data);
      console.log(`[ads-manage] ${job.data.changeId}: ${done.steps} call(s), ${done.ended}`);
    });
    await boss.schedule(QUEUES.adsManage, ADS_MANAGE_SWEEP_CRON, { sweep: true }, { tz: RETENTION_TZ, missed: 'once', retryLimit: 0 });
  } else {
    await dropCron(QUEUES.adsManage);
  }

  // Conversations (#2303): a reply or a hide of the conversation core, queued by the relay below. The channel adapters are the
  // deployment's; the offline sandbox's reach nothing.
  const conversationPublishers = deps.channels?.publishers;
  const conversationBroker = deps.channels?.broker;
  // A Telegram Business connection Ludy missed is read back from Telegram (#3224), only where this deployment has the Telegram adapter and the broker that opens its
  // token. One value for the process, so its window of asked ids lasts across passes.
  const businessLookup =
    conversationPublishers && conversationBroker
      ? { broker: conversationBroker, adapter: (provider: string) => (Object.hasOwn(conversationPublishers, provider) ? conversationPublishers[provider]?.conversations : undefined) }
      : undefined;
  let stopped = false;
  let pushingNative = false;
  let nativePushFull = false;
  const nativePushOrgs = new Set<string>();
  const nativePushSweep = async (orgId?: string) => {
    if (stopped) return;
    if (orgId) nativePushOrgs.add(orgId);
    else nativePushFull = true;
    if (pushingNative) return;
    pushingNative = true;
    try {
      while (!stopped && (nativePushFull || nativePushOrgs.size > 0)) {
        if (nativePushFull) {
          nativePushFull = false;
          nativePushOrgs.clear();
          await relayBatch(deps.workerDb, boss, async (trx) => [(onBatch) => enqueueNativePushes(onBatch, trx)]);
          continue;
        }
        const nextOrg = nativePushOrgs.values().next().value;
        if (!nextOrg) break;
        nativePushOrgs.delete(nextOrg);
        await relayBatch(deps.workerDb, boss, async (trx) => [(onBatch) => enqueueNativePushes(onBatch, trx, undefined, nextOrg)]);
      }
    } catch (error) {
      console.warn('[native-push] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      pushingNative = false;
    }
  };

  if (conversationPublishers && conversationBroker) {
    // Zalo OA follower broadcast delivery (#8182): re-checks enabled, monthly VND cap, cooldown, and live audience under
    // lock in kernel.zalo.broadcast_send_begin right before calling channels.publishers.zalo_oa. Never retried blindly (retryLimit: 0).
    await boss.work<{ orgId: string; broadcastId: string }>(QUEUES.zaloBroadcastSend, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const { orgId, broadcastId } = job.data;
      const actor = { type: 'system' as const, component: 'kernel.zalo.broadcast' };
      const begin = await deps.runtime.execute<ZaloBroadcastBeginResult>('kernel.zalo.broadcast_send_begin', { broadcastId }, { actor, orgId });
      if (!begin.proceed) return;
      const publisher = conversationPublishers.zalo_oa;
      if (!publisher?.sendBroadcast) {
        await deps.runtime.execute(
          'kernel.zalo.broadcast_send_settle',
          { broadcastId, status: 'failed', sentCount: 0, failedCount: begin.audienceCount, errorCode: 'ZALO_BROADCAST_NOT_CONFIGURED' },
          { actor, orgId },
        );
        return;
      }
      let secret: string;
      try {
        const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: begin.channelConnectionId }, { actor, orgId });
        secret = conversationBroker.open(
          { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
          { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
        );
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'ZALO_CREDENTIAL_ERROR';
        await deps.runtime.execute(
          'kernel.zalo.broadcast_send_settle',
          { broadcastId, status: 'failed', sentCount: 0, failedCount: begin.audienceCount, errorCode: code.slice(0, 64) },
          { actor, orgId },
        );
        return;
      }
      const mediaRef = begin.mediaFile
        ? { key: begin.mediaFile.storageKey, generation: begin.mediaFile.generation, sha256: begin.mediaFile.sha256 }
        : null;
      const presignBroadcastImage = async (): Promise<string | null> => {
        if (!begin.mediaFile || !mediaRef) return null;
        if (!deps.store.fetchUrls) return null;
        return deps.store.fetchUrls
          .presign(mediaRef, { filename: begin.mediaFile.filename, contentType: begin.mediaFile.contentType }, { orgId })
          .catch(() => null);
      };
      let imageUrl: string | null = null;
      let imageSignedAt = 0;
      if (begin.mediaFile !== null) {
        const presigned = await presignBroadcastImage();
        if (!presigned || !presigned.startsWith('https://')) {
          await deps.runtime.execute(
            'kernel.zalo.broadcast_send_settle',
            { broadcastId, status: 'failed', sentCount: 0, failedCount: begin.audienceCount, errorCode: 'ZALO_BROADCAST_MEDIA_URL_UNAVAILABLE' },
            { actor, orgId },
          );
          return;
        }
        imageUrl = presigned;
        imageSignedAt = Date.now();
      }
      let result: Awaited<ReturnType<NonNullable<typeof publisher.sendBroadcast>>>;
      try {
        result = await publisher.sendBroadcast({
          secret,
          recipientUserIds: begin.recipientUserIds,
          body: begin.body,
          imageUrl,
          button: begin.buttonLabel && begin.buttonUrl ? { label: begin.buttonLabel, url: begin.buttonUrl } : null,
          beforeBatch: async (batchUserIds) => {
            const gate = await deps.runtime.execute<{ allow: boolean; optedOutUserIds: string[] }>(
              'kernel.zalo.broadcast_send_batch_check',
              { channelConnectionId: begin.channelConnectionId, userIds: [...batchUserIds] },
              { actor, orgId },
            );
            if (!gate.allow) {
              return { allow: false, code: 'ZALO_BROADCAST_DISABLED' };
            }
            let nextImageUrl: string | null | undefined;
            if (begin.mediaFile !== null && Date.now() - imageSignedAt >= 40_000) {
              const refreshed = await presignBroadcastImage();
              if (!refreshed || !refreshed.startsWith('https://')) {
                return { allow: false, code: 'ZALO_BROADCAST_MEDIA_URL_UNAVAILABLE' };
              }
              imageUrl = refreshed;
              imageSignedAt = Date.now();
              nextImageUrl = refreshed;
            }
            return {
              allow: true,
              ...(gate.optedOutUserIds.length > 0 ? { skipUserIds: new Set(gate.optedOutUserIds) } : {}),
              ...(nextImageUrl !== undefined ? { imageUrl: nextImageUrl } : {}),
            };
          },
        });
      } catch {
        result = {
          kind: 'unknown',
          code: 'ZALO_BROADCAST_WORKER_ERROR',
          sentCount: 0,
          failedCount: begin.audienceCount,
        };
      }
      await deps.runtime.execute(
        'kernel.zalo.broadcast_send_settle',
        {
          broadcastId,
          status: result.kind,
          externalBroadcastId: result.kind === 'sent' ? result.externalBroadcastId : null,
          sentCount: result.sentCount,
          failedCount: result.failedCount,
          errorCode: result.kind === 'sent' ? null : result.code,
        },
        { actor, orgId },
      );
    });
    await boss.work<ConversationJob | ConversationSyncJob | ConversationAttachmentJob | ConversationChatJob>(QUEUES.conversationsReply, { batchSize: 1, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      // Telegram bot chats switched on or off (#3132): the webhook is set or deleted with the bot token only this worker opens; ids only in the job. The
      // webhook's address is the API's own origin (PUBLIC_URL, where webhooks are answered), not the web app's.
      if (job.data.action === 'chat') {
        const outcome = await runTelegramChatHook({ runtime: deps.runtime, broker: conversationBroker, adapter: (provider: string) => (Object.hasOwn(conversationPublishers, provider) ? conversationPublishers[provider]?.conversations : undefined), baseUrl: deps.publicUrl ?? '', workerDb: deps.workerDb }, job.data);
        console.log(`[conversations] chat ${job.data.on ? 'enable' : 'disable'} ${job.data.connectionId}: ${outcome}`);
        return;
      }
      // A customer's image (CV5c): fetched through the egress guard from the platform's media hosts; the log names the image by id only.
      const adapterOf = (provider: string): ConversationAdapter | undefined =>
        (Object.hasOwn(conversationPublishers, provider) ? conversationPublishers[provider]?.conversations : undefined) ??
        (deps.channels?.conversationAdapters && Object.hasOwn(deps.channels.conversationAdapters, provider) ? deps.channels.conversationAdapters[provider] : undefined);
      if (job.data.action === 'attachment') {
        // An image given by a reference (WhatsApp's media id, #3131) is turned into bytes by the provider's adapter with the connection's credential, inside this job.
        const outcome = await runConversationAttachment(
          { runtime: deps.runtime, store: deps.store, hosts: deps.channels?.conversationMediaHosts, providerHosts: deps.channels?.conversationMediaHostsBy, broker: conversationBroker, adapter: adapterOf, attachmentAiEnabled: true },
          job.data,
        );
        console.log(`[conversations] attachment ${job.data.attachmentId}: ${outcome}`);
        return;
      }
      const sendDeps = { runtime: deps.runtime, broker: conversationBroker, adapter: adapterOf, store: deps.store };
      // A history read or a name lookup (CV5b) shares the queue of a reply: ids only in the job, and only the action and ids in the log.
      if (job.data.action === 'history' || job.data.action === 'profile') {
        const outcome = await runConversationSync(sendDeps, job.data);
        console.log(`[conversations] ${job.data.action} ${job.data.action === 'profile' ? job.data.identityId : job.data.connectionId}: ${outcome}`);
        if (deps.nativePush) void nativePushSweep(job.data.orgId);
        return;
      }
      const jobParts = 'singletonKey' in job && typeof job.singletonKey === 'string' ? job.singletonKey.split(':') : null;
      const hideEventId =
        job.data.action === 'hide' &&
        jobParts?.length === 5 &&
        jobParts[1] === QUEUES.conversationsReply &&
        jobParts[2] === 'hide' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobParts[4] ?? '')
          ? jobParts[4]
          : undefined;
      const outcome = await runConversationJob(sendDeps, { ...job.data, ...(hideEventId ? { hideEventId } : {}) });
      console.log(`[conversations] ${job.data.action} ${job.data.messageId}: ${outcome}`);
    });
  }

  // Vy's reply drafts (CV8, #2310) and Dy's voice-note transcripts / PDF/Office file summaries (#9833):
  // both share QUEUES.conversationsDraft (`provider:ai` egress). Where unconfigured, requests settle cleanly in the relay.
  const draftWriter = deps.conversationWriter;
  const attachmentTranscribe = deps.meetingsTranscribe ?? null;
  const draftBudget = new DraftBudget();
  if (draftWriter || attachmentTranscribe) {
    await boss.work<ConversationDraftJob | ConversationAttachmentAiJob>(QUEUES.conversationsDraft, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      if ('action' in job.data) {
        const outcome = await runConversationAttachmentAi(
          {
            runtime: deps.runtime,
            store: deps.store,
            extract: deps.extract,
            writer: draftWriter ?? null,
            transcribe: attachmentTranscribe,
            limits: deps.usageLimits,
            meter: aiMeter,
            budget: draftBudget,
          },
          job.data,
        );
        console.log(`[conversations] attachment_ai ${job.data.attachmentId}: ${outcome}`);
        return;
      }
      if (!draftWriter) {
        await failUndraftable(deps.runtime, job.data);
        return;
      }
      const outcome = await runConversationDraft({ runtime: deps.runtime, writer: draftWriter, limits: deps.usageLimits, meter: aiMeter, budget: draftBudget }, job.data);
      console.log(`[conversations] draft ${job.data.draftId}: ${outcome}`);
    });
  }

  // Weekly Uy/Dy repeated-question FAQ mining sweep (#12306, Wave E4): runs every Monday at 06:30 Asia/Ho_Chi_Minh.
  // Works 100% deterministically when AI is unconfigured/off, and uses ConversationWriter (`provider:ai`) when configured.
  await background.add(QUEUES.conversationFaqMine, () =>
    boss.work<null>(QUEUES.conversationFaqMine, { batchSize: 1 }, async () => {
      const res = await sweepConversationFaqMining({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        miner: draftWriter?.mineFaqSuggestions ? (req) => draftWriter.mineFaqSuggestions!(req) : null,
        meter: aiMeter,
        budget: draftBudget,
      });
      if (res.suggestionsCreated > 0) {
        console.log(`[inbox-faq-mining] scanned ${res.orgsScanned} org(s), proposed ${res.suggestionsCreated} FAQ suggestion(s)`);
      }
    }),
  );
  await boss.schedule(QUEUES.conversationFaqMine, '30 6 * * 1', null, {
    tz: RETENTION_TZ,
    missed: 'once',
    expireInSeconds: 1800,
  });

  // Weekly Dy uncaptured comment-to-DM rule suggestion sweep (#12845, Wave I1): runs every Monday at 07:00 Asia/Ho_Chi_Minh.
  // Works 100% deterministically when AI is unconfigured/off, and uses ConversationWriter (`provider:ai`) when configured.
  await background.add(QUEUES.conversationCommentMine, () =>
    boss.work<null>(QUEUES.conversationCommentMine, { batchSize: 1 }, async () => {
      const res = await sweepConversationCommentMining({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        miner: draftWriter?.mineCommentRuleSuggestions ? (req) => draftWriter.mineCommentRuleSuggestions!(req) : null,
        meter: aiMeter,
        budget: draftBudget,
      });
      if (res.suggestionsCreated > 0) {
        console.log(`[inbox-comment-mining] scanned ${res.orgsScanned} org(s), proposed ${res.suggestionsCreated} comment rule suggestion(s)`);
      }
    }),
  );
  await boss.schedule(QUEUES.conversationCommentMine, '0 7 * * 1', null, {
    tz: RETENTION_TZ,
    missed: 'once',
    expireInSeconds: 1800,
  });

  // The AI coworker's campaign drafts (ads W1b, #2295): the model reads a member's brief and a system command records the draft. Only where an AI endpoint is
  // configured; elsewhere a request is settled as none by the relay below.
  const adsWriter = deps.adsCampaignWriter;
  if (adsWriter && deps.runtime.installed('ads')) {
    await boss.work<AdsCampaignDraftJob>(QUEUES.adsCampaignDraft, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const outcome = await runAdsCampaignDraft({ runtime: deps.runtime, writer: adsWriter, meter: aiMeter, budget: draftBudget }, job.data);
      console.log(`[ads] campaign draft ${job.data.requestId}: ${outcome}`);
    });
  }

  // Creative Asset Studio (Wave K2, #13207): always worked when ads is installed; falls back deterministically to branded template banners when AI is off.
  if (deps.runtime.installed('ads')) {
    await boss.work<AdsCreativeJob>(QUEUES.adsCreative, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const outcome = await runAdsCreative(
        { runtime: deps.runtime, store: deps.store, writer: deps.adsCreativeWriter ?? null, meter: aiMeter, budget: draftBudget },
        job.data,
      );
      console.log(`[ads] creative ${job.data.requestId}: ${outcome}`);
    });
  }

  // In-app notifications of the kernel and finance (#671): the module's dispatch reads the event from the outbox.
  await boss.work<AgentDispatchJob & { type: string; bankFeedConnectionId?: string; financeConnectionNotice?: boolean }>(QUEUES.notify, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    // The expiry of an e-invoice provider connection (#6557): finance's own dispatch of the event, as the bank feed branch below does for its expiry.
    if (job.data.financeConnectionNotice === true) {
      if (!deps.runtime.installed('finance')) return;
      try {
        await deps.runtime.execute('finance.notification.dispatch', { eventId: job.data.eventId }, { actor: { type: 'system', component: 'kernel.notify' }, orgId: job.data.orgId });
      } catch (error) {
        // Finance switched off for the org since the event: nothing to tell.
        if (moduleOffOf(error) === null) throw error;
      }
      return;
    }
    if (typeof job.data.bankFeedConnectionId === 'string') {
      if (!deps.runtime.installed('finance')) return;
      await pruneBankFeedListings({ runtime: deps.runtime }, { orgId: job.data.orgId, connectionId: job.data.bankFeedConnectionId });
      // An expired bank feed also tells the owners and admins (#6549): the kernel's dispatch of `kernel.channel.expired` tells ad providers only, so finance's own dispatch reads the same event.
      // A disconnect is a person's own act and tells nobody. A retry of this job writes nothing twice (one notice per member and event).
      if (job.data.type === 'kernel.channel.expired') {
        try {
          await deps.runtime.execute('finance.notification.dispatch', { eventId: job.data.eventId }, { actor: { type: 'system', component: 'kernel.notify' }, orgId: job.data.orgId });
        } catch (error) {
          // Finance switched off for the org since the event: nothing to tell.
          if (moduleOffOf(error) === null) throw error;
        }
      }
      return;
    }
    // The wake-up of an AI app for the minutes of an org-visible meeting (#3803): stored and handed to the wake queue here, by the worker (a module cannot build the signed body).
    // Without a credential key QUEUES.mcpWake is not worked, so skip storing deliveries or enqueuing unworked wake jobs (#4354).
    if (job.data.type === MINUTES_PUBLISHED_EVENT) {
      if (!deps.runtime.installed('meetings') || !wakeBroker || wakeBroker.id === 'none') return;
      const done = await wakeMinutesPublished({ runtime: deps.runtime, send: sendWake }, { orgId: job.data.orgId, eventId: job.data.eventId });
      if (done.stored > 0 || done.dropped) console.log(`[mcp-wake-minutes] ${job.data.eventId.slice(0, 8)} stored ${done.stored}, handed over ${done.handedOver}${done.dropped ? ', dropped (older than 24 hours, or its meeting is no longer open to the org)' : ''}`);
      return;
    }
    // A person decided a proposal that a connected AI app made (#6817): one notify job per event, which stores the wake-up for that one grant if its wake-up stands.
    if (job.data.type === PROPOSAL_DECIDED_EVENT) {
      if (!wakeBroker || wakeBroker.id === 'none') return;
      const done = await wakeProposalDecided({ runtime: deps.runtime, send: sendWake }, { orgId: job.data.orgId, eventId: job.data.eventId });
      if (done.stored > 0 || done.dropped) console.log(`[mcp-wake-proposal] ${job.data.eventId.slice(0, 8)} stored ${done.stored}, handed over ${done.handedOver}${done.dropped ? ', dropped (older than 24 hours)' : ''}`);
      return;
    }
    // Tier 2 MCP deep research wake for a partner company dossier (#9552): zero-PII dossier_id + requested_on only.
    if (job.data.type === CRM_DOSSIER_REQUESTED_EVENT) {
      if (!deps.runtime.installed('crm') || !wakeBroker || wakeBroker.id === 'none') return;
      const done = await wakeDossierRequested({ runtime: deps.runtime, send: sendWake }, { orgId: job.data.orgId, eventId: job.data.eventId });
      if (done.stored > 0 || done.dropped) console.log(`[mcp-wake-dossier] ${job.data.eventId.slice(0, 8)} stored ${done.stored}, handed over ${done.handedOver}${done.dropped ? ', dropped (older than 24 hours or dossier missing)' : ''}`);
      return;
    }
    // Zero-PII MCP wake when a sold-out mini-catalog item is restocked (#12849, Wave I5): page_id + catalog_item_id + restocked_on only.
    if (job.data.type === SOCIAL_CATALOG_ITEM_RESTOCKED_EVENT) {
      if (!deps.runtime.installed('crm') || !wakeBroker || wakeBroker.id === 'none') return;
      const done = await wakeCatalogRestocked({ runtime: deps.runtime, send: sendWake }, { orgId: job.data.orgId, eventId: job.data.eventId });
      if (done.stored > 0 || done.dropped) console.log(`[mcp-wake-restock] ${job.data.eventId.slice(0, 8)} stored ${done.stored}, handed over ${done.handedOver}${done.dropped ? ', dropped (older than 24 hours or no waiting contacts)' : ''}`);
      return;
    }
    // Payment-collection webhook for a CRM quote (#6822) or sales order (#12303):
    // stages deterministic `proposed` match (never `paid`), works with AI off.
    if (job.data.type === PAYMENT_COLLECTION_RECEIVED_EVENT) {
      if (!deps.runtime.installed('crm')) return;
      const rawRef = (job.data as { referenceId?: unknown }).referenceId;
      const referenceId = typeof rawRef === 'string' && rawRef.trim().length > 0 && rawRef.trim().length <= 128 ? rawRef.trim() : undefined;
      try {
        await deps.runtime.execute(
          'crm.quote.sync_payment_matches',
          referenceId ? { referenceId } : {},
          { actor: { type: 'system', component: 'crm.quote_payment_sync' }, orgId: job.data.orgId },
        );
      } catch (error) {
        if (moduleOffOf(error) === null) throw error;
      }
      try {
        await deps.runtime.execute(
          'crm.sales_order.sync_payment_matches',
          referenceId ? { referenceId } : {},
          { actor: { type: 'system', component: 'crm.order_payment_sync' }, orgId: job.data.orgId },
        );
      } catch (error) {
        if (moduleOffOf(error) === null) throw error;
      }
      try {
        await deps.runtime.execute(
          'crm.booking.sync_deposit_matches',
          referenceId ? { referenceId } : {},
          { actor: { type: 'system', component: 'crm.booking_deposit_sync' }, orgId: job.data.orgId },
        );
      } catch (error) {
        if (moduleOffOf(error) === null) throw error;
      }
      return;
    }
    // Public quote customer self-accept finalization and zero-PII Dy wake (#9750):
    // Always creates the frozen sales order inside Runtime.execute() even when wake/AI is off.
    if (job.data.type === CRM_QUOTE_SELF_ACCEPTED_EVENT) {
      if (!deps.runtime.installed('crm')) return;
      const done = await finalizeQuoteSelfAcceptAndWake(
        { runtime: deps.runtime, send: wakeBroker && wakeBroker.id !== 'none' ? sendWake : null },
        { orgId: job.data.orgId, eventId: job.data.eventId },
      );
      if (done.createdOrder || done.stored > 0 || done.dropped) {
        console.log(
          `[mcp-wake-quote] ${job.data.eventId.slice(0, 8)} order=${done.orderNumber ?? 'none'} created=${done.createdOrder} stored=${done.stored} handedOver=${done.handedOver}${done.dropped ? ' (wake dropped >24h)' : ''}`,
        );
      }
      return;
    }
    // Public quote customer decline / revision-request finalization and zero-PII Dy wake (#11935):
    // Always records party activity & audit inside Runtime.execute() even when wake/AI is off.
    if (job.data.type === CRM_QUOTE_PUBLIC_DECLINED_EVENT) {
      if (!deps.runtime.installed('crm')) return;
      const done = await finalizeQuotePublicDeclineAndWake(
        { runtime: deps.runtime, send: wakeBroker && wakeBroker.id !== 'none' ? sendWake : null },
        { orgId: job.data.orgId, eventId: job.data.eventId },
      );
      if (done.recordedActivity || done.stored > 0 || done.dropped) {
        console.log(
          `[mcp-wake-quote] ${job.data.eventId.slice(0, 8)} action=${done.action ?? 'none'} reason=${done.reasonCode ?? 'none'} activity=${done.recordedActivity} stored=${done.stored} handedOver=${done.handedOver}${done.dropped ? ' (wake dropped >24h)' : ''}`,
        );
      }
      return;
    }
    if (job.data.type === PROJECT_AUTOMATION_WAKE_EVENT) {
      if (!deps.runtime.installed('projects') || !wakeBroker || wakeBroker.id === 'none') return;
      const done = await wakeProjectsAutomation({ runtime: deps.runtime, send: sendWake }, { orgId: job.data.orgId, eventId: job.data.eventId });
      if (done.stored > 0 || done.dropped) {
        console.log(`[mcp-wake-projects] ${job.data.eventId.slice(0, 8)} stored ${done.stored}, handed over ${done.handedOver}${done.dropped ? ', dropped (older than 24 hours)' : ''}`);
      }
      return;
    }
    if (job.data.type === ROADMAP_ANNOUNCEMENT_NOTIFY_EVENT) {
      if (!deps.runtime.installed('projects')) return;
      const done = await dispatchRoadmapAnnouncementNotifications({ workerDb: deps.workerDb, runtime: deps.runtime, broker: deps.channels?.broker }, { orgId: job.data.orgId, eventId: job.data.eventId });
      if (done.queued > 0 || done.skipped > 0) console.log(`[projects-roadmap-notify] ${job.data.eventId.slice(0, 8)} queued ${done.queued}, skipped ${done.skipped}`);
      return;
    }
    const notify = NOTIFY_COMMANDS.get(job.data.type);
    if (!notify || !deps.runtime.installed(notify.module)) return;
    const as = { actor: { type: 'system', component: 'kernel.notify' }, orgId: job.data.orgId } as const;
    await deps.runtime.execute(notify.command, { eventId: job.data.eventId }, as);
    // Browser push (#3736): one job per unread notification of a pushed kind this event's dispatch wrote in the last day, after the dispatch committed, and only for the event types that can write one. A retried job
    // of this queue names them again (so a crash after the dispatch still pushes), and the push job's singleton window keeps that from pushing twice (the window is slot-aligned, and the tag folds a rare repeat into one
    // notification in the browser); a failure here leaves the notice and its mail, so it is logged by its class only.
    if (deps.push && PUSH_EVENTS.has(job.data.type)) {
      try {
        for (const notificationId of await deps.runtime.query<string[]>('kernel.push.pending', { eventId: job.data.eventId }, as)) {
          await sendKernelPush(job.data.orgId, notificationId);
        }
      } catch (error) {
        console.warn(`[kernel-push] ${job.data.eventId.slice(0, 8)} not queued`, error instanceof Error ? error.name : 'error');
      }
    }
    if (deps.nativePush && (job.data.type === 'kernel.proposal.created' || HR_NOTIFYING_SET.has(job.data.type))) {
      void nativePushSweep(job.data.orgId);
    }
  });

  // Mobile native push (#4883): send content-free notification payloads via the configured NativePushSender adapter.
  if (deps.nativePush) {
    const nativePush = deps.nativePush;
    const nativePushCheckUpstream = deps.runtime.sessionMode === 'db';
    await boss.work<NativePushJob>(QUEUES.nativePush, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runNativePushJob({ runtime: deps.runtime, sender: nativePush, orgId: job.data.orgId, notificationId: job.data.notificationId, checkUpstream: nativePushCheckUpstream });
      if (done.sent + done.gone + done.failed > 0) console.log(`[native-push] ${job.data.notificationId.slice(0, 8)}: sent ${done.sent}, gone ${done.gone}, failed ${done.failed}`);
    });
  }

  // Browser push of a kernel notification (#3736): read what to send, post it to each of the member's devices, record the answers.
  if (deps.push) {
    const push = deps.push;
    await boss.work<PushJob>(QUEUES.kernelPush, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runPushJob({ runtime: deps.runtime, sender: push.sender, brand: push.brand, source: 'kernel' }, job.data);
      if (done.sent + done.gone + done.failed > 0) console.log(`[kernel-push] ${job.data.notificationId.slice(0, 8)}: sent ${done.sent}, gone ${done.gone}, failed ${done.failed}`);
    });
  }

  // Dead letters (#1720): a job that failed its last retry raises an Inbox item in its org (dead-letter.ts).
  await boss.work(QUEUES.deadLetter, DEAD_LETTER_WORK, async ([job]) => {
    if (job) await takeDeadLetter(deps.runtime, job);
  });

  // In-app notifications (#637): the command reads the event from the outbox and writes one row per person; the job
  // carries only its id.
  if (social) {
    await boss.work<AgentDispatchJob & { type?: string }>(QUEUES.socialNotify, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      // A client's answer on a review link may settle variants waiting for it (#770), before the team is told.
      // A member who lost the right to make links (#625): their review and report links stop working.
      if (job.data.type === 'kernel.member.removed' || job.data.type === 'kernel.member.role_changed') {
        await deps.runtime.execute('social.links.revoke_for_member', { eventId: job.data.eventId }, { actor: { type: 'system', component: 'social.links' }, orgId: job.data.orgId });
        return;
      }
      if (job.data.type === 'social.review.answered') {
        await deps.runtime.execute('social.review.client_settle', { eventId: job.data.eventId }, { actor: { type: 'system', component: 'social.review' }, orgId: job.data.orgId });
      }
      const as = { actor: { type: 'system', component: 'social.notify' }, orgId: job.data.orgId } as const;
      const done = await deps.runtime
        .execute<{ push?: string[] }>('social.notification.dispatch', { eventId: job.data.eventId }, as)
        .catch(async (error: unknown) => {
          // The failed planned takedown goes out while Social is off, so its notice must too (#3456): the owners are told by mail, whatever the switch says. No other event takes this way.
          if (job.data.type === NOTIFY_WHEN_OFF_EVENT && moduleOffOf(error) === 'social') {
            await deps.runtime.execute('social.notification.dispatch_removal', { eventId: job.data.eventId }, as);
            return {} as { push?: string[] };
          }
          throw error;
        });
      // Browser push (#1238): one job per new notification of a pushed kind, after the dispatch committed. A replayed
      // event wrote none, so nobody is pushed twice; a job lost here leaves the notification and its mail.
      if (deps.push) {
        for (const notificationId of done.push ?? []) {
          await boss
            .send(QUEUES.socialPush, { orgId: job.data.orgId, notificationId } satisfies PushJob, { singletonKey: jobKey(job.data.orgId, QUEUES.socialPush, notificationId), retryLimit: 0, expireInSeconds: PUSH_JOB_EXPIRE_SECONDS })
            .catch((error: unknown) => console.warn(`[social-push] ${notificationId.slice(0, 8)} not queued`, error instanceof Error ? error.name : 'error'));
        }
      }
    });
  }

  // Browser push (#1238): read what to send, post it to each of the member's devices, record the answers.
  const push = deps.push;
  if (social && push) {
    await boss.work<PushJob>(QUEUES.socialPush, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      const done = await runPushJob({ runtime: deps.runtime, sender: push.sender, brand: push.brand }, job.data);
      if (done.sent + done.gone + done.failed > 0) console.log(`[social-push] ${job.data.notificationId.slice(0, 8)}: sent ${done.sent}, gone ${done.gone}, failed ${done.failed}`);
    });
  }

  // Team chat alerts (#863): one short line in the org's Telegram or Discord chat, sent apart from the notices and
  // their mail; the sender logs a failure and never throws, so the job is never retried.
  const chatAlerts = social && deps.channels ? new ChatAlertSender({ runtime: deps.runtime, broker: deps.channels.broker, publicUrl: deps.appUrl ?? deps.publicUrl ?? '', ...(deps.brand ? { brand: deps.brand } : {}) }) : null;
  if (chatAlerts) {
    await boss.work<AgentDispatchJob & { test?: true }>(QUEUES.socialChatAlert, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      if (job.data.test) await chatAlerts.test(job.data.orgId, job.data.eventId);
      else await chatAlerts.handle(job.data.orgId, job.data.eventId);
    });
  }

  // Agent proposals and approvals: the worker acts on what an agent recorded, after checking it again.
  await background.add(QUEUES.agentProposal, () => boss.work<AgentDispatchJob & { type: string }>(QUEUES.agentProposal, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const command = Object.hasOwn(AGENT_PROPOSAL_COMMANDS, job.data.type) ? AGENT_PROPOSAL_COMMANDS[job.data.type] : undefined;
    if (!command) return;
    await deps.runtime.execute(command, { eventId: job.data.eventId }, { actor: { type: 'system', component: 'kernel.agent' }, orgId: job.data.orgId });
  }));

  const agentPrograms = deps.agentPrograms ?? {};
  await background.add(QUEUES.agentWake, () => boss.work<AgentWakeJob>(QUEUES.agentWake, { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const result = await runAgentWake({ runtime: deps.runtime, programs: agentPrograms }, job.data.orgId, job.data.agentId);
    const label = `agent ${job.data.agentId.slice(0, 8)}`;
    if (result.runId === null) console.log(`[agent] ${label}: no run (${result.reason})`);
    else console.log(`[agent] ${label}: run ${result.runId.slice(0, 8)} ${result.outcome ?? ''}`);
  }));

  await background.add(QUEUES.agentSweep, () => boss.work(QUEUES.agentSweep, { batchSize: 1 }, async () => {
    const { rows } = await sql<{ org_id: string; agent_id: string }>`SELECT * FROM ludy_kernel.agent_wakeups_due(${AGENT_SWEEP_LIMIT}::int, ${deps.runtime.modules()}::text[])`.execute(deps.workerDb);
    await Promise.all(rows.map((row) => sendAgentWake(boss, row.org_id, row.agent_id)));
    if (rows.length > 0) console.log(`[agent] sweep woke ${rows.length} agent(s) with pending wake-ups`);
    await aiBudgetSweep();
    // The sealed copies of closed ads connections' tokens past their seven days or their ten tries (#2296, W2-1): wiped here too, by a sweep with no
    // egress, so the age limit does not depend on the revoke job running (ads-revoke does the same first thing). By count only.
    // Whether or not the ads module is installed: the hold is a trigger of the database, so a copy can be made with the module switched off, and it must not
    // outlive its seven days for that reason.
    const { rows: wiped } = await sql<{ n: number }>`SELECT ludy_ads.token_revoke_expire() AS n`.execute(deps.workerDb).catch((error: unknown) => {
      console.warn('[ads-revoke] the age sweep failed', error instanceof Error ? error.name : 'error');
      return { rows: [] as Array<{ n: number }> };
    });
    if ((wiped[0]?.n ?? 0) > 0) console.log(`[ads-revoke] ${wiped[0]?.n} sealed copy(ies) past their age or their tries wiped`);
  }));
  await boss.schedule(QUEUES.agentSweep, AGENT_SWEEP_CRON, null, { tz: RETENTION_TZ });

  // Social publishing (Social plan §3.4): a sweep finds due, stale and pending variants and queues one job each; the
  // job runs begin, the provider call and record. A crash anywhere is caught by a later sweep.
  const channels = deps.channels;
  const publishers = deps.runtime.installed('social') && channels ? channels.publishers : {};
  const publishing = new Set(Object.keys(publishers));
  for (const provider of publishing) {
    await boss.work<SocialPublishJob>(socialPublishQueue(provider), { batchSize: 1 }, async ([job]) => {
      if (!job || !channels) return;
      const { orgId, variantId } = job.data;
      if (job.data.thread) {
        const done = await runThreadJob({ runtime: deps.runtime, broker: channels.broker, publishers, store: deps.store }, orgId, variantId, provider, { after: job.data.after ?? null });
        console.log(`[social-thread] ${provider} variant ${variantId.slice(0, 8)}: ${done.action} -> ${done.state ?? done.reason} (${done.parts} parts)`);
        return;
      }
      if (job.data.comment) {
        const done = await runCommentJob({ runtime: deps.runtime, broker: channels.broker, publishers, store: deps.store }, orgId, variantId, provider, { after: job.data.after ?? null });
        console.log(`[social-comment] ${provider} variant ${variantId.slice(0, 8)}: ${done.action} -> ${done.state ?? done.reason}`);
        return;
      }
      const outcome = await runPublishJob({ runtime: deps.runtime, broker: channels.broker, publishers, store: deps.store, integrityAlert: opsAlert, ...(deps.publicUrl ? { publicUrl: deps.publicUrl } : {}) }, orgId, variantId, provider);
      if (outcome.action !== 'none') console.log(`[social-publish] ${provider} variant ${variantId.slice(0, 8)}: ${outcome.action} -> ${outcome.status}`);
    });
  }
  // Removals (#860): one job per ask, on its own queue so a removal never waits behind a channel's publishing.
  if (publishing.size > 0) {
    await boss.work<SocialRemoveJob>(QUEUES.socialRemove, { batchSize: 1 }, async ([job]) => {
      if (!job || !channels) return;
      const { orgId, variantId, provider, after } = job.data;
      if (job.data.watch) {
        const watched = await runRemoveWatch({ runtime: deps.runtime }, orgId, variantId, after);
        console.log(`[social-remove] watch of variant ${variantId.slice(0, 8)}: ${watched.told ? `told ${watched.code}` : watched.reason}`);
        // Too early (the job started late, or clocks differ): pg-boss runs the watch again after its retry delay.
        if (!watched.told && watched.reason === 'not_stale') throw new Error('REMOVE_WATCH_TOO_EARLY');
        return;
      }
      const done = await runRemoveJob({ runtime: deps.runtime, broker: channels.broker, publishers, store: deps.store }, orgId, variantId, provider, after);
      console.log(`[social-remove] ${provider.slice(0, 32)} variant ${variantId.slice(0, 8)}: ${done.action} -> ${done.state ?? done.reason}`);
    });
    // Corrections of published text (#1223): one job per ask, on its own queue like removals.
    await boss.work<SocialEditJob>(QUEUES.socialEdit, { batchSize: 1 }, async ([job]) => {
      if (!job || !channels) return;
      const { orgId, variantId, provider, after } = job.data;
      const done = await runEditJob({ runtime: deps.runtime, broker: channels.broker, publishers, store: deps.store, integrityAlert: opsAlert, ...(deps.publicUrl ? { publicUrl: deps.publicUrl } : {}) }, orgId, variantId, provider, after);
      console.log(`[social-edit] ${provider.slice(0, 32)} variant ${variantId.slice(0, 8)}: ${done.action} -> ${done.state ?? done.reason}`);
      // Transient pre-call failure (for example a store outage signing a media URL, #2201): pg-boss retries with backoff.
      if (done.retryAfterSeconds !== undefined) throw new Error('EDIT_TRANSIENT_RETRY');
    });
    // A channel's options for the composer (#1120): the token is opened here and goes to the adapter only. A few lists
    // are read at once (#1131), so one slow platform or site, within the list's deadline, does not hold every other
    // org's pickers behind it.
    await boss.work<ChannelOptionJob>(QUEUES.socialChannelOption, { batchSize: 1, localConcurrency: CHANNEL_OPTION_WORKERS }, async ([job]) => {
      if (!job || !channels) return;
      const done = await runChannelOptionJob({ runtime: deps.runtime, broker: channels.broker, publishers }, job.data.orgId, job.data.optionId);
      if (done !== 'none') console.log(`[social-channel-option] ${job.data.optionId.slice(0, 8)}: ${done}`);
    });
    // Backfill or refresh channel profile avatars from provider CDNs (#9013).
    await boss.work<ChannelAvatarJob>(QUEUES.socialChannelAvatar, { batchSize: 1 }, async ([job]) => {
      if (!job || !channels) return;
      const done = await runChannelAvatarSyncJob({ runtime: deps.runtime, broker: channels.broker, publishers }, job.data.orgId, job.data.connectionIds);
      if (done.synced > 0 || done.failed > 0) console.log(`[social-channel-avatar] org ${job.data.orgId.slice(0, 8)}: synced=${done.synced} failed=${done.failed}`);
    });
  }
  let sweeping = false;
  const socialSweep = async () => {
    if (sweeping || publishing.size === 0) return;
    sweeping = true;
    try {
      await sweepSocialPublishing(
        boss,
        deps.workerDb,
        publishing,
        (orgId) => deps.runtime.appOn(orgId, 'social'),
        async (orgId) => {
          const as = { actor: { type: 'system', component: 'social.publish' }, orgId } as const;
          // A cheap read first: an org with nothing late runs no command and writes no audit row.
          if (!(await deps.runtime.query<boolean>('social.publish.has_late', {}, as))) return [];
          return (await deps.runtime.execute<{ variantIds: string[] }>('social.publish.fail_late', {}, as)).variantIds;
        },
      );
    } catch (error) {
      console.error('[social-publish] sweep', error);
    } finally {
      sweeping = false;
    }
  };
  const socialTimer = publishing.size > 0 ? setInterval(() => void socialSweep(), SOCIAL_SWEEP_MS) : null;
  void socialSweep();

  // Planned takedowns (#861): every minute, the published posts whose removal time has come are asked to come down, on
  // the providers this deployment publishes to and whose adapter removes; the remove job above does the rest.
  const removing = new Set([...publishing].filter((p) => isProvider(p) && REMOVE_READY.has(p) && Boolean(publishers[p]?.remove)));
  let sweepingRemovals = false;
  const removeSweep = async () => {
    if (sweepingRemovals || removing.size === 0) return;
    sweepingRemovals = true;
    try {
      const queued = await sweepRemovals({ runtime: deps.runtime, workerDb: deps.workerDb }, removing);
      if (queued > 0) console.log(`[social-remove] sweep asked ${queued} planned removal(s)`);
    } catch (error) {
      console.error(`[social-remove] sweep: ${error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error'}`);
    } finally {
      sweepingRemovals = false;
    }
  };
  const removeTimer = removing.size > 0 ? setInterval(() => void removeSweep(), REMOVE_SWEEP_MS) : null;
  if (removeTimer) void removeSweep();

  // Evergreen posts (S9): every hour, a repost of each one that is due, sent to review.
  let reposting = false;
  const evergreenSweep = async () => {
    if (reposting || !deps.runtime.installed('social')) return;
    reposting = true;
    try {
      const made = await sweepEvergreen({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (made > 0) console.log(`[social-evergreen] reposted ${made}`);
    } catch (error) {
      console.error('[social-evergreen] sweep', error);
    } finally {
      reposting = false;
    }
  };
  const evergreenTimer = deps.runtime.installed('social') ? setInterval(() => void evergreenSweep(), EVERGREEN_SWEEP_MS) : null;
  void evergreenSweep();

  // Recurring posts (#979): every hour, the next copy of each series that is due, planned for its occurrence and sent
  // to review. The log names counts only; a failing post is logged by id and code in sweepRecurring.
  let recurring = false;
  const recurringSweep = async () => {
    if (recurring || !deps.runtime.installed('social')) return;
    recurring = true;
    try {
      const made = await sweepRecurring({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (made > 0) console.log(`[social-recurring] made ${made}`);
    } catch (error) {
      console.error('[social-recurring] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      recurring = false;
    }
  };
  const recurringTimer = deps.runtime.installed('social') ? setInterval(() => void recurringSweep(), RECURRING_SWEEP_MS) : null;
  void recurringSweep();

  // Recurring project tasks (#2607): every 15 minutes, spawn the next due occurrence once the latest is closed.
  let projectsRecurring = false;
  const projectsRecurringSweep = async () => {
    if (projectsRecurring || !deps.runtime.installed('projects')) return;
    projectsRecurring = true;
    try {
      const made = await sweepProjectsRecurring({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (made > 0) console.log(`[projects-recurring] made ${made}`);
    } catch (error) {
      console.error('[projects-recurring] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      projectsRecurring = false;
    }
  };
  const projectsRecurringTimer = deps.runtime.installed('projects')
    ? setInterval(() => void projectsRecurringSweep(), PROJECTS_RECURRING_SWEEP_MS)
    : null;
  void projectsRecurringSweep();

  // Opt-in retainer cycle rollovers (#9792, Refs #9790): every 15 minutes, generate due billable cycle milestones.
  let projectsRetainer = false;
  const projectsRetainerSweep = async () => {
    if (projectsRetainer || !deps.runtime.installed('projects')) return;
    projectsRetainer = true;
    try {
      const created = await sweepProjectsRetainerCycles({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (created > 0) console.log(`[projects-retainer] created ${created}`);
    } catch (error) {
      console.error('[projects-retainer] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      projectsRetainer = false;
    }
  };
  const projectsRetainerTimer = deps.runtime.installed('projects')
    ? setInterval(() => void projectsRetainerSweep(), PROJECTS_RETAINER_SWEEP_MS)
    : null;
  void projectsRetainerSweep();

  // Opt-in recurring SOP playbooks (Wave 31B Slice 2, Refs #10200): every 15 minutes, run due recurring SOP playbooks.
  let projectsSopPlaybook = false;
  const projectsSopPlaybookSweep = async () => {
    if (projectsSopPlaybook || !deps.runtime.installed('projects')) return;
    projectsSopPlaybook = true;
    try {
      const created = await sweepProjectsSopPlaybooks({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (created > 0) console.log(`[projects-sop-playbook] created ${created}`);
    } catch (error) {
      console.error('[projects-sop-playbook] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      projectsSopPlaybook = false;
    }
  };
  const projectsSopPlaybookTimer = deps.runtime.installed('projects')
    ? setInterval(() => void projectsSopPlaybookSweep(), PROJECTS_SOP_PLAYBOOK_SWEEP_MS)
    : null;
  void projectsSopPlaybookSweep();

  // Scheduled project comms messages (Refs #8340): every minute, publish due async messages.
  let projectsCommsScheduled = false;
  const projectsCommsScheduledSweep = async () => {
    if (projectsCommsScheduled || !deps.runtime.installed('projects')) return;
    projectsCommsScheduled = true;
    try {
      const published = await sweepProjectsCommsScheduled({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (published > 0) console.log(`[projects-comms-scheduled] published ${published}`);
    } catch (error) {
      console.error('[projects-comms-scheduled] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      projectsCommsScheduled = false;
    }
  };
  const projectsCommsScheduledTimer = deps.runtime.installed('projects')
    ? setInterval(() => void projectsCommsScheduledSweep(), PROJECTS_COMMS_SCHEDULED_SWEEP_MS)
    : null;
  void projectsCommsScheduledSweep();

  // Review reminders (#703): every 15 minutes, the posts whose review has waited a day or whose time is close; then the
  // due date reminders of assigned posts (#1359), due within a day or overdue.
  let reminding = false;
  const reminderSweep = async () => {
    if (reminding) return;
    reminding = true;
    try {
      const sent = await sweepReminders({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (sent > 0) console.log(`[social-reminders] reminded ${sent}`);
    } catch (error) {
      console.error('[social-reminders] sweep', error);
    }
    try {
      const sent = await sweepAssignmentReminders({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (sent > 0) console.log(`[social-assign-reminders] reminded ${sent} assignee(s)`);
    } catch (error) {
      console.error('[social-assign-reminders] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      reminding = false;
    }
  };
  const reminderTimer = deps.runtime.installed('social') ? setInterval(() => void reminderSweep(), REMINDER_SWEEP_MS) : null;
  if (reminderTimer) void reminderSweep();

  // Queues running low (#1079): every hour, each queue with the warning on is measured, and its team told once per dip.
  let measuringQueues = false;
  const queueLowSweep = async () => {
    if (measuringQueues) return;
    measuringQueues = true;
    try {
      const alerted = await sweepQueueLow({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (alerted > 0) console.log(`[social-queue-low] told ${alerted} team(s) of a low queue`);
    } catch (error) {
      console.error('[social-queue-low] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      measuringQueues = false;
    }
  };
  const queueLowTimer = deps.runtime.installed('social') ? setInterval(() => void queueLowSweep(), QUEUE_LOW_SWEEP_MS) : null;
  if (queueLowTimer) void queueLowSweep();

  // The weekly digest (#1104): every hour, the orgs past Monday 08:00 in their zone that have not had this week's;
  // each is claimed once per ISO week in its own transaction. The log names counts only.
  let digesting = false;
  const digestSweep = async () => {
    if (digesting) return;
    digesting = true;
    try {
      const sent = await sweepDigests({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (sent > 0) console.log(`[social-digest] sent the weekly digest of ${sent} org(s)`);
    } catch (error) {
      console.error('[social-digest] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      digesting = false;
    }
  };
  const digestTimer = deps.runtime.installed('social') ? setInterval(() => void digestSweep(), DIGEST_SWEEP_MS) : null;
  if (digestTimer) void digestSweep();

  // The daily "Hôm nay cần bạn" mail (#2406): every ten minutes, the orgs with an opted-in member who has not had today's, from 07:30
  // in Vietnam; each org is claimed per member and day in its own transaction. Only where the server can send mail. The log names counts.
  let todayMailing = false;
  const todayMailSweep = async () => {
    if (todayMailing) return;
    todayMailing = true;
    try {
      const sent = await sweepTodayMail({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (sent > 0) console.log(`[today-mail] queued the daily brief of ${sent} org(s)`);
    } catch (error) {
      console.error('[today-mail] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      todayMailing = false;
    }
  };
  const todayMailTimer = deps.mail?.mailer.enabled ? setInterval(() => void todayMailSweep(), TODAY_MAIL_SWEEP_MS) : null;
  if (todayMailTimer) void todayMailSweep();

  // Proposal reminders and escalation (#676): every half hour, the pending proposals past the days their org set.
  let nudging = false;
  const proposalNudgeSweep = async () => {
    if (nudging) return;
    nudging = true;
    try {
      const done = await sweepProposalNudges({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (done > 0) console.log(`[proposal-reminders] expired or nudged ${done}`);
    } catch (error) {
      console.error('[proposal-reminders] sweep', error);
    } finally {
      nudging = false;
    }
  };
  const proposalNudgeTimer = setInterval(() => void proposalNudgeSweep(), PROPOSAL_NUDGE_SWEEP_MS);
  void proposalNudgeSweep();

  // An AI coworker's proposal (E5, #4180): every half minute, the approvers of a pending proposal of an MCP grant not told yet get one notification each (the proposal's own insert is sealed and emits no event).
  let noticing = false;
  const mcpProposalNoticeSweep = async () => {
    if (noticing) return;
    noticing = true;
    try {
      const done = await sweepMcpProposalNotices({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (done > 0) console.log(`[mcp-proposal-notice] told the approvers of ${done} proposal(s)`);
      if (done > 0 && deps.nativePush) void nativePushSweep();
    } catch (error) {
      console.error('[mcp-proposal-notice] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      noticing = false;
    }
  };
  const mcpProposalNoticeTimer = setInterval(() => void mcpProposalNoticeSweep(), MCP_PROPOSAL_NOTICE_SWEEP_MS);
  void mcpProposalNoticeSweep();
  const nativePushTimer = deps.nativePush ? setInterval(() => void nativePushSweep(), NATIVE_PUSH_SWEEP_MS) : null;

  // The Engage reads of an AI app (#4069): a person who connected one before the consent screen named them is told once, in the app.
  let engageNoticing = false;
  const mcpEngageReadsNoticeSweep = async () => {
    if (engageNoticing) return;
    engageNoticing = true;
    try {
      const done = await sweepMcpEngageReadsNotices({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (done > 0) console.log(`[mcp-engage-reads-notice] told ${done} person(s) about the Engage reads`);
    } catch (error) {
      console.error('[mcp-engage-reads-notice] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      engageNoticing = false;
    }
  };
  const mcpEngageReadsNoticeTimer = setInterval(() => void mcpEngageReadsNoticeSweep(), MCP_ENGAGE_READS_NOTICE_SWEEP_MS);
  void mcpEngageReadsNoticeSweep();

  // Detective security alerts (#996, plan §7.8): every 5 minutes, the signals worth an alert are logged and posted.
  let watching = false;
  const securitySweep = async () => {
    if (watching) return;
    watching = true;
    try {
      await sweepSecuritySignals({ workerDb: deps.workerDb, target: deps.securityAlerts?.target ?? null, thresholds: deps.securityAlerts?.thresholds });
    } catch (error) {
      console.error('[security] sweep', error);
    } finally {
      watching = false;
    }
  };
  const securityTimer = setInterval(() => void securitySweep(), SECURITY_SWEEP_MS);
  void securitySweep();

  // Signed idempotent AI overage batch reporter (#12738 Slice 1B): active ONLY when BILLING_USAGE_REPORT_URL is set.
  let reportingOverage = false;
  const billingOverageConfig = deps.aiPrice?.billingUsageReport;
  const billingOverageSweep = async () => {
    if (!billingOverageConfig || reportingOverage) return;
    reportingOverage = true;
    try {
      const done = await sweepBillingOverageReports({
        workerDb: deps.workerDb,
        runtime: deps.runtime,
        config: billingOverageConfig,
      });
      if (done.eventsReported > 0) {
        console.log(`[billing-overage] reported ${done.eventsReported} event(s) across ${done.orgsProcessed} org(s)`);
      }
    } catch (error) {
      console.error('[billing-overage] sweep error', error instanceof Error ? error.name : 'unknown');
    } finally {
      reportingOverage = false;
    }
  };
  const billingOverageTimer = billingOverageConfig
    ? setInterval(() => void billingOverageSweep(), BILLING_OVERAGE_SWEEP_MS)
    : null;
  if (billingOverageTimer) void billingOverageSweep();

  // Commercial coworker entitlement reconciliation sweep + immediate NOTIFY trigger (#12738 Slice 1D, Section 4.5):
  // active ONLY when BILLING_ENTITLEMENTS_URL is set (billingCommercial === true); mutates strictly on fresh snapshots.
  // Both the periodic sweep and PG NOTIFY reconcile serialize per orgId so an older sweep snapshot can never race
  // and overwrite a newer NOTIFY-triggered reconciliation for the same org.
  const billingCoworkerSnapshot = deps.aiPrice?.billingCoworkerSnapshot;
  const billingInvalidate = deps.aiPrice?.billingInvalidate;
  const orgReconcileTail = new Map<string, Promise<unknown>>();
  const serializedOrgReconcile = <T>(orgId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = orgReconcileTail.get(orgId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (orgReconcileTail.get(orgId) === tail) orgReconcileTail.delete(orgId);
      });
    orgReconcileTail.set(orgId, tail);
    return next;
  };
  let reconcilingCoworkers = false;
  const billingCoworkerCursor: BillingCoworkerReconcileCursor = { afterOrg: null };
  const billingCoworkerSweep = async () => {
    if (!billingCommercial || !billingCoworkerSnapshot || reconcilingCoworkers || stopped) return;
    reconcilingCoworkers = true;
    try {
      const done = await sweepBillingCoworkerReconciliation({
        workerDb: deps.workerDb,
        runtime: deps.runtime,
        billingSnapshot: billingCoworkerSnapshot,
        cursor: billingCoworkerCursor,
        serializeOrg: serializedOrgReconcile,
      });
      if (done.activated > 0 || done.entitled > 0 || done.revoked > 0) {
        console.log(
          `[billing-coworker-reconcile] checked ${done.orgsChecked}, activated ${done.activated}, entitled ${done.entitled}, revoked ${done.revoked}, failed ${done.failed}`,
        );
      }
    } catch (error) {
      console.error('[billing-coworker-reconcile] sweep error', error instanceof Error ? error.name : 'unknown');
    } finally {
      reconcilingCoworkers = false;
    }
  };
  const billingCoworkerTimer =
    billingCommercial && billingCoworkerSnapshot
      ? setInterval(() => void billingCoworkerSweep(), BILLING_COWORKER_RECONCILE_SWEEP_MS)
      : null;

  // Immediate per-org coworker reconciliation queue driven by PG NOTIFY ludy_billing_invalidate.
  const pendingReconcileOrgs = new Set<string>();
  const inflightReconcileOrgs = new Set<string>();
  const enqueueOrgCoworkerReconcile = (orgId: string) => {
    if (!billingCommercial || !billingCoworkerSnapshot || stopped) return;
    if (inflightReconcileOrgs.has(orgId)) {
      pendingReconcileOrgs.add(orgId);
      return;
    }
    inflightReconcileOrgs.add(orgId);
    void serializedOrgReconcile(orgId, async () => {
      try {
        await reconcileOrgCoworkers({
          orgId,
          runtime: deps.runtime,
          billingSnapshot: billingCoworkerSnapshot,
        });
      } catch (error) {
        console.warn(
          `[billing-coworker-reconcile] notify reconcile org ${orgId.slice(0, 8)} failed`,
          error instanceof Error ? error.name : 'unknown',
        );
      } finally {
        inflightReconcileOrgs.delete(orgId);
        if (pendingReconcileOrgs.delete(orgId) && !stopped) {
          enqueueOrgCoworkerReconcile(orgId);
        }
      }
    });
  };

  // Missing-invoice reminders (#669): every 15 minutes, the orgs whose monthly reminder is due.
  let remindingInvoices = false;
  const missingInvoiceSweep = async () => {
    if (remindingInvoices) return;
    remindingInvoices = true;
    try {
      const sent = await sweepMissingInvoiceReminders({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (sent > 0) console.log(`[missing-invoices] reminded ${sent} org(s)`);
    } catch (error) {
      console.error('[missing-invoices] sweep', error);
    } finally {
      remindingInvoices = false;
    }
  };
  const missingInvoiceTimer = finance ? setInterval(() => void missingInvoiceSweep(), MISSING_INVOICE_SWEEP_MS) : null;
  if (missingInvoiceTimer) void missingInvoiceSweep();
  // Periods closing (#671): every hour, owners and admins of an org whose VAT return is due within days and whose
  // period is not locked yet are told, once per period.
  let closing = false;
  const closingSweep = async () => {
    if (closing) return;
    closing = true;
    try {
      const sent = await sweepPeriodClosing({ runtime: deps.runtime, workerDb: deps.workerDb, today: vietnamToday(new Date()) });
      if (sent > 0) console.log(`[period-closing] told ${sent}`);
    } catch (error) {
      console.error('[period-closing] sweep', error);
    } finally {
      closing = false;
    }
  };
  const closingTimer = deps.runtime.installed('finance') ? setInterval(() => void closingSweep(), PERIOD_CLOSING_SWEEP_MS) : null;
  if (closingTimer) void closingSweep();

  // Document-request 3-day reminder proposals (Wave 6A-1; Refs #10430): hourly internal sweep (zero egress)
  // queueing human-approved reminder cards for due next_remind_at requests without sending outbound email.
  let remindingDocRequests = false;
  const documentRequestReminderSweep = async () => {
    if (remindingDocRequests) return;
    remindingDocRequests = true;
    try {
      const done = await sweepFinanceDocumentRequestReminders({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (done.queued > 0) console.log(`[finance-document-request-reminders] queued ${done.queued} reminder(s) across ${done.orgs} org(s)`);
    } catch (error) {
      console.error('[finance-document-request-reminders] sweep', error instanceof Error ? error.name : 'error');
    } finally {
      remindingDocRequests = false;
    }
  };
  const documentRequestReminderTimer = deps.runtime.installed('finance')
    ? setInterval(() => void documentRequestReminderSweep(), DOCUMENT_REQUEST_REMINDER_SWEEP_MS)
    : null;
  if (documentRequestReminderTimer) void documentRequestReminderSweep();

  // Scheduled client report mail (#704): every 5 minutes, the schedules due queue their mails (sent by the mail queue).
  let reporting = false;
  const reportSweep = async () => {
    if (reporting) return;
    reporting = true;
    try {
      const ran = await sweepReportSchedules({ runtime: deps.runtime, workerDb: deps.workerDb });
      if (ran > 0) console.log(`[social-report-schedule] ran ${ran}`);
    } catch (error) {
      console.error(`[social-report-schedule] sweep: ${mailErrorCode(error)}`);
    } finally {
      reporting = false;
    }
  };
  const reportTimer = deps.runtime.installed('social') ? setInterval(() => void reportSweep(), REPORT_SCHEDULE_SWEEP_MS) : null;
  if (reportTimer) void reportSweep();

  // Blog feeds (#708): every quarter hour, the feeds due for their hourly read; new items become drafts.
  let readingFeeds = false;
  const feedSweep = async () => {
    if (readingFeeds) return;
    readingFeeds = true;
    try {
      const drafted = await sweepFeeds({ runtime: deps.runtime, workerDb: deps.workerDb, extract: deps.extract });
      if (drafted > 0) console.log(`[social-feeds] drafted ${drafted}`);
    } catch (error) {
      console.error('[social-feeds] sweep', error);
    } finally {
      readingFeeds = false;
    }
  };
  const feedTimer = deps.runtime.installed('social') ? setInterval(() => void feedSweep(), FEED_SWEEP_MS) : null;
  if (feedTimer) void feedSweep();

  // Social listening monitors (#9894 Slice 2): poll every 5 minutes (each source's 15-minute cooldown is enforced
  // in SQL by listening_sources_due; admin scanNow resets last_checked_at to NULL for immediate pickup).
  let sweepingListening = false;
  const listeningSweep = async () => {
    if (sweepingListening) return;
    sweepingListening = true;
    try {
      const done = await sweepSocialListening({ runtime: deps.runtime, workerDb: deps.workerDb, extract: deps.extract });
      if (done.rssInserted + done.ownedInserted > 0) {
        console.log(`[social-listening] rss=${done.rssInserted} owned=${done.ownedInserted} urgent=${done.urgent}`);
      }
    } catch (error) {
      console.error('[social-listening] sweep', error);
    } finally {
      sweepingListening = false;
    }
  };
  const listeningTimer = deps.runtime.installed('social') ? setInterval(() => void listeningSweep(), LISTENING_SWEEP_MS) : null;
  if (listeningTimer) void listeningSweep();

  // After a credential key rotation (#776), envelopes still sealed with the previous key are sealed again with the
  // current one, a batch at a time, until none is left; the log says how many remain.
  // The subject keys of people (#2643) go through the same sweep: only their wrapped data keys are wrapped again, in this worker's memory.
  let resealing = false;
  const resealSweep = async () => {
    if (resealing || !channels) return;
    resealing = true;
    try {
      const done = await resealCredentials({ runtime: deps.runtime, broker: channels.broker, workerDb: deps.workerDb });
      if (done.resealed + done.failed + done.leftActive + done.leftInactive + done.leftWaiting > 0) {
        console.log(
          `[credential-reseal] resealed ${done.resealed}, failed ${done.failed}; left under an older key: ${done.leftActive} active, ${done.leftInactive} to reconnect` +
            (done.leftWaiting > 0 ? `, ${done.leftWaiting} waiting for disabled modules (keep CREDENTIAL_KEY_PREVIOUS)` : ''),
        );
      }
      // Key ids and counts only (#1888): never a token or an envelope.
      for (const { level, line } of unopenableKeysLog(done.unopenable)) (level === 'error' ? console.error : console.warn)(line);
    } catch (error) {
      console.error('[credential-reseal] sweep', error instanceof Error ? error.name : typeof error);
    }
    try {
      if (deps.runtime.subjectKeyReseal) {
        const subjects = await resealSubjectKeys({ runtime: deps.runtime, workerDb: deps.workerDb });
        if (subjects.resealed + subjects.failed + subjects.left > 0) {
          console.log(`[subject-key-reseal] resealed ${subjects.resealed}, failed ${subjects.failed}; left under an older key: ${subjects.left}`);
        }
        for (const line of unopenableSubjectKeysLog(subjects.unopenable)) console.error(line);
      }
    } catch (error) {
      console.error('[subject-key-reseal] sweep', error instanceof Error ? error.name : typeof error);
    }
    try {
      if (channels.publishers && deps.publicUrl) {
        const webhooks = await rekeyTelegramWebhooks({
          runtime: deps.runtime,
          broker: channels.broker,
          workerDb: deps.workerDb,
          adapter: (provider: string) => (Object.hasOwn(channels.publishers ?? {}, provider) ? channels.publishers?.[provider]?.conversations : undefined),
          baseUrl: deps.publicUrl,
        });
        if (!webhooks.skipped && webhooks.rekeyed + webhooks.failed + webhooks.leftActive + webhooks.leftInactive > 0) {
          console.log(
            `[telegram-webhook-rekey] rekeyed ${webhooks.rekeyed}, failed ${webhooks.failed}; left under an older key: ${webhooks.leftActive} active, ${webhooks.leftInactive} to reconnect`,
          );
        }
      }
    } catch (error) {
      console.error('[telegram-webhook-rekey] sweep', error instanceof Error ? error.name : typeof error);
    } finally {
      resealing = false;
    }
  };
  const resealTimer = channels ? setInterval(() => void resealSweep(), RESEAL_SWEEP_MS) : null;
  if (resealTimer) {
    resealTimer.unref();
    void resealSweep();
  }

  let hrChatSweeping = false;
  const hrChatBroker = channels && channels.broker.id !== 'none' ? channels.broker : null;
  const hrChatSweep = async () => {
    if (hrChatSweeping || stopped) return;
    hrChatSweeping = true;
    try {
      await runHrChatSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        broker: hrChatBroker,
        publicUrl: deps.appUrl ?? deps.publicUrl ?? '',
      });
    } catch (error) {
      console.error('[hr-chat] sweep', error instanceof Error ? error.name : typeof error);
    } finally {
      hrChatSweeping = false;
    }
  };
  const hrChatTimer =
    deps.runtime.installed('hr') ? setInterval(() => void hrChatSweep(), 30_000) : null;
  if (hrChatTimer) {
    hrChatTimer.unref();
  }

  const HR_CHAT_REMINDERS_SWEEP_MS = 15 * 60_000;
  let hrChatRemindersSweeping = false;
  let hrChatRemindersCursorOrgId: string | null = null;
  const hrChatRemindersSweep = async () => {
    if (hrChatRemindersSweeping || stopped) return;
    hrChatRemindersSweeping = true;
    try {
      const totals = await runHrChatRemindersSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        cursorOrgId: hrChatRemindersCursorOrgId,
      });
      hrChatRemindersCursorOrgId = totals.nextCursorOrgId;
    } catch (error) {
      console.error('[hr-chat-reminders] sweep', error instanceof Error ? error.name : typeof error);
    } finally {
      hrChatRemindersSweeping = false;
    }
  };
  const hrChatRemindersTimer =
    deps.runtime.installed('hr')
      ? setInterval(() => void hrChatRemindersSweep(), HR_CHAT_REMINDERS_SWEEP_MS)
      : null;
  if (hrChatRemindersTimer) {
    hrChatRemindersTimer.unref();
  }

  let hrNotificationRemindersSweeping = false;
  let hrNotificationRemindersCursorOrgId: string | null = null;
  const hrNotificationRemindersSweep = async () => {
    if (hrNotificationRemindersSweeping || stopped) return;
    hrNotificationRemindersSweeping = true;
    try {
      const totals = await runHrNotificationRemindersSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        cursorOrgId: hrNotificationRemindersCursorOrgId,
        ...(deps.nativePush ? { onNotifiedOrg: (orgId) => void nativePushSweep(orgId) } : {}),
      });
      hrNotificationRemindersCursorOrgId = totals.nextCursorOrgId;
    } catch (error) {
      console.error('[hr-notification-reminders] sweep', error instanceof Error ? error.name : typeof error);
    } finally {
      hrNotificationRemindersSweeping = false;
    }
  };
  const hrNotificationRemindersTimer = deps.runtime.installed('hr')
    ? setInterval(() => void hrNotificationRemindersSweep(), HR_NOTIFICATION_REMINDERS_SWEEP_MS)
    : null;
  if (hrNotificationRemindersTimer) {
    hrNotificationRemindersTimer.unref();
  }

  let hrCertRenewalSweeping = false;
  let hrCertRenewalCursorOrgId: string | null = null;
  const hrCertRenewalSweep = async () => {
    if (hrCertRenewalSweeping || stopped) return;
    hrCertRenewalSweeping = true;
    try {
      const totals = await runHrCertificateRenewalSweep({
        runtime: deps.runtime,
        workerDb: deps.workerDb,
        cursorOrgId: hrCertRenewalCursorOrgId,
      });
      hrCertRenewalCursorOrgId = totals.nextCursorOrgId;
    } catch (error) {
      console.error('[hr-certificate-renewal] sweep', error instanceof Error ? error.name : typeof error);
    } finally {
      hrCertRenewalSweeping = false;
    }
  };
  const hrCertRenewalTimer = deps.runtime.installed('hr')
    ? setInterval(() => void hrCertRenewalSweep(), HR_CERTIFICATE_RENEWAL_SWEEP_MS)
    : null;
  if (hrCertRenewalTimer) {
    hrCertRenewalTimer.unref();
  }

  // Meetings (#2579): the shred references of meetings a person deleted are written to the archive store, and the ciphertext objects and file rows of every
  // deleted or expired meeting are removed, every minute; after a restore, the references delete again what the restore brought back (ADR-0017 section 8).
  // Each pass catches its own errors: a store that is down is tried again on the next one.
  let meetingsMaintaining = false;
  const shredRefSync = deps.archive ? createShredRefSync({ workerDb: deps.workerDb, store: deps.archive.store }) : null;
  const meetingsMaintenance = async () => {
    if (meetingsMaintaining) return;
    meetingsMaintaining = true;
    try {
      await shredRefSync?.pass();
      await sweepMeetingMedia({ runtime: deps.runtime, workerDb: deps.workerDb, store: deps.store });
    } catch (error) {
      console.error('[meetings-retention] sweep', error instanceof Error ? error.name : typeof error);
    } finally {
      meetingsMaintaining = false;
    }
  };
  const meetingsTimer = deps.runtime.installed('meetings') ? setInterval(() => void meetingsMaintenance(), MEETINGS_SWEEP_MS) : null;
  if (meetingsTimer) {
    meetingsTimer.unref();
    // At start: whatever a restore brought back is deleted again before the first sweep, which then removes what that left.
    void (async () => {
      if (deps.archive) {
        await replayShreds({ runtime: deps.runtime, workerDb: deps.workerDb, store: deps.archive.store }).catch((error: unknown) => {
          opsAlert('[shred-replay] ALERT the replay of the shred references failed at worker start; run main.ts shred-replay', error);
        });
      }
      // A restore also brings back what the retention shredded since its point: shred it again now, not at the next nightly run.
      await runMeetingsRetention({ runtime: deps.runtime, workerDb: deps.workerDb }).catch((error: unknown) => console.error('[meetings-retention]', error instanceof Error ? error.name : typeof error));
      await meetingsMaintenance();
    })();
  }

  // Channel tokens are renewed before they expire (S6.4), whatever module uses the channel.
  const refreshers = channels?.refreshers ?? {};
  let refreshing = false;
  const refreshSweep = async () => {
    if (refreshing || !channels) return;
    refreshing = true;
    try {
      const done = await refreshChannels({ runtime: deps.runtime, broker: channels.broker, workerDb: deps.workerDb, refreshers });
      if (done.refreshed + done.expired + done.failed > 0) console.log(`[channel-refresh] refreshed ${done.refreshed}, expired ${done.expired}, failed ${done.failed}`);
    } catch (error) {
      console.error('[channel-refresh] sweep', error);
    } finally {
      refreshing = false;
    }
  };
  const refreshTimer = Object.keys(refreshers).length > 0 ? setInterval(() => void refreshSweep(), REFRESH_SWEEP_MS) : null;
  void refreshSweep();

  // Pending external OAuth hub revocations for closed Social channels (#9255), checked cross-org before calling the hub.
  const hubRevoker = channels?.oauthHubRevoker;
  let hubRevoking = false;
  const hubRevokeSweep = async () => {
    if (hubRevoking || stopped || !hubRevoker) return;
    hubRevoking = true;
    try {
      const done = await sweepChannelHubRevokes({ runtime: deps.runtime, workerDb: deps.workerDb, revoker: hubRevoker });
      if (done.revoked + done.gone + done.shared + done.retried > 0) {
        console.log(`[channel-hub-revoke] revoked ${done.revoked}, gone ${done.gone}, shared ${done.shared}, retried ${done.retried}`);
      }
    } catch (error) {
      console.error('[channel-hub-revoke] sweep', error instanceof Error ? error.name : typeof error);
    } finally {
      hubRevoking = false;
    }
  };
  const hubRevokeTimer = hubRevoker ? setInterval(() => void hubRevokeSweep(), HUB_REVOKE_SWEEP_MS) : null;
  hubRevokeTimer?.unref();
  void hubRevokeSweep();

  // Outside calendars (#2123, #1374): the busy times of every active connection are read every 15 minutes, a sweep at a
  // time across worker processes. The adapters are the deployment's; with none on, nothing runs.
  const calendars = channels?.calendars ?? {};
  const calendarWriteBackOn = Object.keys(calendars).length > 0;
  // A session advisory lock on one connection of the worker's pool, so two worker processes never sweep at once.
  const calendarExclusive = <T>(run: () => Promise<T>) =>
    deps.workerDb.connection().execute(async (db) => {
      const { rows } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('crove.calendar-sync', 0)) AS locked`.execute(db);
      if (!rows[0]?.locked) return { ran: false as const };
      try {
        return { ran: true as const, value: await run() };
      } finally {
        await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended('crove.calendar-sync', 0))`.execute(db);
      }
    });
  // The same, for one connection's write-back (the sweep's batch and the booking-event job's), so a write and a delete of one
  // event never cross: the lock is taken for the plan, the provider calls and their records.
  const calendarConnectionLock = <T>(connectionId: string, run: () => Promise<T>) =>
    deps.workerDb.connection().execute(async (db) => {
      const key = `crove.calendar-writeback:${connectionId}`;
      const { rows } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended(${key}, 0)) AS locked`.execute(db);
      if (!rows[0]?.locked) return { ran: false as const };
      try {
        return { ran: true as const, value: await run() };
      } finally {
        await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended(${key}, 0))`.execute(db);
      }
    });
  let calendarSyncing = false;
  // 'ran', 'retry' (a connection failed passingly and the next sweep takes it up again), 'busy' (another worker process holds the sweep) or 'skipped' (this process is
  // sweeping already, or has no calendar adapters).
  const calendarSweep = async (): Promise<'ran' | 'retry' | 'busy' | 'skipped'> => {
    if (calendarSyncing || !channels) return 'skipped';
    calendarSyncing = true;
    try {
      const done = await syncCalendars({ runtime: deps.runtime, broker: channels.broker, workerDb: deps.workerDb, adapters: calendars, exclusive: calendarExclusive, lockConnection: calendarConnectionLock });
      if (done.synced + done.expired + done.retry + done.disconnected + done.orphansDropped > 0) console.log(`[calendar-sync] synced ${done.synced}, expired ${done.expired}, to retry ${done.retry}, disconnected ${done.disconnected}, orphans dropped ${done.orphansDropped}`);
      return done.busy ? 'busy' : done.retry > 0 ? 'retry' : 'ran';
    } catch (error) {
      console.error('[calendar-sync] sweep', error instanceof Error ? error.name : typeof error);
      // A sweep that threw has served no one: a booking job's request for it is kept and tried again (the periodic timer ignores the answer).
      return 'retry';
    } finally {
      calendarSyncing = false;
    }
  };
  // A sweep a booking job asks for (below), at most one a minute from the start of the last one. A request is kept until a sweep has run for it: one made inside the
  // minute, or while this process (or another worker process) is sweeping, waits for its turn instead of being dropped, and any number of requests while one waits are
  // one sweep. It gives up after about ten minutes from the latest request (each request moves the limit, so one made near it is still served), when the 15 minute
  // sweep has come round anyway.
  const SWEEP_ASK_MIN_MS = 60_000;
  const SWEEP_ASK_GIVE_UP_MS = 10 * 60_000;
  let calendarSweepAskedAt = 0;
  let calendarSweepWanted = false;
  let calendarSweepWaiting = false;
  let calendarSweepUntil = 0;
  const askCalendarSweep = () => {
    calendarSweepWanted = true;
    calendarSweepUntil = Date.now() + SWEEP_ASK_GIVE_UP_MS;
    if (calendarSweepWaiting) return;
    calendarSweepWaiting = true;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    void (async () => {
      try {
        while (calendarSweepWanted && Date.now() < calendarSweepUntil) {
          const wait = calendarSweepAskedAt + SWEEP_ASK_MIN_MS - Date.now();
          if (wait > 0) {
            await pause(wait);
            continue;
          }
          if (calendarSyncing) {
            await pause(2_000);
            continue;
          }
          calendarSweepWanted = false;
          calendarSweepAskedAt = Date.now();
          const result = await calendarSweep();
          if (result !== 'ran') {
            calendarSweepWanted = true;
            await pause(result === 'skipped' ? 2_000 : 10_000);
          }
        }
      } finally {
        calendarSweepWaiting = false;
      }
    })();
  };
  // Also with no adapter on: a member's disconnect is finished (the grant revoked, or given up on after three days, and the
  // sealed token removed) whatever the server has configured.
  const calendarTimer = channels ? setInterval(() => void calendarSweep(), CALENDAR_SYNC_SWEEP_MS) : null;
  calendarTimer?.unref();
  void calendarSweep();

  // Periodic 2-way sales rep mailbox delta sync + removed-member orphan cleanup (#13111, Wave J4).
  let repMailboxSweeping = false;
  const repMailboxSweep = async () => {
    if (repMailboxSweeping || !deps.runtime.installed('crm')) return;
    repMailboxSweeping = true;
    try {
      const done = await syncDueRepMailboxes({
        runtime: deps.runtime,
        broker: wakeBroker ?? null,
        workerDb: deps.workerDb,
      });
      if (done.synced + done.disconnected + done.orphansDropped + done.failed > 0) {
        console.log(
          `[rep-mailbox-sync] synced ${done.synced}, disconnected ${done.disconnected}, orphans dropped ${done.orphansDropped}, failed ${done.failed}`,
        );
      }
    } catch (error) {
      console.error('[rep-mailbox-sync] sweep', error instanceof Error ? error.name : typeof error);
    } finally {
      repMailboxSweeping = false;
    }
  };
  const repMailboxTimer = deps.runtime.installed('crm') ? setInterval(() => void repMailboxSweep(), CALENDAR_SYNC_SWEEP_MS) : null;
  repMailboxTimer?.unref();

  // A booking confirmed, moved or cancelled (#2124): the events of the org's write-back connections are made to match at once,
  // from a job the relay queues, instead of at the next sweep (which stays as the backstop and does the token renewals).
  if (channels && calendarWriteBackOn) {
    await boss.work<CalendarWriteBackJob>(QUEUES.calendarWriteback, { batchSize: 1 }, async ([job]) => {
      if (!job) return;
      // A connection the sweep or another job is working on is tried again a few times, so a booking that committed after their
      // plan was read is still written; held longer than that, the sweep that holds it comes back within 15 minutes.
      for (let attempt = 1; ; attempt++) {
        const done = await runCalendarWriteBack({ runtime: deps.runtime, broker: channels.broker, adapters: channels.calendars ?? {}, lockConnection: calendarConnectionLock }, job.data);
        // A connection whose token is about to run out is left to the sweep, which renews it: asked for now instead of within 15 minutes, because the write of a
        // booking's Google Meet (C7, #1375) would otherwise miss the few minutes the booking waits for it. The sweep is the one that renews and writes, so nothing
        // crosses it; a sweep already running is waited for first, since it may have passed the connection.
        if (done.expiring > 0) askCalendarSweep();
        if (done.busy === 0 || attempt >= CALENDAR_WRITEBACK_BUSY_TRIES) break;
        await new Promise((resolve) => setTimeout(resolve, CALENDAR_WRITEBACK_BUSY_WAIT_MS));
      }
    });
  }

  // Sizes of Social images uploaded before sizes were read at upload (#668): a batch every 10 minutes, a round a day.
  const sizes = { after: null as string | null, pausedUntil: 0 };
  let sizing = false;
  const sizeSweep = async () => {
    if (sizing) return;
    sizing = true;
    try {
      const done = await backfillImageSizes({ runtime: deps.runtime, workerDb: deps.workerDb, store: deps.store }, sizes);
      if (done.recorded + done.unreadable > 0) console.log(`[image-size] recorded ${done.recorded}, unreadable ${done.unreadable}`);
    } catch (error) {
      console.error('[image-size] sweep', error);
    } finally {
      sizing = false;
    }
  };
  const sizeTimer = deps.runtime.installed('social') ? setInterval(() => void sizeSweep(), IMAGE_SIZE_SWEEP_MS) : null;
  if (sizeTimer) void sizeSweep();

  // Reclassify pre-#13671 inline raster attachments whose Content-ID is unused in HTML (#14231): a batch every 10 minutes, a round a day.
  const mailInlineReclassifyState: MailInlineReclassifyState = {
    afterMessageId: null,
    pausedUntil: 0,
    failures: new Map(),
  };
  let mailInlineReclassifying = false;
  const mailInlineReclassifySweep = async () => {
    if (mailInlineReclassifying) return;
    mailInlineReclassifying = true;
    try {
      const done = await reclassifyUnusedMailInlineImages(
        { runtime: deps.runtime, workerDb: deps.workerDb, store: deps.store },
        mailInlineReclassifyState,
      );
      if (done.reclassified > 0 || done.skipped > 0) {
        console.log(
          `[mail-inline-reclassify] reclassified ${done.reclassified} attachment(s) in ${done.messages} message(s), skipped ${done.skipped}`,
        );
      }
    } catch (error) {
      console.error('[mail-inline-reclassify] sweep', error instanceof Error ? error.name : 'unknown');
    } finally {
      mailInlineReclassifying = false;
    }
  };
  const mailInlineReclassifyTimer = ludyMail
    ? setInterval(() => void mailInlineReclassifySweep(), MAIL_INLINE_RECLASSIFY_SWEEP_MS)
    : null;
  if (mailInlineReclassifyTimer) void mailInlineReclassifySweep();

  // Backfill extracted PDF page text for Contract Vault FTS (#6023): a batch every 10 minutes.
  const vaultBackfillState: SignVaultBackfillState = {
    afterOrgId: null,
    afterEnvelopeId: null,
    afterDocIndex: null,
    pausedUntil: 0,
  };
  let vaultBackfilling = false;
  const vaultBackfillSweep = async () => {
    if (vaultBackfilling) return;
    vaultBackfilling = true;
    try {
      const done = await backfillSignVaultPageText(
        { runtime: deps.runtime, workerDb: deps.workerDb, store: deps.store, extract: deps.extract },
        vaultBackfillState,
      );
      if (done.indexed + done.unreadable > 0) {
        console.log(`[sign-vault-backfill] indexed ${done.indexed}, unreadable ${done.unreadable}`);
      }
    } catch (error) {
      console.error('[sign-vault-backfill] sweep', error);
    } finally {
      vaultBackfilling = false;
    }
  };
  const vaultBackfillTimer = deps.runtime.installed('sign')
    ? setInterval(() => void vaultBackfillSweep(), SIGN_VAULT_BACKFILL_SWEEP_MS)
    : null;
  if (vaultBackfillTimer) void vaultBackfillSweep();

  // Retention holds on evidence files (#1009): every 5 minutes, the posted files whose hold is missing or too short.
  const evidenceLockDays = deps.evidenceLockDays ?? 0;
  const holdState = { unavailableReportedAt: 0 };
  let holding = false;
  const holdSweep = async () => {
    if (holding) return;
    holding = true;
    try {
      const done = await runEvidenceHolds({ runtime: deps.runtime, workerDb: deps.workerDb, store: deps.store }, evidenceLockDays, holdState);
      if (done.held + done.failed > 0) console.log(`[evidence-hold] held ${done.held}, failed ${done.failed}`);
    } catch (error) {
      opsAlert('[evidence-hold] ALERT sweep failed; the error is in the worker log', error);
    } finally {
      holding = false;
    }
  };
  const holdTimer = evidenceLockDays > 0 && deps.store.holds && deps.runtime.installed('finance') ? setInterval(() => void holdSweep(), EVIDENCE_HOLD_SWEEP_MS) : null;
  if (holdTimer) void holdSweep();
  else if (evidenceLockDays > 0 && !deps.store.holds) console.warn('[evidence-hold] the file store has no per-object retention (local disk): posted files get no retention hold');

  // Metrics of published posts (S8): every 15 minutes, the variants whose last capture is older than 6 hours.
  let measuring = false;
  const metricsSweep = async () => {
    if (measuring || publishing.size === 0 || !channels) return;
    measuring = true;
    try {
      const done = await sweepMetrics({ runtime: deps.runtime, broker: channels.broker, workerDb: deps.workerDb, publishers });
      if (done.recorded > 0) console.log(`[social-metrics] recorded ${done.recorded}, skipped ${done.skipped}`);
    } catch (error) {
      console.error('[social-metrics] sweep', error);
    } finally {
      measuring = false;
    }
  };
  const metricsTimer = publishing.size > 0 ? setInterval(() => void metricsSweep(), METRICS_SWEEP_MS) : null;

  // Account growth (#645): every hour, the channels with no snapshot for today (UTC) get one.
  let counting = false;
  const accountSweep = async () => {
    if (counting || publishing.size === 0 || !channels) return;
    counting = true;
    try {
      const done = await sweepAccounts({ runtime: deps.runtime, broker: channels.broker, workerDb: deps.workerDb, publishers });
      if (done.recorded > 0) console.log(`[social-accounts] recorded ${done.recorded}, skipped ${done.skipped}`);
    } catch (error) {
      console.error('[social-accounts] sweep', error);
    } finally {
      counting = false;
    }
  };
  const accountTimer = publishing.size > 0 ? setInterval(() => void accountSweep(), ACCOUNT_SWEEP_MS) : null;
  void accountSweep();

  // Posts published outside Ludy (#1054): every 15 minutes, the channels not listed for 6 hours are listed again, and
  // the posts brought in whose counts are older than 6 hours are measured.
  let bringing = false;
  const externalSweep = async () => {
    if (bringing || publishing.size === 0 || !channels) return;
    bringing = true;
    try {
      const done = await sweepExternalPosts({ runtime: deps.runtime, broker: channels.broker, workerDb: deps.workerDb, publishers });
      if (done.imported + done.measured + done.expired > 0) console.log(`[social-external] listed ${done.imported}, measured ${done.measured}, expired ${done.expired}, skipped ${done.skipped}`);
    } catch (error) {
      console.error('[social-external] sweep', error);
    } finally {
      bringing = false;
    }
  };
  const externalTimer = publishing.size > 0 ? setInterval(() => void externalSweep(), EXTERNAL_SWEEP_MS) : null;
  // Once at start too, as the account sweep does, so a restart does not wait a whole period.
  void externalSweep();

  // TikTok posts that get their public id later (#1475): every 15 minutes, the published TikTok posts still waiting for
  // their id after moderation, or for the creator to post their inbox draft, are asked about again (a status read only).
  let lateChecking = false;
  const lateIdSweep = async () => {
    if (lateChecking || !publishing.has('tiktok') || !channels) return;
    lateChecking = true;
    try {
      const done = await sweepLateIds({ runtime: deps.runtime, broker: channels.broker, workerDb: deps.workerDb, publishers });
      if (done.checked + done.expired > 0) console.log(`[social-late-ids] checked ${done.checked}, settled ${done.settled}, expired ${done.expired}, skipped ${done.skipped}`);
    } catch (error) {
      console.error('[social-late-ids] sweep', error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
    } finally {
      lateChecking = false;
    }
  };
  const lateIdTimer = publishing.has('tiktok') ? setInterval(() => void lateIdSweep(), LATE_ID_SWEEP_MS) : null;
  if (lateIdTimer) void lateIdSweep();

  // A team chat alert (#863) for an outbox event, queued best effort on pg-boss's own connection, outside the relay
  // batch's transaction, where a failed insert would abort the batch: a failure here is logged and never rolls the claim
  // back, so it holds up neither the relay nor the notices. A batch relayed again within the same singletonSeconds slot
  // does not queue it twice, since the slot refuses the second job (#1705); slots follow the clock, as before.
  const queueChatAlert = (row: OutboxRow, test: boolean) =>
    boss
      .send(QUEUES.socialChatAlert, { orgId: row.org_id, eventId: row.event_id, ...(test ? { test: true as const } : {}) } satisfies AgentDispatchJob & { test?: true }, {
        singletonKey: jobKey(row.org_id, QUEUES.socialChatAlert, test ? 'test' : row.event_id),
        singletonSeconds: test ? CHAT_ALERT_TEST_SINGLETON_SECONDS : CHAT_ALERT_SINGLETON_SECONDS,
        retryLimit: 0,
      })
      .catch((error: unknown) => console.error(`[social-chat-alert] event ${row.event_id.slice(0, 8)}: not queued (${error instanceof Error ? error.name : typeof error})`));

  const CONVERSATION_SYNC_SWEEP_INTERVAL_MS = 15_000;
  const balanceConfirmTriageAttempts = new Map<string, BalanceConfirmTriageAttempt>();
  let lastConversationSyncAt = 0;
  let running = false;
  const relay = async () => {
    if (running || stopped) return;
    running = true;
    try {
      for (;;) {
        // How many events the claim took, parked ones included: a full claim means more may wait, whatever the batch parked.
        let claimedCount = 0;
        const settledBalanceConfirmEvents = new Set<string>();
        const sent = await relayBatch(deps.workerDb, boss, async (trx) => {
          const { rows: claimed } = await sql<OutboxRow>`SELECT * FROM ludy_kernel.outbox_claim(100)`.execute(trx);
          claimedCount = claimed.length;
          // The events of an app that is off for the org wait (ADR-0053, C3b): they leave the outbox with this claim and are parked in the same transaction, with no job
          // queued; the held sweep puts them back once the app is on. One fresh read per org and app for the batch.
          const plan = await planHolds(claimed, (orgId, app) => deps.runtime.appOn(orgId, app, { fresh: true }), (app) => deps.runtime.installed(app));
          if (plan.held.length > 0) {
            await holdEvents(trx, plan.held);
            for (const key of new Set(plan.held.map((h) => `${h.row.org_id.slice(0, 8)}:${h.app}`))) console.warn(`[relay] events of org ${key.split(':')[0]} wait: ${key.split(':')[1]} is off`);
          }
          const rows = plan.rest;
          const priorities = finance ? await extractPriorities(trx, rows) : new Map<OutboxRow, number>();
          // Ludy Flows (#13408): look up enabled matching flows per unique (org_id, trigger_event) pair per relay batch.
          const matchingFlowsByEvent = new Map<string, string[]>();
          const flowLookupCache = new Map<string, string[]>();
          for (const row of rows) {
            if (!FLOW_EVENT_TRIGGER_SET.has(row.type)) continue;
            const cacheKey = `${row.org_id}:${row.type}`;
            let flowIds = flowLookupCache.get(cacheKey);
            if (flowIds === undefined) {
              const { rows: matchedFlows } = await sql<{ flow_id: string }>`
                SELECT flow_id
                FROM ludy_kernel.automation_matching_flows(${row.org_id}::uuid, ${row.type}::text)`.execute(trx);
              flowIds = matchedFlows.map((m) => m.flow_id);
              flowLookupCache.set(cacheKey, flowIds);
            }
            if (flowIds.length > 0) {
              matchingFlowsByEvent.set(row.event_id, flowIds);
            }
          }
          // A failed send rolls back the claim and the batch is relayed again. Each row's step gets `boss` on the claim's
          // transaction (relayBatch, #1705), shadowing the worker's own on purpose, so every job it sends rolls back with
          // the claim and none is queued twice.
          return rows.map(
            (row) => relayStep(row, async (boss: JobSender) => {
              const matchedFlowIds = matchingFlowsByEvent.get(row.event_id);
              if (matchedFlowIds && matchedFlowIds.length > 0) {
                const rawRunId =
                  row.type === 'hr.payslip.published'
                    ? (row.payload.runId ?? row.payload.run_id)
                    : null;
                const flowRunKey =
                  typeof rawRunId === 'string' &&
                  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawRunId)
                    ? `hr.payslip.published:${rawRunId.toLowerCase()}`
                    : row.event_id;
                for (const flowId of matchedFlowIds) {
                  await boss.send(
                    QUEUES.automationFlowRun,
                    {
                      orgId: row.org_id,
                      flowId,
                      triggerEventId: row.event_id,
                      triggerEventType: row.type as FlowEventTriggerEvent,
                      rawPayload: row.payload,
                      ...(flowRunKey !== row.event_id ? { idempotencyKey: flowRunKey } : {}),
                      ...(row.actor_id ? { triggerActorUserId: row.actor_id } : {}),
                    } satisfies AutomationFlowRunJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.automationFlowRun, `${flowId}:${flowRunKey}`),
                      retryLimit: AGENT_RETRY_LIMIT,
                      retryDelay: 10,
                      retryBackoff: true,
                    },
                  );
                }
              }
              if (
                !finance &&
                (row.type === 'kernel.file.ingested' ||
                  row.type === 'kernel.file.reextract_requested' ||
                  row.type === 'finance.portal_list.import_requested' ||
                  row.type === 'finance.misa_master_catalog.sync_requested' ||
                  row.type === 'finance.archive_requested' ||
                  row.type === 'finance.closing_dossier.render_queued')
              ) {
                return null;
              }
              if (row.type === 'finance.misa_master_catalog.sync_requested') {
                const legalEntityId = String(row.payload.legalEntityId);
                const catalogSlot = String(row.payload.catalogSlot) as MisaCatalogSyncJob['catalogSlot'];
                const fileId = String(row.payload.fileId);
                const requestedAt =
                  typeof row.payload.requestedAt === 'string' ? row.payload.requestedAt : undefined;
                const keySuffix = requestedAt ? `${legalEntityId}:${catalogSlot}:${fileId}:${requestedAt}` : `${legalEntityId}:${catalogSlot}:${fileId}`;
                return boss.send(
                  QUEUES.misaCatalogSync,
                  {
                    orgId: row.org_id,
                    legalEntityId,
                    catalogSlot,
                    fileId,
                    ...(requestedAt ? { requestedAt } : {}),
                  } satisfies MisaCatalogSyncJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.misaCatalogSync, keySuffix),
                    retryLimit: MISA_CATALOG_SYNC_RETRY_LIMIT,
                    retryDelay: 20,
                    retryBackoff: true,
                  },
                );
              }
              if (row.type === 'finance.closing_dossier.render_queued') {
                const jobId = String(row.payload.jobId);
                const period = String(row.payload.period);
                const legalEntityId = String(row.payload.legalEntityId);
                return boss.send(
                  QUEUES.closingDossierPdf,
                  { orgId: row.org_id, targetKind: 'closing_dossier_pdf', jobId, period, legalEntityId } satisfies ClosingDossierPdfJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.closingDossierPdf, jobId),
                    retryLimit: CLOSING_DOSSIER_RETRY_LIMIT,
                    retryDelay: 10,
                    retryBackoff: true,
                  },
                );
              }
              if (row.type === 'finance.portal_list.import_requested') {
                const listId = String(row.payload.listId);
                return boss.send(QUEUES.portalList, { orgId: row.org_id, listId } satisfies PortalListJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.portalList, listId),
                  retryLimit: PORTAL_LIST_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              if (row.type === 'finance.archive_requested') {
                const year = Number(row.payload.year);
                const requestCommandId = typeof row.payload.requestCommandId === 'string' ? row.payload.requestCommandId : null;
                return boss.send(QUEUES.yearArchive, { orgId: row.org_id, year, requestCommandId } satisfies YearArchiveJob, {
                  // One build per org and year queued or running at a time.
                  singletonKey: jobKey(row.org_id, QUEUES.yearArchive, String(year)),
                  retryLimit: YEAR_ARCHIVE_RETRY_LIMIT,
                  retryDelay: 60,
                  retryBackoff: true,
                });
              }
              if (row.type === 'kernel.file.ingested' || row.type === 'kernel.file.reextract_requested') {
                return sendExtractJob(boss, row, priorities.get(row) ?? 0);
              }
              if (row.type === 'kernel.org.export_requested') {
                const exportJob = await boss.send(QUEUES.orgExport, { orgId: row.org_id } satisfies OrgExportJob, {
                  // One export per org queued or running at a time; a request while one runs is not queued twice.
                  singletonKey: jobKey(row.org_id, QUEUES.orgExport, 'org'),
                  retryLimit: ORG_EXPORT_RETRY_LIMIT,
                  retryDelay: 60,
                  retryBackoff: true,
                });
                if (ludyMail) {
                  await boss.send(
                    QUEUES.mailHostedRevoke,
                    { kind: 'org_offboard_suspend', orgId: row.org_id } satisfies MailHostedRevokeJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.mailHostedRevoke, 'org-offboard'),
                      retryLimit: 12,
                      retryDelay: 60,
                      retryBackoff: true,
                    },
                  );
                }
                return exportJob;
              }
              // A person asked for a first comment again (#587): on the channel's publish queue, keyed apart from its
              // publish job.
              if (row.type === 'social.comment.retry_requested') {
                const provider = String(row.payload.provider);
                const variantId = String(row.payload.variant_id);
                if (!SOCIAL_PUBLISH_QUEUES.includes(socialPublishQueue(provider))) {
                  console.warn(`[social-comment] no publish queue for provider ${provider.slice(0, 32)}, variant ${variantId.slice(0, 8)}: retry dropped`);
                  return null;
                }
                const after = typeof row.payload.after === 'string' ? row.payload.after : null;
                return boss.send(socialPublishQueue(provider), { orgId: row.org_id, variantId, provider, comment: true, after } satisfies SocialPublishJob, {
                  singletonKey: jobKey(row.org_id, socialPublishQueue(provider), `${variantId}:comment:${after ?? '-'}`),
                  retryLimit: 0,
                });
              }
              // A person asked for the rest of a thread again (#742): like a comment retry, keyed apart.
              if (row.type === 'social.thread.retry_requested') {
                const provider = String(row.payload.provider);
                const variantId = String(row.payload.variant_id);
                if (!SOCIAL_PUBLISH_QUEUES.includes(socialPublishQueue(provider))) {
                  console.warn(`[social-thread] no publish queue for provider ${provider.slice(0, 32)}, variant ${variantId.slice(0, 8)}: retry dropped`);
                  return null;
                }
                const after = typeof row.payload.after === 'string' ? row.payload.after : null;
                return boss.send(socialPublishQueue(provider), { orgId: row.org_id, variantId, provider, thread: true, after } satisfies SocialPublishJob, {
                  singletonKey: jobKey(row.org_id, socialPublishQueue(provider), `${variantId}:thread:${after ?? '-'}`),
                  retryLimit: 0,
                });
              }
              // A person asked for a published post to come down (#860): one job per ask, keyed by the call it saw.
              if (social && row.type === 'social.variant.remove_requested') {
                const provider = String(row.payload.provider);
                const variantId = String(row.payload.variant_id);
                const after = typeof row.payload.after === 'string' ? row.payload.after : null;
                const removal = boss.send(QUEUES.socialRemove, { orgId: row.org_id, variantId, provider, after } satisfies SocialRemoveJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.socialRemove, `${variantId}:remove:${after ?? '-'}`),
                  retryLimit: 0,
                });
                if (row.payload.scheduled !== true) return removal;
                // A planned takedown (#861), which nobody watches, also gets its watch (#937): once the ask is stale, it
                // tells the owners and admins if the job never recorded an answer. It never calls the platform, so it
                // may run again.
                return Promise.all([
                  removal,
                  boss.send(QUEUES.socialRemove, { orgId: row.org_id, variantId, provider, after, watch: true } satisfies SocialRemoveJob, {
                    singletonKey: jobKey(row.org_id, QUEUES.socialRemove, `${variantId}:remove-watch:${after ?? '-'}`),
                    startAfter: new Date(Date.now() + REMOVE_WATCH_AFTER_MS),
                    retryLimit: REMOVE_WATCH_RETRY_LIMIT,
                    retryDelay: 60,
                    retryBackoff: true,
                  }),
                ]);
              }
              // A person asked for a published post's text to be corrected (#1223): one job per ask, keyed by the call it saw.
              // Transient pre-call failures (for example a store outage signing a media URL, #2201) retry with backoff.
              if (social && row.type === 'social.variant.edit_requested') {
                const provider = String(row.payload.provider);
                const variantId = String(row.payload.variant_id);
                const after = typeof row.payload.after === 'string' ? row.payload.after : null;
                return boss.send(QUEUES.socialEdit, { orgId: row.org_id, variantId, provider, after } satisfies SocialEditJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.socialEdit, `${variantId}:edit:${after ?? '-'}`),
                  retryLimit: MAX_EDIT_AUTO_ATTEMPTS - 1,
                  retryDelay: 15,
                  retryBackoff: true,
                });
              }
              // A channel's options for the composer (#1120): read by the worker with the channel's token.
              if (social && row.type === 'social.channel_option.requested') {
                const optionId = String(row.payload.option_id);
                return boss.send(QUEUES.socialChannelOption, { orgId: row.org_id, optionId } satisfies ChannelOptionJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.socialChannelOption, optionId),
                  retryLimit: CHANNEL_OPTION_RETRY_LIMIT,
                  retryDelay: 10,
                  retryBackoff: true,
                });
              }
              if (social && row.type === 'social.channel_avatars.sync_requested') {
                const rawIds = Array.isArray(row.payload.connection_ids) ? row.payload.connection_ids : [];
                const connectionIds = rawIds.filter((id): id is string => typeof id === 'string').slice(0, CHANNEL_AVATAR_SYNC_BATCH_MAX);
                return boss.send(
                  QUEUES.socialChannelAvatar,
                  { orgId: row.org_id, ...(connectionIds.length > 0 ? { connectionIds } : {}) } satisfies ChannelAvatarJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.socialChannelAvatar, row.event_id),
                    retryLimit: 2,
                    retryDelay: 15,
                    retryBackoff: true,
                  },
                );
              }
              // A member who left or changed role (#1382): their booking feed stops when they host no more. Queued
              // beside whatever else the event starts (Social revokes its links from the same event).
              if (crm && (row.type === 'kernel.member.removed' || row.type === 'kernel.member.role_changed')) {
                await boss.send(QUEUES.crmBooking, { orgId: row.org_id, memberEventId: row.event_id } satisfies BookingJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmBooking, `member:${row.event_id}`),
                  retryLimit: BOOKING_RETRY_LIMIT,
                  retryDelay: 2,
                  retryBackoff: true,
                });
              }
              // A member who left (#13487, Refs #13355): revoke their private Ludy Mail mailboxes and shared memberships even while Mail is off.
              if (ludyMail && row.type === 'kernel.member.removed') {
                const userId = String(row.payload.userId ?? row.payload.user_id ?? '');
                if (userId) {
                  await boss.send(
                    QUEUES.mailRevoke,
                    { orgId: row.org_id, userId } satisfies MailRevokeJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.mailRevoke, userId),
                      retryLimit: 3,
                      retryDelay: 5,
                      retryBackoff: true,
                    },
                  );
                }
              }
              // Durable Stalwart principal revocation before releasing a 7-day failing hosted domain claim (#13566, Refs #13355).
              if (ludyMail && row.type === 'mail.hosted_domain.claim_release_requested') {
                const hostedDomainId = String(row.payload.hostedDomainId ?? '');
                if (hostedDomainId) {
                  await boss.send(
                    QUEUES.mailHostedRevoke,
                    { kind: 'domain_claim_release', orgId: row.org_id, hostedDomainId } satisfies MailHostedRevokeJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.mailHostedRevoke, `domain:${hostedDomainId}`),
                      retryLimit: 12,
                      retryDelay: 60,
                      retryBackoff: true,
                    },
                  );
                }
              }
              // Durable Stalwart credential rotation (and zero-member suspension) when a member leaves (#13566, Refs #13355).
              if (ludyMail && row.type === 'mail.hosted_mailbox.member_offboard_revoke_requested') {
                const userId = String(row.payload.userId ?? '');
                const mailboxIds = Array.isArray(row.payload.mailboxIds)
                  ? row.payload.mailboxIds.filter((id): id is string => typeof id === 'string')
                  : [];
                const suspendMailboxIds = Array.isArray(row.payload.suspendMailboxIds)
                  ? row.payload.suspendMailboxIds.filter((id): id is string => typeof id === 'string')
                  : [];
                if (userId && mailboxIds.length > 0) {
                  await boss.send(
                    QUEUES.mailHostedRevoke,
                    {
                      kind: 'member_offboard',
                      orgId: row.org_id,
                      userId,
                      mailboxIds,
                      suspendMailboxIds,
                    } satisfies MailHostedRevokeJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.mailHostedRevoke, `member:${row.event_id}`),
                      retryLimit: 12,
                      retryDelay: 60,
                      retryBackoff: true,
                    },
                  );
                }
              }
              // The recorder asked for a meeting to be transcribed (#2578, M4b): ids only in the job. With no provider here the run stays running until it expires
              // (the command refuses to start one when transcription is off, so this only happens when a deployment turned it off after the click).
              if (deps.runtime.installed('meetings') && deps.meetingsTranscribe && deps.channels?.broker && row.type === 'meetings.transcript.requested') {
                const transcribeJob: MeetingsTranscribeJob = { orgId: row.org_id, meetingId: String(row.payload.meetingId), runId: String(row.payload.runId), agentId: String(row.payload.agentId) };
                await boss.send(QUEUES.meetingsTranscribe, transcribeJob, { singletonKey: jobKey(row.org_id, QUEUES.meetingsTranscribe, transcribeJob.runId), retryLimit: 0, expireInSeconds: 4 * 3600 });
              }
              // Post-call verified complete audio arrived (#13450): enqueue idempotent auto-transcribe (+ private auto-summary chain) carrying org/meeting ids only;
              // recovery joins (complete: false) are skipped so audio_used_at stays unset and a late complete upload can still replace the joined audio (#3187).
              if (deps.runtime.installed('meetings') && deps.meetingsTranscribe && deps.channels?.broker && row.type === 'meetings.media.recorded' && shouldAutoTranscribeRecordedMedia(row.payload)) {
                const meetingId = String(row.payload.meetingId);
                const autoJob: MeetingsTranscribeJob = { orgId: row.org_id, meetingId, autoStart: true };
                await boss.send(QUEUES.meetingsTranscribe, autoJob, { singletonKey: jobKey(row.org_id, QUEUES.meetingsTranscribe, `auto:${meetingId}`), retryLimit: 0, expireInSeconds: 4 * 3600 });
              }
              // A member uploaded a .docx or .pdf transcript (#7688): ids, the kind and the size in the job, never the file or its name. Like every meetings event it is dropped, not parked, while Meetings is off.
              if (deps.runtime.installed('meetings') && row.type === 'meetings.transcript_extract.queued') {
                const extractJob: MeetingsTranscriptExtractJob = {
                  orgId: row.org_id,
                  jobId: String(row.payload.jobId),
                  storageKey: String(row.payload.storageKey),
                  kind: row.payload.kind === 'pdf' ? 'pdf' : 'docx',
                  sha256: String(row.payload.sha256),
                  sizeBytes: Number(row.payload.sizeBytes),
                };
                await boss.send(QUEUES.meetingsTranscriptExtract, extractJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.meetingsTranscriptExtract, extractJob.jobId),
                  retryLimit: MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT,
                });
              }
              // A window of the live notes the recorder's tick asked for (#3110): ids and the window's bounds only.
              if (deps.runtime.installed('meetings') && deps.meetingsTranscribe && deps.channels?.broker && row.type === 'meetings.live_notes.requested') {
                const liveJob: MeetingsLiveNotesJob = {
                  orgId: row.org_id,
                  meetingId: String(row.payload.meetingId),
                  runId: String(row.payload.runId),
                  agentId: String(row.payload.agentId),
                  afterSeq: Number(row.payload.afterSeq),
                  pieces: Number(row.payload.pieces),
                };
                await boss.send(QUEUES.meetingsLiveNotes, liveJob, { singletonKey: jobKey(row.org_id, QUEUES.meetingsLiveNotes, liveJob.runId), retryLimit: 0, expireInSeconds: 1800 });
              }
              // A member who left (#1671): their private notes are removed 30 days later, beside the rest.
              // Their personal to-do ICS feed (#6752) revokes immediately on removal or viewer downgrade.
              if (notes) {
                await queueNotesMemberPurge(boss, row);
                await queueNotesTodoFeedRevoke(boss, row);
              }
              if (row.type === 'kernel.coworker.attachment.extract_queued') {
                const attachmentId = String(row.payload.attachmentId);
                await boss.send(
                  QUEUES.coworkerAttachmentExtract,
                  { orgId: row.org_id, attachmentId },
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.coworkerAttachmentExtract, attachmentId),
                    retryLimit: 3,
                    retryDelay: 5,
                    retryBackoff: true,
                  },
                );
              }
              if (notes && row.type === 'notes.attachment.extract_queued') {
                await queueNoteAttachmentExtract(boss, row);
              }
              if (hr && row.type === 'hr.recruiting.cv_extract_queued') {
                const cvJob: HrCvExtractJob = {
                  orgId: row.org_id,
                  jobId: String(row.payload.jobId),
                  storageKey: String(row.payload.storageKey),
                  kind: row.payload.kind === 'docx_text' ? 'docx_text' : 'pdf_text',
                  sha256: String(row.payload.sha256),
                  sizeBytes: Number(row.payload.sizeBytes),
                };
                await boss.send(QUEUES.hrCvExtract, cvJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.hrCvExtract, cvJob.jobId),
                  retryLimit: HR_CV_RETRY_LIMIT,
                });
              }
              if (hr && row.type === 'kernel.org.apps_changed' && row.payload.module === 'hr' && row.payload.enabled === true) {
                const pendingCv = await deps.runtime
                  .query<Array<Omit<HrCvExtractJob, 'orgId'>>>(
                    'hr.recruiting.cv_extract.pending',
                    {},
                    { actor: { type: 'system', component: 'hr.cv_extract' }, orgId: row.org_id },
                  )
                  .catch(() => []);
                for (const item of pendingCv) {
                  await boss.send(
                    QUEUES.hrCvExtract,
                    { orgId: row.org_id, ...item } satisfies HrCvExtractJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.hrCvExtract, item.jobId),
                      retryLimit: HR_CV_RETRY_LIMIT,
                    },
                  );
                }
              }
              if (sign && row.type === 'sign.envelope.inspect_queued') {
                await enqueueSignInspect(boss, row.org_id, String(row.payload.envelopeId));
              }
              if (sign && row.type === 'sign.envelope.prep_pages_queued') {
                await deps.runtime.execute('sign.envelope.prep_pages', row.payload, {
                  actor: { type: 'system', component: 'sign.worker' },
                  orgId: row.org_id,
                  idempotencyKey: `prep_pages:${row.event_id}`,
                });
              }
              if (sign && row.type === 'sign.envelope.document_inspect_queued') {
                await enqueueSignDocumentInspect(
                  boss,
                  row.org_id,
                  String(row.payload.envelopeId),
                  String(row.payload.documentId),
                );
              }
              if (sign && row.type === 'sign.template.inspect_queued') {
                await enqueueSignTemplateInspect(boss, row.org_id, String(row.payload.templateId));
              }
              if (sign && row.type === 'sign.template.document_inspect_queued') {
                await enqueueSignTemplateDocumentInspect(
                  boss,
                  row.org_id,
                  String(row.payload.templateId),
                  String(row.payload.documentId),
                );
              }
              if (sign && row.type === 'sign.kyc.inspect_queued') {
                await enqueueSignKycAttachmentInspect(
                  boss,
                  row.org_id,
                  String(row.payload.envelopeId),
                  String(row.payload.fieldId),
                );
              }
              if (sign && row.type === 'sign.envelope.seal_queued') {
                await enqueueSignSeal(boss, row.org_id, String(row.payload.envelopeId));
              }
              if (sign && row.type === 'sign.ca.sign_queued') {
                await enqueueSignCaReconcile(boss, row.org_id, String(row.payload.requestId));
              }
              if (sign && row.type === 'sign.docx_convert_queued') {
                await enqueueSignDocxConvert(boss, row.org_id, {
                  jobId: String(row.payload.jobId),
                  storageKey: String(row.payload.storageKey),
                  sha256: String(row.payload.sha256),
                  sizeBytes: Number(row.payload.sizeBytes),
                });
              }
              if (sign && row.type === 'sign.drive_import.queued') {
                await enqueueSignDriveImport(boss, row.org_id, {
                  jobId: String(row.payload.jobId),
                  connectionId: String(row.payload.connectionId),
                  fileId: String(row.payload.fileId),
                });
              }
              if (sign && row.type === 'sign.docx_merge.queued') {
                await enqueueSignDocxMerge(boss, row.org_id, {
                  envelopeId: String(row.payload.envelopeId),
                  templateId: String(row.payload.templateId),
                  ...(typeof row.payload.documentId === 'string' && row.payload.documentId
                    ? { documentId: row.payload.documentId }
                    : {}),
                  ...(typeof row.payload.docIndex === 'number' ? { docIndex: row.payload.docIndex } : {}),
                  sourceDocxFileId: String(row.payload.sourceDocxFileId),
                  sourceDocxStorageKey: String(row.payload.sourceDocxStorageKey),
                  sourceDocxGeneration: String(row.payload.sourceDocxGeneration),
                  sourceDocxSha256: String(row.payload.sourceDocxSha256),
                });
              }
              if (sign && row.type === 'sign.vault.page_index_queued') {
                await enqueueSignVaultPageIndex(boss, row.org_id, {
                  envelopeId: String(row.payload.envelopeId),
                  ...(typeof row.payload.documentId === 'string' && row.payload.documentId
                    ? { documentId: row.payload.documentId }
                    : {}),
                  docIndex: typeof row.payload.docIndex === 'number' ? row.payload.docIndex : 1,
                });
              }
              if (sign && row.type === 'sign.bulk.queued') {
                await enqueueSignBulkBatch(boss, row.org_id, String(row.payload.bulkSendId));
              }
              if (sign && row.type === 'sign.bulk.recipient_ready') {
                await enqueueSignBulkRecipientReady(
                  boss,
                  row.org_id,
                  String(row.payload.bulkSendId),
                  String(row.payload.envelopeId),
                  row.payload.outcome === 'passed' ? 'passed' : 'failed',
                );
              }
              if (sign && row.type === 'sign.messaging.zns_queued') {
                const deliveryId = String(row.payload.deliveryId ?? row.payload.delivery_id ?? '');
                if (deliveryId) {
                  await boss.send(
                    QUEUES.signZnsDeliver,
                    { orgId: row.org_id, deliveryId } satisfies SignMessagingDeliverJob,
                    { singletonKey: jobKey(row.org_id, QUEUES.signZnsDeliver, deliveryId), retryLimit: 0 },
                  );
                }
              }
              if (sign && row.type === 'sign.messaging.sms_queued') {
                const deliveryId = String(row.payload.deliveryId ?? row.payload.delivery_id ?? '');
                if (deliveryId) {
                  await boss.send(
                    QUEUES.signSmsDeliver,
                    { orgId: row.org_id, deliveryId } satisfies SignMessagingDeliverJob,
                    { singletonKey: jobKey(row.org_id, QUEUES.signSmsDeliver, deliveryId), retryLimit: 0 },
                  );
                }
              }
              if (projects && row.type === 'projects.portal.zns_queued') {
                const notificationId = String(row.payload.notificationId ?? row.payload.notification_id ?? '');
                if (notificationId) {
                  await boss.send(
                    QUEUES.projectsPortalZnsDeliver,
                    { orgId: row.org_id, notificationId } satisfies ProjectsPortalZnsDeliverJob,
                    { singletonKey: jobKey(row.org_id, QUEUES.projectsPortalZnsDeliver, notificationId), retryLimit: 0 },
                  );
                }
              }
              let signDocxRecoveryError: unknown;
              let signKycRecoveryError: unknown;
              if (sign && row.type === 'kernel.org.apps_changed' && row.payload.module === 'sign' && row.payload.enabled === true) {
                await sweepSignPendingWork({
                  workerDb: deps.workerDb,
                  appOn: (orgId) => deps.runtime.appOn(orgId, 'sign', { fresh: true }),
                  orgId: row.org_id,
                  olderThan: new Date(),
                  enqueueInspect: (orgId, envelopeId) => enqueueSignInspect(boss, orgId, envelopeId),
                  enqueueSeal: (orgId, envelopeId) => enqueueSignSeal(boss, orgId, envelopeId),
                  enqueueTemplateInspect: (orgId, templateId) => enqueueSignTemplateInspect(boss, orgId, templateId),
                  enqueueCaReconcile: (orgId, requestId) => enqueueSignCaReconcile(boss, orgId, requestId),
                  enqueueBulkDispatch: (orgId, bulkSendId) => enqueueSignBulkBatch(boss, orgId, bulkSendId),
                }).catch((error: unknown) => console.error('[relay] sign pending work on apps_changed', error));
                await sweepSignPendingKycWork({
                  workerDb: deps.workerDb,
                  runtime: deps.runtime,
                  appOn: (orgId) => deps.runtime.appOn(orgId, 'sign', { fresh: true }),
                  orgId: row.org_id,
                  olderThan: new Date(),
                  // Re-enabling sign after downtime re-queues paused checks and bumps updated_at so the next cron does not immediately time them out.
                  timeoutBefore: new Date(0),
                  bumpUpdatedAtOnRequeue: true,
                  enqueueKycInspect: (orgId, envelopeId, fieldId) =>
                    enqueueSignKycAttachmentInspect(boss, orgId, envelopeId, fieldId),
                }).catch((error: unknown) => {
                  signKycRecoveryError = error;
                  console.error('[relay] sign pending kyc on apps_changed', error);
                });
                await Promise.all([
                  deps.runtime
                    .query<Array<Omit<SignDocxConvertJob, 'orgId' | 'targetKind'>>>(
                      'sign.docx_convert.pending',
                      {},
                      { actor: { type: 'system', component: 'sign.docx_convert' }, orgId: row.org_id },
                    )
                    .then((pendingDocx) =>
                      Promise.all(pendingDocx.map((item) => enqueueSignDocxConvert(boss, row.org_id, item))),
                    ),
                  deps.runtime
                    .query<Array<Omit<SignDocxMergeJob, 'orgId' | 'targetKind' | 'mergeValues'>>>(
                      'sign.docx_merge.pending',
                      {},
                      { actor: { type: 'system', component: 'sign.docx_merge' }, orgId: row.org_id },
                    )
                    .then((pendingMerges) =>
                      Promise.all(pendingMerges.map((item) => enqueueSignDocxMerge(boss, row.org_id, item))),
                    ),
                ]).catch((error: unknown) => {
                  // sign.docx_convert_queued / sign.docx_merge.queued skipped while sign is off are re-queued here on re-enable.
                  signDocxRecoveryError = error;
                  console.error('[relay] sign pending docx on apps_changed', error);
                });
              }
              let projectsEsignRecoveryError: unknown;
              if (
                projects &&
                sign &&
                row.type === 'kernel.org.apps_changed' &&
                row.payload.enabled === true &&
                (row.payload.module === 'projects' || row.payload.module === 'sign')
              ) {
                await recoverProjectsEsignAcceptances({
                  runtime: deps.runtime,
                  orgId: row.org_id,
                  enqueue: (job) =>
                    boss.send(QUEUES.projectsAutomationDispatch, job, {
                      singletonKey: jobKey(row.org_id, QUEUES.projectsAutomationDispatch, job.eventId),
                      retryLimit: AGENT_RETRY_LIMIT,
                      retryDelay: 10,
                      retryBackoff: true,
                    }),
                }).catch((error: unknown) => {
                  projectsEsignRecoveryError = error;
                  console.error('[relay] projects esign acceptance recovery on apps_changed', error);
                });
              }
              // An app switched on (ADR-0053, C3b): the events parked while it was off go back on the outbox now, not when the held sweep comes round. A failure here is the sweep's to
              // retry, so it never fails the relay step.
              if (row.type === 'kernel.org.apps_changed' && row.payload.enabled === true) {
                await releaseHeldOfOrg(deps.workerDb, (orgId, app) => deps.runtime.appOn(orgId, app, { fresh: true }), row.org_id).catch((error: unknown) => console.error('[relay] held release on apps_changed', error));
              }
              if (signKycRecoveryError !== undefined) {
                throw signKycRecoveryError;
              }
              if (signDocxRecoveryError !== undefined) {
                throw signDocxRecoveryError;
              }
              if (projectsEsignRecoveryError !== undefined) {
                throw projectsEsignRecoveryError;
              }
              if (
                finance &&
                row.type === 'finance.disbursement_batch.queued' &&
                typeof row.payload.batchId === 'string' &&
                (deps.channels?.paymentDisbursementSandbox || deps.channels?.paymentDisbursement)
              ) {
                const batchId = row.payload.batchId;
                await boss.send(
                  QUEUES.financeDisbursementDispatch,
                  { orgId: row.org_id, batchId },
                  { singletonKey: jobKey(row.org_id, QUEUES.financeDisbursementDispatch, batchId) },
                );
              }
              // A bank feed connected, or an account of one mapped (ADR-0039, #2044): its sync lists the accounts and
              // pulls the mapped ones.
              if (
                finance &&
                Object.keys({ ...deps.channels?.bankFeeds, ...deps.channels?.bankFeedHosted }).length > 0 &&
                ((row.type === 'kernel.channel.connected' && String(row.payload.provider).startsWith('bank_')) || row.type === 'finance.bank_feed.sync_requested')
              ) {
                const connectionId = String(row.payload.connection_id);
                await boss.send(QUEUES.bankFeedSync, { orgId: row.org_id, connectionId } satisfies BankFeedSyncJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.bankFeedSync, connectionId),
                  retryLimit: BANK_FEED_SYNC_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // Live Tingee payment collection outbound dispatch (Wave 25-1, #12908, ADR-0025).
              if (
                finance &&
                deps.channels?.paymentCollectionHosted &&
                Object.keys(deps.channels.paymentCollectionHosted).length > 0 &&
                row.type === 'finance.payment_collection.dispatch_requested'
              ) {
                const kind = row.payload.kind;
                if (kind === 'create_link' || kind === 'create_va' || kind === 'close_va') {
                  const intentId = typeof row.payload.intentId === 'string' ? row.payload.intentId : undefined;
                  const vaAssignmentId = typeof row.payload.vaAssignmentId === 'string' ? row.payload.vaAssignmentId : undefined;
                  const targetKey = `${kind}:${intentId ?? vaAssignmentId ?? row.event_id}`;
                  await boss.send(
                    QUEUES.paymentCollectionDispatch,
                    {
                      orgId: row.org_id,
                      kind,
                      ...(intentId ? { intentId } : {}),
                      ...(vaAssignmentId ? { vaAssignmentId } : {}),
                    } satisfies PaymentCollectionDispatchJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.paymentCollectionDispatch, targetKey),
                      retryLimit: PAYMENT_COLLECTION_DISPATCH_RETRY_LIMIT,
                      retryDelay: 30,
                      retryBackoff: true,
                    },
                  );
                }
              }
              // Disconnecting or expiring a bank feed connection removes its last-listed accounts (#2086) in the background;
              // calls while Finance is switched off for the org skip cleanly via moduleOffOf.
              if (
                finance &&
                (row.type === 'kernel.channel.disconnected' || row.type === 'kernel.channel.expired') &&
                typeof row.payload.provider === 'string' &&
                isBankFeedProviderId(row.payload.provider) &&
                typeof row.payload.connection_id === 'string'
              ) {
                const connectionId = row.payload.connection_id;
                await boss.send(
                  QUEUES.notify,
                  { orgId: row.org_id, eventId: row.event_id, type: row.type, bankFeedConnectionId: connectionId } satisfies AgentDispatchJob & {
                    type: string;
                    bankFeedConnectionId?: string;
                  },
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.notify, `bank-feed-prune:${row.event_id}`),
                    retryLimit: NOTIFY_RETRY_LIMIT,
                    retryDelay: 20,
                    retryBackoff: true,
                  },
                );
              }
              // An e-invoice provider connection that expired (its credential refused, or the member who connected it left; #6557), a MISA accounting connection that expired (#6694), or a read-only POS connection that expired (#13957): finance's dispatch tells the owners and admins and the accountants. The kernel's own dispatch
              // of `kernel.channel.expired` tells ad providers only and the bank feed branch above is for `bank_*`, so this is its own route. Ids only in the job; a retry writes nothing twice.
              if (
                finance &&
                row.type === 'kernel.channel.expired' &&
                typeof row.payload.provider === 'string' &&
                (String(row.payload.provider).startsWith('einvoice_') || isMisaChannelProvider(String(row.payload.provider)) || isPosProviderId(String(row.payload.provider))) &&
                typeof row.payload.connection_id === 'string'
              ) {
                const kindPrefix = String(row.payload.provider).startsWith('einvoice_')
                  ? 'einvoice'
                  : isPosProviderId(String(row.payload.provider))
                    ? 'pos'
                    : 'misa';
                await boss.send(
                  QUEUES.notify,
                  { orgId: row.org_id, eventId: row.event_id, type: row.type, financeConnectionNotice: true } satisfies AgentDispatchJob & {
                    type: string;
                    financeConnectionNotice?: boolean;
                  },
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.notify, `${kindPrefix}-expired:${row.event_id}`),
                    retryLimit: NOTIFY_RETRY_LIMIT,
                    retryDelay: 20,
                    retryBackoff: true,
                  },
                );
              }
              // A sales e-invoice approved for issue (ADR-0044, #2502): its job begins the call, sends or asks, and records the answer. Ids only in the job.
              if (finance && deps.channels?.einvoiceProviders && Object.keys(deps.channels.einvoiceProviders).length > 0 && row.type === 'finance.einvoice_issue_requested') {
                const draftId = String(row.payload.draft_id);
                await boss.send(QUEUES.einvoiceIssue, { orgId: row.org_id, draftId } satisfies EInvoiceIssueJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.einvoiceIssue, draftId),
                  retryLimit: EINVOICE_ISSUE_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // An owner or admin asked for a marketplace connection's orders now (#2519): its poll asks the provider, writes the answer as a file and ingests it. Ids only in the job.
              if (finance && deps.channels?.marketplaceProviders && Object.keys(deps.channels.marketplaceProviders).length > 0 && row.type === 'finance.marketplace_poll_requested') {
                const connectionId = String(row.payload.connection_id);
                await boss.send(QUEUES.marketplacePoll, { orgId: row.org_id, connectionId } satisfies MarketplacePollJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.marketplacePoll, connectionId),
                  retryLimit: MARKETPLACE_POLL_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // An owner or admin asked for a saved POS connection test or 1-month reconciliation preview (Wave 40-2, Refs #13957).
              // Uses the existing finance-marketplace-poll queue with zero migrations; ids and YYYY-MM period only.
              // Keyed on event_id with singletonSeconds so outbox replays deduplicate while rapid post-reconnect clicks still run (connectorProbeLimiter rate-limits the API).
              if (finance && deps.channels?.broker && row.type === 'kernel.pos.test_requested' && typeof row.payload.connection_id === 'string') {
                const connectionId = row.payload.connection_id;
                await boss.send(QUEUES.marketplacePoll, { orgId: row.org_id, connectionId, kind: 'pos_test' } satisfies PosJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.marketplacePoll, `pos-test:${row.event_id}`),
                  singletonSeconds: 300,
                  retryLimit: 0,
                });
              }
              if (
                finance &&
                deps.channels?.broker &&
                row.type === 'kernel.pos.sync_requested' &&
                typeof row.payload.connection_id === 'string' &&
                typeof row.payload.period_ym === 'string' &&
                /^\d{4}-(0[1-9]|1[0-2])$/.test(row.payload.period_ym)
              ) {
                const connectionId = row.payload.connection_id;
                const periodYm = row.payload.period_ym;
                await boss.send(QUEUES.marketplacePoll, { orgId: row.org_id, connectionId, kind: 'pos_sync', periodYm } satisfies PosJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.marketplacePoll, `pos-sync:${row.event_id}`),
                  singletonSeconds: 300,
                  retryLimit: 0,
                });
              }
              // An owner or admin asked for a marketplace connection's test (#4238): the same queue as the poll, a `kind` in the job, its own singleton key so a repeated click queues one test, and no
              // retry (the owner presses the button again). Ids only in the job.
              if (finance && deps.channels?.marketplaceProviders && Object.keys(deps.channels.marketplaceProviders).length > 0 && row.type === 'finance.marketplace_test_requested') {
                const connectionId = String(row.payload.connection_id);
                await boss.send(QUEUES.marketplacePoll, { orgId: row.org_id, connectionId, kind: 'test' } satisfies MarketplacePollJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.marketplacePoll, `test:${connectionId}`),
                  // The queue is a standard one, so the key alone dedupes nothing: a send under the same key within this many seconds is dropped (the command also refuses a test within a minute of the last).
                  singletonSeconds: 60,
                  retryLimit: 0,
                });
              }
              // A seller authorized a marketplace connection on the platform's page and the callback stored the sealed one-time code (#4238): the same queue, kind `authorize`, no retry (the code is single use) and no
              // time throttle (a second authorization is a second code that must not be dropped). Ids only in the job.
              if (finance && deps.channels?.marketplaceProviders && Object.keys(deps.channels.marketplaceProviders).length > 0 && row.type === 'finance.marketplace_authorize_requested') {
                const connectionId = String(row.payload.connection_id);
                await boss.send(QUEUES.marketplacePoll, { orgId: row.org_id, connectionId, kind: 'authorize' } satisfies MarketplacePollJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.marketplacePoll, `authorize:${connectionId}`),
                  retryLimit: 0,
                });
              }
              // An owner or admin asked for a MISA AMIS connection's test (#3885): its job asks AMIS for a token and the company's information. Ids only in the job.
              if (finance && (deps.channels?.misaAmis || deps.channels?.misaAsp) && deps.channels.broker && row.type === 'finance.misa_amis_connection.test_requested') {
                const connectionId = String(row.payload.connection_id);
                await boss.send(QUEUES.misaAmisTest, { orgId: row.org_id, connectionId } satisfies MisaAmisTestJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.misaAmisTest, connectionId),
                  retryLimit: MISA_AMIS_TEST_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // An owner or admin asked for the check of a MISA connection's vouchers against the firm's catalogue (#4112, #4152): its job reads the catalogue in memory with the client of the connection's product and
              // records what it matched. Ids only in the job.
              if (finance && (deps.channels?.misaAmis || deps.channels?.misaAsp) && deps.channels.broker && row.type === 'finance.misa_amis_match.check_requested') {
                const connectionId = String(row.payload.connection_id);
                await boss.send(QUEUES.misaAmisMatch, { orgId: row.org_id, connectionId } satisfies MisaAmisMatchJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.misaAmisMatch, connectionId),
                  retryLimit: MISA_AMIS_TEST_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // An owner or admin asked for the items of a MISA connection's catalogue (#4153): its job reads them in memory and records the list for that member. Ids only in the job. The delayed expiry is queued whatever
              // the connector's switch says, one per request, so a list is emptied even if the job never ran.
              if (finance && row.type === 'finance.misa_amis_item_lookup.requested') {
                const connectionId = String(row.payload.connection_id);
                if ((deps.channels?.misaAmis || deps.channels?.misaAsp) && deps.channels.broker) {
                  await boss.send(QUEUES.misaAmisItemLookup, { orgId: row.org_id, connectionId } satisfies MisaAmisItemLookupJob, {
                    singletonKey: jobKey(row.org_id, QUEUES.misaAmisItemLookup, `${connectionId}:${row.event_id}`),
                    retryLimit: MISA_AMIS_TEST_RETRY_LIMIT,
                    retryDelay: 30,
                    retryBackoff: true,
                  });
                }
                await boss.send(QUEUES.misaAmisItemLookupExpire, { orgId: row.org_id, connectionId } satisfies MisaAmisItemLookupJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.misaAmisItemLookupExpire, `${connectionId}:${row.event_id}`),
                  startAfter: MISA_AMIS_ITEM_LOOKUP_EXPIRE_AFTER_S,
                  retryLimit: MISA_AMIS_TEST_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // A member asked for the check of a column mapping on an unrecognised order report (#4036): its job reads the file through the extract sandbox and records the masked sheet and the verdict. Ids only in the job.
              if (finance && row.type === 'finance.marketplace_column_check.requested') {
                const fileId = String(row.payload.file_id);
                await boss.send(QUEUES.marketplaceColumns, { orgId: row.org_id, fileId } satisfies MarketplaceColumnsJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.marketplaceColumns, fileId),
                  retryLimit: MARKETPLACE_COLUMNS_RETRY_LIMIT,
                  retryDelay: MARKETPLACE_COLUMNS_RETRY_DELAY_S,
                  retryBackoff: true,
                });
              }
              // An owner or admin confirmed a push of vouchers to MISA AMIS (#3902): its job sends them and asks for the results. Ids only in the job. Only where the deployment turned the push on.
              if (finance && ((deps.channels?.misaAmis && deps.channels.misaAmisPush) || (deps.channels?.misaAsp && deps.channels.misaAspPush)) && deps.channels.broker && row.type === 'finance.misa_amis.push_requested') {
                const connectionId = String(row.payload.connection_id);
                await boss.send(QUEUES.misaAmisPush, { orgId: row.org_id, connectionId } satisfies MisaAmisPushJob, {
                  // One job per press, never one per connection: a job dropped because another press's was active could leave this press's rows waiting (#4041, N1). The table's states keep two runs from sending a row twice.
                  singletonKey: jobKey(row.org_id, QUEUES.misaAmisPush, pushPressKeyTail(connectionId, row.event_id)),
                  retryLimit: MISA_AMIS_PUSH_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // An owner or admin queued a digest-bound marketplace stock push (#7360, Build 14e-1): enqueue on the dedicated egress-allowlisted stock push queue.
              if (finance && deps.channels?.broker && deps.channels.marketplaceStockWriters && Object.keys(deps.channels.marketplaceStockWriters).length > 0 && row.type === 'finance.marketplace_stock.push_requested') {
                const connectionId = String(row.payload.connection_id);
                const batchId = typeof row.payload.batch_id === 'string' ? row.payload.batch_id : undefined;
                await boss.send(QUEUES.marketplaceStockPush, { orgId: row.org_id, connectionId, ...(batchId ? { batchId } : {}) } satisfies MarketplaceStockPushJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.marketplaceStockPush, `${connectionId}:${batchId ?? row.event_id}`),
                  retryLimit: 2,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // Counterparty reported a balance confirmation discrepancy (#9888, Wave 5B-1; #14429):
              // run autonomous deterministic Ly triage (zero auto-booking) and persist triage_status='failed'
              // after retry exhaustion (or on permanent non-retryable 4xx).
              if (finance && row.type === 'finance.balance_confirmation.disputed') {
                await relayBalanceConfirmationDispute(deps.runtime, row, balanceConfirmTriageAttempts);
                settledBalanceConfirmEvents.add(row.event_id);
              }
              // An ad account linked, or a refresh asked for (ADR-0040, #2217): its sync reads the platform.
              if (ads && deps.channels?.adPlatforms && Object.keys(deps.channels.adPlatforms).length > 0 && (row.type === 'ads.account.linked' || row.type === 'ads.sync.requested')) {
                const connectionId = String(row.payload.connection_id);
                await boss.send(QUEUES.adsSync, { orgId: row.org_id, connectionId } satisfies AdsSyncJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.adsSync, connectionId),
                  retryLimit: ADS_SYNC_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // An approved launch (#2296, W2-3): the job creates the plan's objects at the platform, every one paused, and records their ids; ids only in the job. A
              // deployment with no writer leaves the launch queued, untouched.
              if (ads && deps.channels?.adWriters && Object.keys(deps.channels.adWriters).length > 0 && row.type === 'ads.launch.queued') {
                const launchId = String(row.payload.launchId);
                await boss.send(QUEUES.adsLaunch, { orgId: row.org_id, launchId } satisfies AdsLaunchJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.adsLaunch, launchId),
                  retryLimit: 2,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // A stopped launch (#2296, W2-4a): the job pauses what it made at the platform and records the answer; ids only in the job. A deployment with no pauser has
              // nothing it could have launched, so the sweep finds nothing either.
              if (ads && deps.channels?.adPausers && Object.keys(deps.channels.adPausers).length > 0 && row.type === 'ads.pause.queued') {
                const launchId = String(row.payload.launchId);
                await boss.send(QUEUES.adsPause, { orgId: row.org_id, launchId } satisfies AdsPauseJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.adsPause, launchId),
                  retryLimit: 2,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // An approved launch whose objects are created and paused (#2296, W2-4b): the job switches them on and records each answer; ids only in the job. A deployment with
              // no activator leaves the launch paused, untouched.
              if (ads && deps.channels?.adActivators && Object.keys(deps.channels.adActivators).length > 0 && row.type === 'ads.activate.queued') {
                const launchId = String(row.payload.launchId);
                await boss.send(QUEUES.adsActivate, { orgId: row.org_id, launchId } satisfies AdsActivateJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.adsActivate, launchId),
                  retryLimit: 2,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // A change of a live launch's objects (#3835, W4): the job makes the one call it stands for and records the answer; ids only in the job. A deployment with no manager
              // leaves the change queued, untouched.
              if (ads && deps.channels?.adManagers && Object.keys(deps.channels.adManagers).length > 0 && row.type === 'ads.manage.queued') {
                const changeId = String(row.payload.changeId);
                await boss.send(QUEUES.adsManage, { orgId: row.org_id, changeId } satisfies AdsManageJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.adsManage, changeId),
                  retryLimit: 2,
                  retryDelay: 30,
                  retryBackoff: true,
                });
              }
              // A reply or a hide of the conversation core (#2303): the job begins the call (committed as started), makes it
              // with the connection's credential and records the answer. A reply is never repeated by a job after an unclear
              // answer, and a retry only covers a failure before the call began; a hide is idempotent.
              if (row.type === 'kernel.conversation.sync_queued' && deps.channels?.publishers && deps.channels.broker) {
                // A read of an account's history or a customer's profile/avatar (CV5b, #11991): ids only in the job.
                // Profile sync uses a 10-minute per-identity singleton window (matching the standard-policy queue's cooldown)
                // and lowest priority so backfills never starve live replies/hides or pile up duplicates; history stays keyed
                // per event_id so continuation polls are never throttled.
                const action = row.payload.action === 'profile' ? 'profile' : 'history';
                const syncJob: ConversationSyncJob =
                  action === 'profile'
                    ? { orgId: row.org_id, connectionId: String(row.payload.connectionId), action, identityId: String(row.payload.identityId) }
                    : { orgId: row.org_id, connectionId: String(row.payload.connectionId), action };
                await boss.send(QUEUES.conversationsReply, syncJob, {
                  singletonKey:
                    syncJob.action === 'profile'
                      ? jobKey(row.org_id, QUEUES.conversationsReply, `profile:${syncJob.identityId}`)
                      : jobKey(row.org_id, QUEUES.conversationsReply, `history:${row.event_id}`),
                  ...(syncJob.action === 'profile' ? { singletonSeconds: 600 } : {}),
                  priority: syncJob.action === 'profile' ? 1 : 20,
                  retryLimit: 2,
                  retryDelay: 60,
                  retryBackoff: true,
                });
              }
              // A customer's image to fetch (CV5c, #2357): ids only in the job, never the platform's address.
              if (row.type === 'kernel.conversation.attachment_queued' && deps.channels?.publishers && deps.channels.broker) {
                const attachmentJob: ConversationAttachmentJob = { orgId: row.org_id, connectionId: String(row.payload.connectionId), action: 'attachment', attachmentId: String(row.payload.attachmentId) };
                await boss.send(QUEUES.conversationsReply, attachmentJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.conversationsReply, `attachment:${attachmentJob.attachmentId}:${row.event_id}`),
                  priority: 50,
                  retryLimit: 2,
                  retryDelay: 60,
                  retryBackoff: true,
                });
              }
              // Telegram bot chats switched on or off (#3132): the job sets or deletes the webhook; ids only (never the hook), and no retry: a failure is
              // recorded for the screen and a person turns it on again. With no channel here the attempt is recorded as failed at once.
              if (row.type === 'kernel.channel.chat_queued') {
                const chatJob: ConversationChatJob = { orgId: row.org_id, connectionId: String(row.payload.connectionId), action: 'chat', on: row.payload.action !== 'disable' };
                if (deps.channels?.publishers && deps.channels.broker) {
                  await boss.send(QUEUES.conversationsReply, chatJob, {
                    singletonKey: jobKey(row.org_id, QUEUES.conversationsReply, `chat:${chatJob.on ? 'on' : 'off'}:${row.event_id}`),
                    priority: 80,
                    retryLimit: 0,
                  });
                } else {
                  await failChatHook(deps.runtime, chatJob);
                }
              }
              // Vy's draft of a reply (CV8): ids only in the job; with no model here the draft is settled as none at once.
              if (row.type === 'kernel.conversation.draft_queued') {
                const draftJob: ConversationDraftJob = { orgId: row.org_id, draftId: String(row.payload.draftId), conversationId: String(row.payload.conversationId) };
                if (deps.conversationWriter) {
                  await boss.send(QUEUES.conversationsDraft, draftJob, { singletonKey: jobKey(row.org_id, QUEUES.conversationsDraft, draftJob.draftId), retryLimit: 2, retryDelay: 30, retryBackoff: true });
                } else {
                  await failUndraftable(deps.runtime, draftJob);
                }
              }
              // Dy's voice-note transcript or PDF/Office file summary (#9833): ids only in the job; when AI is unconfigured,
              // auto-enqueued rows reset silently to 'none' while explicit requests settle as AI_OFF.
              if (row.type === 'kernel.conversation.attachment_ai_queued') {
                const mediaKind = row.payload.mediaKind === 'audio' ? ('audio' as const) : ('file' as const);
                const attJob: ConversationAttachmentAiJob = {
                  orgId: row.org_id,
                  attachmentId: String(row.payload.attachmentId),
                  conversationId: String(row.payload.conversationId),
                  mediaKind,
                  action: 'attachment_ai',
                  ...(row.payload.retry === true ? { retry: true } : {}),
                };
                const ready = mediaKind === 'audio' ? Boolean(deps.meetingsTranscribe) : Boolean(deps.conversationWriter?.summarizeAttachment);
                if (ready) {
                  await boss.send(QUEUES.conversationsDraft, attJob, {
                    singletonKey: jobKey(row.org_id, QUEUES.conversationsDraft, `att:${attJob.attachmentId}:${row.event_id}`),
                    retryLimit: 1,
                    retryDelay: 30,
                    retryBackoff: true,
                  });
                } else if (row.payload.source === 'auto') {
                  await resetAttachmentAiUnconfigured(deps.runtime, attJob);
                } else {
                  await failAttachmentAiUnconfigured(deps.runtime, attJob);
                }
              }
              // The AI coworker's draft of a campaign (ads W1b): ids only in the job; with no model here the request is settled as none at once.
              if (row.type === 'ads.campaign.draft_queued') {
                const adsJob: AdsCampaignDraftJob = { orgId: row.org_id, requestId: String(row.payload.requestId) };
                if (deps.adsCampaignWriter) {
                  await boss.send(QUEUES.adsCampaignDraft, adsJob, { singletonKey: jobKey(row.org_id, QUEUES.adsCampaignDraft, adsJob.requestId), retryLimit: 2, retryDelay: 30, retryBackoff: true });
                } else {
                  await failUnaskable(deps.runtime, adsJob);
                }
              }
              // Creative Asset Studio (Wave K2, #13207): works both with AI and deterministically with AI off.
              if (row.type === 'ads.creative.generate_queued') {
                const creativeJob: AdsCreativeJob = { orgId: row.org_id, requestId: String(row.payload.requestId) };
                await boss.send(QUEUES.adsCreative, creativeJob, { singletonKey: jobKey(row.org_id, QUEUES.adsCreative, creativeJob.requestId), retryLimit: 2, retryDelay: 30, retryBackoff: true });
              }
              if (row.type === 'kernel.conversation.reply_queued' || row.type === 'kernel.conversation.hide_queued') {
                const messageId = String(row.payload.messageId);
                const action = row.type === 'kernel.conversation.reply_queued' ? 'reply' : 'hide';
                const hideAttempt = typeof row.payload.hideAttempt === 'number' && Number.isInteger(row.payload.hideAttempt) && row.payload.hideAttempt >= 1 ? row.payload.hideAttempt : undefined;
                const job = {
                  orgId: row.org_id,
                  messageId,
                  connectionId: String(row.payload.connectionId),
                  action,
                  ...(action === 'hide' && hideAttempt !== undefined ? { hideAttempt } : {}),
                } satisfies ConversationJob;
                if (deps.channels?.publishers && deps.channels.broker) {
                  await boss.send(QUEUES.conversationsReply, job, {
                    singletonKey: jobKey(row.org_id, QUEUES.conversationsReply, `${action}:${messageId}:${row.event_id}`),
                    priority: 100,
                    retryLimit: action === 'hide' ? 3 : 2,
                    retryDelay: 5,
                    retryBackoff: true,
                  });
                } else {
                  // No channel to send through here: the message fails visibly instead of waiting for a job that will never exist.
                  await failUnsendable(deps.runtime, { ...job, ...(action === 'hide' ? { hideEventId: row.event_id } : {}) });
                }
              }
              if (row.type === 'kernel.zalo.broadcast_queued') {
                const broadcastId = String(row.payload.broadcastId ?? row.payload.broadcast_id ?? '');
                if (!broadcastId) return null;
                if (deps.channels?.publishers && deps.channels.broker) {
                  return boss.send(QUEUES.zaloBroadcastSend, { orgId: row.org_id, broadcastId }, {
                    singletonKey: jobKey(row.org_id, QUEUES.zaloBroadcastSend, broadcastId),
                    retryLimit: 0,
                  });
                }
                await failUnsendableZaloBroadcast(deps.runtime, row.org_id, broadcastId);
                return null;
              }
              // A visitor's booking (#1318): the worker confirms or refuses it as the system.
              if (crm && row.type === 'crm.booking.requested') {
                const bookingId = String(row.payload.booking_id);
                return boss.send(QUEUES.crmBookingLive, { orgId: row.org_id, bookingId } satisfies BookingJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmBookingLive, bookingId),
                  retryLimit: BOOKING_RETRY_LIMIT,
                  retryDelay: 2,
                  retryBackoff: true,
                });
              }
              // A visitor's ask from a manage link (#1319): the same queue, keyed by the ask.
              if (crm && row.type === 'crm.booking.manage_requested') {
                const bookingId = String(row.payload.booking_id);
                const requestId = String(row.payload.request_id);
                return boss.send(QUEUES.crmBookingLive, { orgId: row.org_id, bookingId, requestId } satisfies BookingJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmBookingLive, `${bookingId}:${requestId}`),
                  retryLimit: BOOKING_RETRY_LIMIT,
                  retryDelay: 2,
                  retryBackoff: true,
                });
              }
              // A booking confirmed via human deposit confirmation whose host Google Meet readiness must be checked in system context (#12388).
              if (crm && row.type === 'crm.booking.deposit_meet_check') {
                const bookingId = String(row.payload.booking_id);
                return boss.send(QUEUES.crmBookingMeet, { orgId: row.org_id, bookingId, action: 'check_meet' } satisfies BookingMeetJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmBookingMeet, `check:${bookingId}`),
                  retryLimit: BOOKING_RETRY_LIMIT,
                  retryDelay: 10,
                  retryBackoff: true,
                });
              }
              // A booking waiting for its Google Meet (C7, #1375): the job that settles it as failed if the Meet has not come by then.
              if (crm && row.type === 'crm.booking.meeting_pending') {
                const bookingId = String(row.payload.booking_id);
                return boss.send(QUEUES.crmBookingMeet, { orgId: row.org_id, bookingId } satisfies BookingMeetJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmBookingMeet, bookingId),
                  startAfter: BOOKING_MEET_WAIT_SECONDS,
                  retryLimit: BOOKING_RETRY_LIMIT,
                  retryDelay: 10,
                  retryBackoff: true,
                });
              }
              // A booking confirmed, moved, cancelled (#2124), or expired after unpaid deposit hold (#12388), or a connection's
              // to-do write-back flags toggled (#6753): the events of the org's write-back connections are made to match it.
              if (
                calendarWriteBackOn &&
                ((crm && (row.type === 'crm.booking.scheduled' || row.type === 'crm.booking.cancelled' || row.type === 'crm.booking.deposit_expired')) ||
                  row.type === 'kernel.calendar.write_back_changed')
              ) {
                await boss.send(QUEUES.calendarWriteback, { orgId: row.org_id } satisfies CalendarWriteBackJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.calendarWriteback, row.event_id),
                  retryLimit: CALENDAR_WRITEBACK_RETRY_LIMIT,
                  retryDelay: 10,
                  retryBackoff: true,
                });
              }
              // Outbound Ad Conversions API feedback loop (#13108, Wave J1): enqueue deduplicated, consent-gated events for paid orders, won deals, and confirmed bookings.
              if (ads && row.type === 'crm.sales_order.paid') {
                const orderId = String(row.payload.order_id ?? '');
                if (orderId) {
                  await boss.send(
                    QUEUES.adsConversionEnqueue,
                    {
                      orgId: row.org_id,
                      sourceType: 'sales_order',
                      sourceId: orderId,
                      partyId: typeof row.payload.party_id === 'string' ? row.payload.party_id : null,
                      valueAmount: typeof row.payload.value_amount === 'string' ? row.payload.value_amount : '0',
                      currency: typeof row.payload.currency === 'string' ? row.payload.currency : 'VND',
                      ...(typeof row.payload.paid_at === 'string' ? { eventTime: row.payload.paid_at } : {}),
                    } satisfies AdsConversionEnqueueJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.adsConversionEnqueue, `sales_order:${orderId}`),
                      retryLimit: 3,
                      retryDelay: 15,
                      retryBackoff: true,
                    },
                  );
                }
                return null;
              }
              if (ads && row.type === 'crm.deal.won') {
                const dealId = String(row.payload.deal_id ?? '');
                if (dealId) {
                  await boss.send(
                    QUEUES.adsConversionEnqueue,
                    {
                      orgId: row.org_id,
                      sourceType: 'deal',
                      sourceId: dealId,
                      partyId: typeof row.payload.party_id === 'string' ? row.payload.party_id : null,
                      valueAmount: typeof row.payload.value_amount === 'string' ? row.payload.value_amount : '0',
                      currency: typeof row.payload.currency === 'string' ? row.payload.currency : 'VND',
                      ...(typeof row.payload.won_at === 'string' ? { eventTime: row.payload.won_at } : {}),
                    } satisfies AdsConversionEnqueueJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.adsConversionEnqueue, `deal:${dealId}`),
                      retryLimit: 3,
                      retryDelay: 15,
                      retryBackoff: true,
                    },
                  );
                }
                return null;
              }
              if (ads && row.type === 'ads.conversion.delivery_requested') {
                const eventLogId = String(row.payload.event_log_id ?? '');
                const destinationId = String(row.payload.destination_id ?? '');
                if (eventLogId && destinationId) {
                  return boss.send(
                    QUEUES.adsConversionDeliver,
                    { orgId: row.org_id, eventLogId, destinationId } satisfies AdsConversionDeliverJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.adsConversionDeliver, eventLogId),
                      retryLimit: 0,
                      expireInSeconds: ADS_CONVERSION_DELIVER_EXPIRE_SECONDS,
                    },
                  );
                }
                return null;
              }
              if (crm && ads && row.type === 'crm.booking.contact_verified') {
                const bookingId = String(row.payload.booking_id ?? '');
                const partyId = typeof row.payload.party_id === 'string' ? row.payload.party_id : null;
                if (bookingId) {
                  await boss.send(
                    QUEUES.adsConversionEnqueue,
                    {
                      orgId: row.org_id,
                      sourceType: 'booking',
                      sourceId: bookingId,
                      partyId,
                      valueAmount: '0',
                      currency: 'VND',
                    } satisfies AdsConversionEnqueueJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.adsConversionEnqueue, `booking_verified:${bookingId}`),
                      retryLimit: 3,
                      retryDelay: 15,
                      retryBackoff: true,
                    },
                  );
                }
                return null;
              }
              // A booking confirmed or moved (#1319): its reminders, each due at its lead before the start (none in the past).
              if (crm && row.type === 'crm.booking.scheduled') {
                const bookingId = String(row.payload.booking_id);
                const startsAt = String(row.payload.starts_at);
                if (ads && bookingId) {
                  // Use booking confirmation time (ctx.now on enqueue), never future `startsAt` which Meta/Google reject.
                  await boss.send(
                    QUEUES.adsConversionEnqueue,
                    {
                      orgId: row.org_id,
                      sourceType: 'booking',
                      sourceId: bookingId,
                      partyId: null,
                      valueAmount: '0',
                      currency: 'VND',
                    } satisfies AdsConversionEnqueueJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.adsConversionEnqueue, `booking:${bookingId}`),
                      retryLimit: 3,
                      retryDelay: 15,
                      retryBackoff: true,
                    },
                  );
                }
                const start = Date.parse(startsAt);
                if (Number.isNaN(start)) return null;
                return Promise.all(
                  BOOKING_REMINDERS.filter((r) => start - r.ms > Date.now()).map((r) =>
                    boss.send(QUEUES.crmBookingRemind, { orgId: row.org_id, bookingId, startsAt, lead: r.lead } satisfies BookingRemindJob, {
                      singletonKey: jobKey(row.org_id, QUEUES.crmBookingRemind, `${bookingId}:${startsAt}:${r.lead}`),
                      startAfter: new Date(start - r.ms),
                      retryLimit: BOOKING_RETRY_LIMIT,
                      retryDelay: 30,
                      retryBackoff: true,
                    }),
                  ),
                );
              }
              if (crm && row.type === 'crm.order.zns_auto_trigger') {
                const orderId = String(row.payload.order_id ?? row.payload.orderId ?? '');
                const noticeType = String(row.payload.notice_type ?? row.payload.noticeType ?? '');
                const shipmentId = row.payload.shipment_id ?? row.payload.shipmentId;
                if (!orderId || (noticeType !== 'order_confirmed' && noticeType !== 'order_shipped' && noticeType !== 'order_delivered')) return null;
                return boss.send(
                  QUEUES.crmOrderZnsAuto,
                  {
                    orgId: row.org_id,
                    orderId,
                    noticeType,
                    ...(typeof shipmentId === 'string' && shipmentId ? { shipmentId } : {}),
                  } satisfies OrderZnsAutoJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.crmOrderZnsAuto, `${orderId}:${noticeType}`),
                    retryLimit: 2,
                  },
                );
              }
              if (crm && row.type === 'crm.zns.cap_reached_check') {
                const monthKey = String(row.payload.month_key ?? row.payload.monthKey ?? '');
                if (!/^\d{4}-\d{2}$/.test(monthKey)) return null;
                return boss.send(
                  QUEUES.crmOrderZnsAuto,
                  { kind: 'cap_check', orgId: row.org_id } satisfies OrderZnsAutoJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.crmOrderZnsAuto, `cap:${monthKey}`),
                    retryLimit: 2,
                  },
                );
              }
              if (crm && row.type === 'crm.booking.zns_remind_queued') {
                const sendId = String(row.payload.send_id ?? row.payload.sendId ?? '');
                if (!sendId) return null;
                const noticeType = row.payload.notice_type ?? row.payload.noticeType;
                return boss.send(
                  QUEUES.crmBookingZnsRemind,
                  { orgId: row.org_id, sendId, ...(typeof noticeType === 'string' && noticeType ? { noticeType } : {}) } satisfies BookingZnsRemindJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.crmBookingZnsRemind, sendId),
                    retryLimit: 0,
                  },
                );
              }
              if (crm && row.type === 'crm.whatsapp.template_send_queued') {
                const sendId = String(row.payload.send_id ?? row.payload.sendId ?? '');
                if (!sendId) return null;
                return boss.send(
                  QUEUES.crmWhatsAppTemplateSend,
                  { orgId: row.org_id, sendId } satisfies WhatsAppTemplateSendJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.crmWhatsAppTemplateSend, sendId),
                    retryLimit: 0,
                  },
                );
              }
              if (crm && row.type === 'crm.order.shipment_quote_requested') {
                const shipmentId = String(row.payload.shipment_id ?? row.payload.shipmentId ?? '');
                if (!shipmentId) return null;
                return boss.send(QUEUES.crmOrderShipmentQuote, { orgId: row.org_id, shipmentId }, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmOrderShipmentQuote, shipmentId),
                  retryLimit: 0,
                });
              }
              if (crm && row.type === 'crm.order.shipment_queued') {
                const shipmentId = String(row.payload.shipment_id ?? row.payload.shipmentId ?? '');
                if (!shipmentId) return null;
                return boss.send(QUEUES.crmOrderShipmentCreate, { orgId: row.org_id, shipmentId }, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmOrderShipmentCreate, shipmentId),
                  retryLimit: 0,
                });
              }
              if (crm && row.type === 'crm.order.shipment_cancel_requested') {
                const shipmentId = String(row.payload.shipment_id ?? row.payload.shipmentId ?? '');
                if (!shipmentId) return null;
                return boss.send(QUEUES.crmOrderShipmentCancel, { orgId: row.org_id, shipmentId }, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmOrderShipmentCancel, shipmentId),
                  retryLimit: 0,
                });
              }
              if (crm && row.type === 'crm.shipping.carrier_test_requested') {
                const carrier = String(row.payload.carrier ?? '');
                if (carrier !== 'ghn' && carrier !== 'ghtk' && carrier !== 'viettel_post') return null;
                return boss.send(QUEUES.crmShippingCarrierTest, { orgId: row.org_id, carrier }, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmShippingCarrierTest, carrier),
                  singletonSeconds: 15,
                  retryLimit: 0,
                });
              }
              if (crm && row.type === 'crm.dy_bundle.generate_requested') {
                const genParsed = zDyBundleGenerateRequestedEvent.safeParse(row.payload);
                if (!genParsed.success) return null;
                return boss.send(
                  QUEUES.crmDyBundleGenerate,
                  { orgId: row.org_id, ...genParsed.data } satisfies DyBundleGenerateJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.crmDyBundleGenerate, genParsed.data.bundleKey),
                    retryLimit: 2,
                    retryDelay: 15,
                    retryBackoff: true,
                  },
                );
              }
              if (
                ludyMail &&
                (row.type === 'mail.mailbox.connected' ||
                  row.type === 'mail.mailbox.sync_requested' ||
                  row.type === 'mail.mailbox.writeback_requested' ||
                  row.type === 'mail.mailbox.disconnect_requested')
              ) {
                const mailboxId = typeof row.payload.mailboxId === 'string' ? row.payload.mailboxId : '';
                if (!mailboxId) return null;
                const writebackOnly = row.type === 'mail.mailbox.writeback_requested';
                return boss.send(
                  QUEUES.mailSync,
                  {
                    orgId: row.org_id,
                    mailboxId,
                    ...(writebackOnly ? { writebackOnly: true as const } : {}),
                  } satisfies MailSyncJob,
                  {
                    singletonKey: jobKey(
                      row.org_id,
                      QUEUES.mailSync,
                      writebackOnly ? `${mailboxId}:writeback` : mailboxId,
                    ),
                    retryLimit: 3,
                    retryDelay: 15,
                    retryBackoff: true,
                  },
                );
              }
              if (ludyMail && row.type === 'mail.message.send_queued') {
                const messageId = typeof row.payload.messageId === 'string' ? row.payload.messageId : '';
                const externalCallKey = typeof row.payload.externalCallKey === 'string' ? row.payload.externalCallKey : messageId;
                if (!messageId) return null;
                // retryLimit 2 is strictly reconcile-only after a crash: mail.message.begin_send sees external_call.state = 'started'
                // and returns action = 'reconcile_only', guaranteeing 0 duplicate provider sends while settling crashed sends (#13487).
                return boss.send(
                  QUEUES.mailSend,
                  { orgId: row.org_id, messageId } satisfies MailSendJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.mailSend, externalCallKey),
                    retryLimit: 2,
                    retryDelay: 30,
                    retryBackoff: true,
                  },
                );
              }
              if (ludyMail && row.type === 'mail.thread.triage_requested') {
                const mailboxId = typeof row.payload.mailboxId === 'string' ? row.payload.mailboxId : '';
                const threadId = typeof row.payload.threadId === 'string' ? row.payload.threadId : '';
                if (!mailboxId || !threadId) return null;
                return boss.send(
                  QUEUES.mailAiTriage,
                  { orgId: row.org_id, mailboxId, threadId } satisfies MailAiTriageJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.mailAiTriage, threadId),
                    retryLimit: 2,
                    retryDelay: 30,
                    retryBackoff: true,
                  },
                );
              }
              if (
                crm &&
                (row.type === 'crm.rep_mailbox.sync_requested' ||
                  row.type === 'crm.rep_mailbox.disconnect_requested' ||
                  row.type === 'crm.rep_mailbox.reply_requested')
              ) {
                const connectionId = typeof row.payload.connectionId === 'string' ? row.payload.connectionId : '';
                if (!connectionId) return null;
                return boss.send(
                  QUEUES.crmRepMailboxSync,
                  { orgId: row.org_id, connectionId } satisfies RepMailboxSyncJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.crmRepMailboxSync, connectionId),
                    retryLimit: 3,
                    retryDelay: 20,
                    retryBackoff: true,
                  },
                );
              }
              if (crm && row.type === 'crm.rep_mailbox.message_ingested') {
                const messageId = typeof row.payload.messageId === 'string' ? row.payload.messageId : '';
                if (!messageId) return null;
                return boss.send(
                  QUEUES.crmRepMailboxExtract,
                  { orgId: row.org_id, messageId } satisfies RepMailboxExtractJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.crmRepMailboxExtract, messageId),
                    startAfter: REP_MAILBOX_EXTRACT_COALESCE_SECONDS,
                    retryLimit: 2,
                    retryDelay: 15,
                    retryBackoff: true,
                  },
                );
              }
              if (crm && row.type === 'kernel.conversation.inbound_recorded') {
                const evParsed = zConversationInboundRecordedEvent.safeParse(row.payload);
                if (evParsed.success) {
                  await boss.send(
                    QUEUES.crmDyBundleEval,
                    { orgId: row.org_id, eventId: row.event_id, sourceKind: 'deal_inbound', payload: evParsed.data } satisfies DyBundleEvalJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.crmDyBundleEval, row.event_id),
                      retryLimit: 2,
                      retryDelay: 10,
                      retryBackoff: true,
                    },
                  );
                }
              }
              if (crm && deps.runtime.installed('meetings') && row.type === MINUTES_PUBLISHED_EVENT) {
                await boss.send(
                  QUEUES.crmDyBundleEval,
                  { orgId: row.org_id, eventId: row.event_id, sourceKind: 'meeting_published' } satisfies DyBundleEvalJob,
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.crmDyBundleEval, row.event_id),
                    retryLimit: 2,
                    retryDelay: 10,
                    retryBackoff: true,
                  },
                );
              }
              if (crm && row.type === 'crm.enrichment.batch_scan_requested') {
                const runId = String(row.payload.run_id ?? row.payload.runId ?? '');
                if (!runId) return null;
                return boss.send(QUEUES.crmEnrichmentBatchScan, { orgId: row.org_id, runId } satisfies CrmEnrichmentBatchJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.crmEnrichmentBatchScan, runId),
                  retryLimit: 0,
                  expireInSeconds: 1800,
                });
              }
              if (deps.runtime.installed('email') && row.type === 'kernel.conversation.campaign_reply_recorded') {
                const parsed = zConversationCampaignReplyRecordedEvent.safeParse(row.payload);
                if (parsed.success) {
                  await boss.send(
                    QUEUES.emailCampaignReplyEval,
                    { orgId: row.org_id, ...parsed.data } satisfies EmailCampaignReplyEvalJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.emailCampaignReplyEval, parsed.data.messageId),
                      retryLimit: 2,
                      retryDelay: 10,
                      retryBackoff: true,
                    },
                  );
                }
              }
              if (deps.runtime.installed('email') && row.type === 'email.reply.ai_classify_requested') {
                const parsed = zEmailReplyAiClassifyRequestedEvent.safeParse(row.payload);
                if (parsed.success) {
                  await boss.send(
                    QUEUES.emailCampaignReplyAi,
                    { orgId: row.org_id, ...parsed.data } satisfies EmailCampaignReplyAiJob,
                    {
                      singletonKey: jobKey(row.org_id, QUEUES.emailCampaignReplyAi, parsed.data.messageId),
                      retryLimit: 2,
                      retryDelay: 15,
                      retryBackoff: true,
                    },
                  );
                }
              }
              if (social && row.type === 'social.link_preview.requested') {
                const previewId = String(row.payload.preview_id);
                return boss.send(QUEUES.socialLinkPreview, { orgId: row.org_id, previewId } satisfies LinkPreviewJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.socialLinkPreview, previewId),
                  retryLimit: LINK_PREVIEW_RETRY_LIMIT,
                  retryDelay: 10,
                  retryBackoff: true,
                });
              }
              // A post sent for review also goes to the content manager agent's triage (#799), besides the notices; a
              // booking cancelled goes to the scheduler agent's (#1434), which gives a task for a visitor's cancel only.
              const triage =
                (social && row.type === 'social.post.submitted') || (crm && row.type === 'crm.booking.cancelled')
                  ? boss.send(QUEUES.agentDispatch, { orgId: row.org_id, eventId: row.event_id } satisfies AgentDispatchJob, {
                      singletonKey: jobKey(row.org_id, QUEUES.agentDispatch, row.event_id),
                      retryLimit: AGENT_RETRY_LIMIT,
                      retryDelay: 20,
                      retryBackoff: true,
                    })
                  : null;
              if (triage) await triage;
              // A team chat alert (#863), besides the notices: queued best effort, outside the batch (queueChatAlert).
              if (chatAlerts && (CHAT_ALERTING.has(row.type) || row.type === CHAT_ALERT_TEST_EVENT)) {
                const test = row.type === CHAT_ALERT_TEST_EVENT;
                await queueChatAlert(row, test);
                if (test) return null;
              }
              // An in-app notification (#671), besides whatever else the event starts (an agent's review task).
              const notify = NOTIFY_COMMANDS.get(row.type);
              if (notify && deps.runtime.installed(notify.module)) {
                await boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              // The minutes of an org-visible meeting were published (#3803): one notify job per event, which stores the wake-ups for the company grants that stand.
              // Match QUEUES.mcpWake and QUEUES.mcpWakeSweep: when no credential key is configured, skip relaying minutes wakes so deliveries are not stored or queued past the 24h window (#4354).
              if (row.type === MINUTES_PUBLISHED_EVENT && deps.runtime.installed('meetings') && wakeBroker && wakeBroker.id !== 'none') {
                await boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              // A decided proposal of a connected AI app (#6817): one notify job per event; without a credential key no wake queue is worked, so none is sent (as the minutes' above).
              if (row.type === PROPOSAL_DECIDED_EVENT && wakeBroker && wakeBroker.id !== 'none') {
                await boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              // Tier 2 MCP deep research wake for a partner company dossier (#9552): zero-PII dossier_id + requested_on only.
              if (row.type === CRM_DOSSIER_REQUESTED_EVENT && deps.runtime.installed('crm') && wakeBroker && wakeBroker.id !== 'none') {
                await boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              // Zero-PII MCP wake when a sold-out mini-catalog item is restocked (#12849, Wave I5): page_id + catalog_item_id + restocked_on only.
              if (row.type === SOCIAL_CATALOG_ITEM_RESTOCKED_EVENT && deps.runtime.installed('crm') && wakeBroker && wakeBroker.id !== 'none') {
                await boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              // Public quote customer self-accept order finalization & Dy wake (#9750): runs even when wake/AI is off.
              if (row.type === CRM_QUOTE_SELF_ACCEPTED_EVENT && deps.runtime.installed('crm')) {
                await boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              // Public quote customer decline / revision-request finalization & Dy wake (#11935): runs even when wake/AI is off.
              if (row.type === CRM_QUOTE_PUBLIC_DECLINED_EVENT && deps.runtime.installed('crm')) {
                await boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              // Payment-collection webhook matched to a CRM quote (#6822), sales order (#12303), or booking deposit (#12388): stage human-confirmable `proposed` status (runs with AI off).
              if (
                row.type === PAYMENT_COLLECTION_RECEIVED_EVENT &&
                (row.payload?.referenceKind === 'quote' || row.payload?.referenceKind === 'sales_order' || row.payload?.referenceKind === 'deposit') &&
                deps.runtime.installed('crm')
              ) {
                const rawRefId = row.payload?.referenceId;
                const refId =
                  typeof rawRefId === 'string' && rawRefId.trim().length > 0 && rawRefId.trim().length <= 128
                    ? rawRefId.trim()
                    : undefined;
                await boss.send(
                  QUEUES.notify,
                  { orgId: row.org_id, eventId: row.event_id, type: row.type, ...(refId ? { referenceId: refId } : {}) } satisfies AgentDispatchJob & {
                    type: string;
                    referenceId?: string;
                  },
                  {
                    singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                    retryLimit: NOTIFY_RETRY_LIMIT,
                    retryDelay: 20,
                    retryBackoff: true,
                  },
                );
              }
              if (row.type === ROADMAP_ANNOUNCEMENT_NOTIFY_EVENT && deps.runtime.installed('projects')) {
                await boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              if (row.type === 'projects.automation.wake_requested' && deps.runtime.installed('projects') && wakeBroker && wakeBroker.id !== 'none') {
                return boss.send(QUEUES.notify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.notify, row.event_id),
                  retryLimit: NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              if (
                projects &&
                row.type === 'projects.automation.webhook_requested' &&
                typeof row.payload.runId === 'string' &&
                typeof row.payload.projectId === 'string' &&
                typeof row.payload.ruleId === 'string' &&
                typeof row.payload.url === 'string' &&
                typeof row.payload.triggerEvent === 'string' &&
                typeof row.payload.triggeredAt === 'string'
              ) {
                const webhookJob: ProjectsAutomationWebhookJob = {
                  orgId: row.org_id,
                  eventId: row.event_id,
                  runId: row.payload.runId,
                  projectId: row.payload.projectId,
                  ruleId: row.payload.ruleId,
                  taskId: typeof row.payload.taskId === 'string' ? row.payload.taskId : null,
                  url: row.payload.url,
                  triggerEvent: row.payload.triggerEvent as ProjectsAutomationWebhookJob['triggerEvent'],
                  triggeredAt: row.payload.triggeredAt,
                };
                return boss.send(QUEUES.projectsAutomationWebhook, webhookJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.projectsAutomationWebhook, row.event_id),
                  retryLimit: WAKE_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              if (social && NOTIFYING.has(row.type)) {
                return boss.send(QUEUES.socialNotify, { orgId: row.org_id, eventId: row.event_id, type: row.type } satisfies AgentDispatchJob & { type: string }, {
                  singletonKey: jobKey(row.org_id, QUEUES.socialNotify, row.event_id),
                  retryLimit: SOCIAL_NOTIFY_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              if (row.type === 'kernel.agent.wakeup_requested') {
                return sendAgentWake(boss, row.org_id, String(row.payload.agentId));
              }
              if (row.type === 'projects.recurring.advanced' && typeof row.payload.wakeAgentId === 'string') {
                return sendAgentWake(boss, row.org_id, row.payload.wakeAgentId);
              }
              if (
                projects &&
                deps.channels?.github &&
                deps.channels.broker &&
                deps.channels.broker.id !== 'none' &&
                row.type === 'projects.github.link_added' &&
                row.payload.hydrating === true &&
                typeof row.payload.projectId === 'string' &&
                typeof row.payload.taskId === 'string' &&
                typeof row.payload.linkId === 'string' &&
                (row.payload.kind === 'issue' || row.payload.kind === 'pull_request') &&
                typeof row.payload.externalNumber === 'number'
              ) {
                const hydrateJob: ProjectsGithubHydrateJob = {
                  mode: 'link_refresh',
                  orgId: row.org_id,
                  projectId: row.payload.projectId,
                  taskId: row.payload.taskId,
                  linkId: row.payload.linkId,
                  kind: row.payload.kind,
                  externalNumber: row.payload.externalNumber,
                };
                return boss.send(QUEUES.projectsGithubHydrate, hydrateJob, projectsGithubHydrateJobOptions(hydrateJob));
              }
              if (
                projects &&
                deps.channels?.github &&
                deps.channels.broker &&
                deps.channels.broker.id !== 'none' &&
                row.type === 'kernel.task.github_transitioned' &&
                typeof row.payload.taskId === 'string' &&
                typeof row.payload.previousStatus === 'string' &&
                typeof row.payload.nextStatus === 'string'
              ) {
                const sweepJob: ProjectsGithubSweepJob = {
                  mode: 'agent_task_transition',
                  orgId: row.org_id,
                  taskId: row.payload.taskId,
                  previousStatus: row.payload.previousStatus,
                  nextStatus: row.payload.nextStatus,
                };
                return boss.send(QUEUES.projectsGithubSweep, sweepJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.projectsGithubSweep, row.event_id),
                  retryLimit: PROJECTS_GITHUB_OUTBOUND_RETRY_LIMIT,
                  retryDelay: 10,
                  retryBackoff: true,
                });
              }
              if (
                projects &&
                deps.channels?.github &&
                deps.channels.broker &&
                deps.channels.broker.id !== 'none' &&
                row.type === 'projects.github.create_issue_requested' &&
                typeof row.payload.projectId === 'string' &&
                typeof row.payload.taskId === 'string' &&
                typeof row.payload.repoId === 'string'
              ) {
                const createIssueJob: ProjectsGithubOutboundJob = {
                  mode: 'create_issue',
                  orgId: row.org_id,
                  deliveryId: row.event_id,
                  projectId: row.payload.projectId,
                  taskId: row.payload.taskId,
                  repoId: row.payload.repoId,
                  includeDescription: row.payload.includeDescription !== false,
                };
                return boss.send(QUEUES.projectsGithubOutbound, createIssueJob, projectsGithubOutboundJobOptions(createIssueJob));
              }
              if (Object.hasOwn(AGENT_PROPOSAL_COMMANDS, row.type)) {
                return boss.send(QUEUES.agentProposal, { orgId: row.org_id, eventId: row.event_id, type: row.type }, {
                  singletonKey: jobKey(row.org_id, QUEUES.agentProposal, row.event_id),
                  retryLimit: AGENT_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              if (row.type === 'kernel.proposal.created') {
                return boss.send(QUEUES.agentDispatch, { orgId: row.org_id, eventId: row.event_id } satisfies AgentDispatchJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.agentDispatch, row.event_id),
                  retryLimit: AGENT_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                });
              }
              if (row.type === 'kernel.session.revoked') {
                // The event names the user; the job reads the subject (#1970). An event emitted before the switch still
                // carries the subject itself.
                const target: SignOutJob = {
                  ...(typeof row.payload.subject === 'string' ? { subject: row.payload.subject } : { userId: String(row.payload.userId) }),
                  sessionId: String(row.payload.sessionId),
                  scope: row.payload.scope === 'global' ? 'global' : 'local',
                };
                return boss.send(QUEUES.signOut, target, {
                  singletonKey: jobKey(row.org_id, QUEUES.signOut, `${target.sessionId}:${target.scope}`),
                  retryLimit: SIGN_OUT_RETRY_LIMIT,
                  retryDelay: 10,
                  retryBackoff: true,
                });
              }
              if (projects) {
                let dispatchJob: ProjectsAutomationDispatchJob | null = null;
                if (
                  (row.type === 'projects.task.created' || row.type === 'projects.task.added' || row.type === 'projects.task.sub_issue.created') &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.taskId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'task.created',
                    projectId: row.payload.projectId,
                    taskId: row.payload.taskId,
                  };
                } else if (
                  row.type === 'kernel.task.status_changed' &&
                  typeof row.payload.taskId === 'string' &&
                  row.payload.sourceAutomation !== true
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'task.status_changed',
                    taskId: row.payload.taskId,
                  };
                } else if (
                  row.type === 'projects.task.column_moved' &&
                  row.payload.statusChanged === false &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.taskId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'task.status_changed',
                    projectId: row.payload.projectId,
                    taskId: row.payload.taskId,
                  };
                } else if (
                  row.type === 'projects.github.task_synced' &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.taskId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'task.status_changed',
                    projectId: row.payload.projectId,
                    taskId: row.payload.taskId,
                  };
                } else if (
                  row.type === 'projects.github.pr_merged' &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.taskId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'github.pr_merged',
                    projectId: row.payload.projectId,
                    taskId: row.payload.taskId,
                  };
                } else if (
                  row.type === 'projects.task.metadata_updated' &&
                  row.payload.priorityChanged === true &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.taskId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'task.priority_changed',
                    projectId: row.payload.projectId,
                    taskId: row.payload.taskId,
                  };
                } else if (
                  row.type === 'projects.task.custom_field_updated' &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.taskId === 'string' &&
                  typeof row.payload.fieldId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'custom_field.changed',
                    projectId: row.payload.projectId,
                    taskId: row.payload.taskId,
                    fieldId: row.payload.fieldId,
                  };
                } else if (
                  row.type === 'projects.task.bulk_updated' &&
                  typeof row.payload.projectId === 'string' &&
                  Array.isArray(row.payload.taskIds) &&
                  Array.isArray(row.payload.changedFields) &&
                  (row.payload.changedFields.includes('priority') ||
                    (row.payload.changedFields.includes('customFieldUpdates') &&
                      ((Array.isArray(row.payload.customFieldUpdates) && row.payload.customFieldUpdates.length > 0) ||
                        (Array.isArray(row.payload.customFieldIds) && row.payload.customFieldIds.length > 0))))
                ) {
                  const changedFields = row.payload.changedFields.filter((f): f is string => typeof f === 'string');
                  const customFieldIds = Array.isArray(row.payload.customFieldIds)
                    ? row.payload.customFieldIds.filter((id): id is string => typeof id === 'string')
                    : [];
                  const customFieldTaskIds = Array.isArray(row.payload.customFieldTaskIds)
                    ? row.payload.customFieldTaskIds.filter((id): id is string => typeof id === 'string')
                    : undefined;
                  const customFieldUpdates = Array.isArray(row.payload.customFieldUpdates)
                    ? row.payload.customFieldUpdates
                        .filter(
                          (item): item is { fieldId: string; taskIds: string[] } =>
                            typeof item === 'object' &&
                            item !== null &&
                            typeof (item as { fieldId?: unknown }).fieldId === 'string' &&
                            Array.isArray((item as { taskIds?: unknown }).taskIds),
                        )
                        .map((item) => ({
                          fieldId: item.fieldId,
                          taskIds: item.taskIds.filter((id): id is string => typeof id === 'string'),
                        }))
                        .filter((item) => item.taskIds.length > 0)
                    : undefined;
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: changedFields.includes('priority') ? 'task.priority_changed' : 'custom_field.changed',
                    projectId: row.payload.projectId,
                    taskIds: row.payload.taskIds.filter((id): id is string => typeof id === 'string'),
                    changedFields,
                    ...(customFieldIds.length > 0 ? { customFieldIds } : {}),
                    ...(customFieldTaskIds ? { customFieldTaskIds } : {}),
                    ...(customFieldUpdates && customFieldUpdates.length > 0 ? { customFieldUpdates } : {}),
                  };
                } else if (
                  row.type === 'projects.triage.created' &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.triageItemId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'triage.received',
                    projectId: row.payload.projectId,
                    triageItemId: row.payload.triageItemId,
                  };
                } else if (
                  row.type === 'projects.cycle.completed' &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.cycleId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'cycle.completed',
                    projectId: row.payload.projectId,
                    cycleId: row.payload.cycleId,
                  };
                } else if (
                  row.type === 'projects.cycle.started' &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.cycleId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'cycle.started',
                    projectId: row.payload.projectId,
                    cycleId: row.payload.cycleId,
                  };
                } else if (
                  row.type === 'projects.milestone.updated' &&
                  row.payload.status === 'completed' &&
                  row.payload.previousStatus !== 'completed' &&
                  typeof row.payload.projectId === 'string' &&
                  typeof row.payload.milestoneId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'milestone.completed',
                    projectId: row.payload.projectId,
                    milestoneId: row.payload.milestoneId,
                  };
                } else if (
                  row.type === 'projects.goal.health_changed' &&
                  typeof row.payload.goalId === 'string' &&
                  (row.payload.health === 'on_track' ||
                    row.payload.health === 'at_risk' ||
                    row.payload.health === 'off_track') &&
                  Array.isArray(row.payload.projectIds)
                ) {
                  const linkedProjectIds = row.payload.projectIds
                    .filter((id): id is string => typeof id === 'string')
                    .slice(0, PROJECT_AUTOMATION_GOAL_FANOUT_MAX);
                  if (linkedProjectIds.length > 0) {
                    dispatchJob = {
                      orgId: row.org_id,
                      eventId: row.event_id,
                      triggerEvent: 'goal.health_changed',
                      goalId: row.payload.goalId,
                      goalHealth: row.payload.health,
                      projectIds: linkedProjectIds,
                    };
                  }
                } else if (
                  row.type === 'projects.budget.threshold_crossed' &&
                  typeof row.payload.projectId === 'string'
                ) {
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'budget.threshold_crossed',
                    projectId: row.payload.projectId,
                  };
                } else if (row.type === MINUTES_PUBLISHED_EVENT && typeof row.payload.meetingId === 'string') {
                  // The minutes of an org-visible meeting were published (#7090): the event carries the meeting's id and the instant, no word of the minutes. The rules it may start are found when the job runs.
                  dispatchJob = {
                    orgId: row.org_id,
                    eventId: row.event_id,
                    triggerEvent: 'meeting.minutes_published',
                    meetingId: row.payload.meetingId,
                    ...(typeof row.payload.publishedAt === 'string' ? { triggeredAt: row.payload.publishedAt } : {}),
                  };
                } else if (
                  row.type === 'sign.envelope.completed' &&
                  row.payload.sourceKind === 'project_acceptance' &&
                  typeof row.payload.sourceId === 'string' &&
                  typeof row.payload.envelopeId === 'string'
                ) {
                  // Cross-app eSign acceptance completion bridge (#8594): guarded by runtime.appOn(orgId, 'projects') inside the job worker.
                  dispatchJob = {
                    kind: 'esign_acceptance_completed',
                    orgId: row.org_id,
                    eventId: row.event_id,
                    projectId: row.payload.sourceId,
                    envelopeId: row.payload.envelopeId,
                    ...(typeof row.payload.certificateCode === 'string' &&
                    row.payload.certificateCode.trim().length > 0 &&
                    row.payload.certificateCode.trim().length <= 64
                      ? { certificateCode: row.payload.certificateCode.trim() }
                      : {}),
                  };
                } else if (
                  row.type === PAYMENT_COLLECTION_RECEIVED_EVENT &&
                  typeof row.payload.intentId === 'string' &&
                  typeof row.payload.amount === 'string' &&
                  (row.payload.currency === undefined ||
                    row.payload.currency === 'VND' ||
                    row.payload.currency === 'USD' ||
                    row.payload.currency === 'EUR')
                ) {
                  // Cross-app Finance payment collection webhook -> Projects milestone collection sync (#9733).
                  // Guarded by runtime.appOn(orgId, 'projects', { fresh: true }) inside runProjectsAutomationDispatchJob.
                  dispatchJob = {
                    kind: 'payment_collection_received',
                    orgId: row.org_id,
                    eventId: row.event_id,
                    intentId: row.payload.intentId,
                    amount: row.payload.amount,
                    ...(row.payload.currency !== undefined ? { currency: row.payload.currency } : {}),
                    ...(typeof row.payload.paidAt === 'string' ? { paidAt: row.payload.paidAt } : {}),
                    ...(typeof row.payload.provider === 'string' && row.payload.provider.trim().length > 0
                      ? { provider: row.payload.provider.trim().slice(0, 32) }
                      : {}),
                  };
                }
                if (dispatchJob) {
                  const singletonId =
                    dispatchJob.kind === 'esign_acceptance_completed'
                      ? esignAcceptanceRecoveryEventId(dispatchJob.envelopeId)
                      : row.event_id;
                  return boss.send(QUEUES.projectsAutomationDispatch, dispatchJob, {
                    singletonKey: jobKey(row.org_id, QUEUES.projectsAutomationDispatch, singletonId),
                    retryLimit: AGENT_RETRY_LIMIT,
                    retryDelay: 10,
                    retryBackoff: true,
                  });
                }
              }
              return null;
            }),
          );
        });
        for (const eventId of settledBalanceConfirmEvents) {
          balanceConfirmTriageAttempts.delete(eventId);
        }
        if (Math.max(sent, claimedCount) < 100) break;
      }
      for (;;) {
        const sent = await relayBatch(deps.workerDb, boss, async (trx) => {
          const { rows } = await sql<InboundRow>`SELECT * FROM ludy_kernel.inbound_claim(100)`.execute(trx);
          return rows.map(
            (row) => (boss: JobSender) =>
              boss.send(
                QUEUES.inbound,
                {
                  blobId: row.blob_id,
                  sha256: row.raw_sha256,
                  sizeBytes: Number(row.size_bytes),
                  recipient: row.recipient || null,
                } satisfies InboundJob,
                { singletonKey: systemJobKey(QUEUES.inbound, row.blob_id), retryLimit: INBOUND_RETRY_LIMIT, retryDelay: 20, retryBackoff: true },
              ),
          );
        });
        if (sent < 100) break;
      }
      for (;;) {
        const sent = await relayBatch(deps.workerDb, boss, async (trx) => {
          const { rows } = await sql<MailEventRow>`SELECT * FROM ludy_kernel.mail_event_claim(100)`.execute(trx);
          return rows.map(
            (row) => (boss: JobSender) =>
              boss.send(QUEUES.mailEvent, mailEventJob(row) satisfies MailEventJob, {
                singletonKey: systemJobKey(QUEUES.mailEvent, `${row.provider}:${row.provider_event_id}`),
                retryLimit: MAIL_EVENT_RETRY_LIMIT,
                retryDelay: 20,
                retryBackoff: true,
              }),
          );
        });
        if (sent < 100) break;
      }
      if (deps.runtime.installed('email')) {
        for (;;) {
          const sent = await relayBatch(deps.workerDb, boss, async (trx) => {
            const { rows } = await sql<OrgMailEventRow>`SELECT * FROM ludy_email.provider_event_claim(100)`.execute(trx);
            return rows.map(
              (row) => (boss: JobSender) =>
                boss.send(QUEUES.mailEvent, mailEventJob(row, row.org_id) satisfies MailEventJob, {
                  singletonKey: jobKey(row.org_id, QUEUES.mailEvent, `${row.provider}:${row.provider_event_id}`),
                  retryLimit: MAIL_EVENT_RETRY_LIMIT,
                  retryDelay: 20,
                  retryBackoff: true,
                }),
            );
          });
          if (sent < 100) break;
        }
      }
      // A bank feed provider's signed notice (ADR-0039, #2044): the connections that list an account it names get a sync.
      // Only where an adapter is on; without one the route does not exist and nothing is waiting.
      if (finance && deps.channels?.broker && deps.channels.bankFeeds && Object.keys(deps.channels.bankFeeds).length > 0) {
        const adapters = deps.channels.bankFeeds;
        for (;;) {
          const claimed = await relayBatch(deps.workerDb, boss, async (trx) => {
            const rows = await claimBankFeedNotices(trx);
            const seen = new Set<string>();
            return rows.map((row) => {
              // A claimed account no connection lists (a row of nulls), a connection already queued in this batch, or an
              // adapter this deployment does not have: nothing to send, but still a claimed row for the batch's count.
              if (!row.orgId || !row.connectionId || !row.provider || !Object.hasOwn(adapters, row.provider) || seen.has(row.connectionId)) return async () => null;
              seen.add(row.connectionId);
              const target = { orgId: row.orgId, connectionId: row.connectionId } satisfies BankFeedSyncJob;
              return (boss: JobSender) =>
                boss.send(QUEUES.bankFeedSync, target, {
                  // A standard queue's singletonKey dedupes nothing by itself; a time slot per connection does: a provider's
                  // retries of a notice, or one replayed inside its window, are one sync a slot. A pull goes on from the
                  // cursor, so what a deduped notice announced comes with the next pull (the next notice, or the daily one).
                  singletonKey: jobKey(target.orgId, QUEUES.bankFeedSync, target.connectionId),
                  singletonSeconds: BANK_FEED_NOTICE_SLOT_SECONDS,
                  retryLimit: BANK_FEED_SYNC_RETRY_LIMIT,
                  retryDelay: 30,
                  retryBackoff: true,
                });
            });
          });
          if (claimed < BANK_FEED_NOTICE_CLAIM) break;
        }
      }
      // A signed notice of a bank feed whose provider signs with each customer's own secret (Tingee, #4203): the route stored the raw notice under a hook key of one connection; here the connection's sealed secret is opened,
      // the signature (HMAC, constant-time) and the client the body names are checked, and each connection with a good notice gets one coalesced pull. A refused one is counted on its hook (ten in an hour stop it). The claim
      // and the sends share one transaction, so a failure leaves the notices waiting (and the sweep deletes any older than ten minutes). Nothing of a notice is logged: the line below carries counts.
      const hostedFeeds = deps.channels?.bankFeedHosted;
      // A failure of the relay (the database, a broker) must not skip the other relays and sweeps that follow: it is logged by its class only, and the notices stay waiting (or are swept) for the next round.
      try {
        if (finance && deps.channels?.broker && hostedFeeds && Object.keys(hostedFeeds).length > 0) {
          const broker = deps.channels.broker;
          await relayBankFeedHookBatches(
            { workerDb: deps.workerDb, boss, runtime: deps.runtime, broker, providers: hostedFeeds },
            ({ claimed, ok, refused, dropped }) => {
              if (claimed > 0) console.log(`[bank-feed-hook] ${claimed} notice(s): ${ok} verified, ${refused} refused, ${dropped} dropped`);
            },
          );
        }
      } catch (error) {
        console.log(`[bank-feed-hook] relay failed (${error instanceof Error ? error.name : 'unknown'})`);
      }
      // Signed payment collection webhooks (Tingee live, Wave 25-1, #12908, ADR-0025): claims parked raw
      // notices, opens sealed bank_tingee secret in worker, verifies HMAC-SHA512 + +/-5 min replay window,
      // and executes finance.payment_collection.record_webhook_payment (creating ONLY a pending proposal).
      const hostedPaymentCollection = deps.channels?.paymentCollectionHosted;
      try {
        if (finance && deps.channels?.broker && hostedPaymentCollection && Object.keys(hostedPaymentCollection).length > 0) {
          const broker = deps.channels.broker;
          await relayPaymentCollectionHookBatches(
            { workerDb: deps.workerDb, runtime: deps.runtime, broker, providers: hostedPaymentCollection },
            ({ claimed, ok, refused, dropped }) => {
              if (claimed > 0) {
                console.log(`[payment-collection-hook] ${claimed} notice(s): ${ok} verified, ${refused} refused, ${dropped} dropped`);
              }
            },
          );
        }
      } catch (error) {
        console.log(`[payment-collection-hook] relay failed (${error instanceof Error ? error.name : 'unknown'})`);
      }
      // Signed supplier disbursement webhooks (Wave 26-1, #12946, #13037): drain parked notices promptly
      // when disbursement_hook_put_notice notifies ludy_outbox so 100-item batches never wait 5 minutes.
      const relayDisbProviders: Record<string, PaymentDisbursementProvider> = {
        ...(deps.channels?.paymentDisbursementSandbox ? { [deps.channels.paymentDisbursementSandbox.id]: deps.channels.paymentDisbursementSandbox } : {}),
        ...(deps.channels?.paymentDisbursement ? { [deps.channels.paymentDisbursement.id]: deps.channels.paymentDisbursement } : {}),
      };
      try {
        if (finance && deps.channels?.broker && Object.keys(relayDisbProviders).length > 0) {
          const { processed } = await relayDisbursementHookNotices({
            workerDb: deps.workerDb,
            runtime: deps.runtime,
            broker: deps.channels.broker,
            providers: relayDisbProviders,
          });
          if (processed > 0) {
            console.log(`[payment-disbursement-hook] ${processed} notice(s) relayed`);
          }
        }
      } catch (error) {
        console.log(`[payment-disbursement-hook] relay failed (${error instanceof Error ? error.name : 'unknown'})`);
      }
      // A signed push of a marketplace (TikTok Shop, Shopee, Lazada; #4327, S3a of #4315): the route stored the raw push under the hook key of one connection; here the connection's sealed secret is opened, the HMAC is checked
      // (constant-time) and the push must name the connection's own shop or seller, and each connection with a good push gets ONE coalesced poll (ids only: the body is never in a job). A refused one is counted on its hook after the batch
      // commits (ten in an hour stop it). The claim deletes the pushes as it takes them, and the claim and the sends share one transaction, so a failure leaves them waiting (the sweep deletes any older than ten minutes).
      // Nothing of a push is logged: the line below carries counts.
      // The steps below are mirrored by apps/kernel/test/marketplace-push-chain.db.test.ts (its relay()): a change to this loop must be made there too, or the chain test no longer tests what runs.
      const pushProviders = deps.channels?.marketplaceProviders;
      // A failure of the relay (the database, a broker) must not skip the other relays and sweeps that follow: it is logged by its class only, and the pushes stay waiting (or are swept) for the next round.
      try {
        if (finance && deps.channels?.broker && pushProviders && Object.keys(pushProviders).length > 0) {
          const broker = deps.channels.broker;
          const adapters = new Set(Object.keys(pushProviders));
          for (;;) {
            const tally = { ok: 0, refused: 0, dropped: 0 };
            const refusedHooks: Array<{ hookId: string; generation: number }> = [];
            const claimed = await relayBatch(deps.workerDb, boss, async (trx) => {
              const rows = await claimMarketplaceHookNotices(trx);
              const verdicts = await verifyMarketplaceHookNotices({ runtime: deps.runtime, broker, adapters, partnerApps: deps.channels?.marketplacePartnerApps, reject: async (hookId, generation) => void refusedHooks.push({ hookId, generation }) }, rows);
              const seen = new Set<string>();
              return rows.map((row, i) => {
                const verdict = verdicts[i] ?? 'dropped';
                tally[verdict]++;
                if (verdict !== 'ok' || seen.has(row.marketplaceConnectionId)) return async () => null;
                seen.add(row.marketplaceConnectionId);
                const target = { orgId: row.orgId, connectionId: row.marketplaceConnectionId } satisfies MarketplacePollJob;
                return (boss: JobSender) =>
                  boss.send(QUEUES.marketplacePoll, target, {
                    singletonKey: jobKey(target.orgId, QUEUES.marketplacePoll, target.connectionId),
                    singletonSeconds: MARKETPLACE_PUSH_SLOT_SECONDS,
                    retryLimit: MARKETPLACE_POLL_RETRY_LIMIT,
                    retryDelay: 30,
                    retryBackoff: true,
                  });
              });
            });
            // Counted after the commit, as the bank feed relay does (no lock cycle with the claim). A crash here, or a failed count, loses refusals: accepted, a refusal count only slows an attacker down and a push is a hint.
            for (const refused of refusedHooks) await rejectMarketplaceHook(deps.workerDb, refused.hookId, refused.generation);
            if (claimed > 0) console.log(`[marketplace-push] ${claimed} push(es): ${tally.ok} verified, ${tally.refused} refused, ${tally.dropped} dropped`);
            if (claimed < MARKETPLACE_HOOK_CLAIM) break;
          }
        }
      } catch (error) {
        console.log(`[marketplace-push] relay failed (${error instanceof Error ? error.name : 'unknown'})`);
      }
      // The results MISA AMIS posted to its callback (#3903, S4 of #3854): the route stored the signed ones; the organisation of each is found from our own stored push row and the answer is recorded here, because the
      // system context is the worker's alone. Nothing is waiting where the route does not exist (no ClientID).
      if (finance) await runMisaAmisCallbacks({ runtime: deps.runtime, workerDb: deps.workerDb });
      // Meta's data deletion requests for the Ads connection (plan section 9, #2219): the ad accounts a request names are
      // closed and erased in their orgs, then the request is completed. Without the callback nothing is waiting.
      if (ads) await runAdsDeletions({ runtime: deps.runtime, workerDb: deps.workerDb });
      // The notices the webhook parked (#2303): stored under their connections' orgs, then deleted. Nothing is waiting where
      // no connection has a platform that sends them.
      const intake = await runConversationIntake({
        workerDb: deps.workerDb,
        runtime: deps.runtime,
        businessLookup,
        wakeEnabled: Boolean(wakeBroker && wakeBroker.id !== 'none'),
      });
      if (deps.nativePush && intake.stored > 0) void nativePushSweep();
      // Meta's data deletion requests that name conversations (CV6, #2305), the same callback as the Ads one above.
      await runConversationDeletions({ runtime: deps.runtime, workerDb: deps.workerDb });
      await sweepStaleReplies({ workerDb: deps.workerDb, runtime: deps.runtime });
      await sweepStaleHides({ workerDb: deps.workerDb, runtime: deps.runtime });
      await sweepStaleZaloBroadcasts({ workerDb: deps.workerDb, runtime: deps.runtime });
      await reconcileTelegramDisplacements({ workerDb: deps.workerDb, runtime: deps.runtime });
      // What the webhook did not bring (CV5b, #2329): the recent history of an account that is due (the first read of a new or
      // reconnected one, then hourly) and the name of a customer who has none yet, for the providers whose adapters can read them. The
      // history read only runs where the deployment has turned it on, once its live check has settled the platform's shapes.
      if (conversationPublishers && conversationBroker) {
        const withMethod = (method: 'history' | 'profile') => {
          const matched = new Set<string>();
          for (const [id, p] of Object.entries(conversationPublishers)) {
            if (typeof p.conversations?.[method] !== 'function') continue;
            if (method === 'history') {
              if (id === 'facebook_page' || id === 'instagram') {
                if (!(deps.channels?.facebookHistory ?? deps.channels?.conversationHistory)) continue;
              } else if (id === 'threads') {
                if (!(deps.channels?.threadsHistory ?? deps.channels?.conversationHistory)) continue;
              } else if (id === 'youtube') {
                if (!(deps.channels?.youtubeHistory ?? deps.channels?.conversationHistory)) continue;
              } else if (id === 'google_business') {
                if (!(deps.channels?.googleBusinessHistory ?? deps.channels?.conversationHistory)) continue;
              } else if (!deps.channels?.conversationHistory) {
                continue;
              }
            }
            matched.add(id);
          }
          for (const [id, adapter] of Object.entries(deps.channels?.conversationAdapters ?? {})) {
            if (typeof adapter?.[method] !== 'function') continue;
            if (method === 'history') {
              if (id === 'tiktok_shop') {
                if (!(deps.channels?.tiktokShopHistory ?? deps.channels?.conversationHistory)) continue;
              } else if (!deps.channels?.conversationHistory) {
                continue;
              }
            }
            matched.add(id);
          }
          return [...matched];
        };
        if (Date.now() - lastConversationSyncAt >= CONVERSATION_SYNC_SWEEP_INTERVAL_MS) {
          lastConversationSyncAt = Date.now();
          try {
            const due = await dueConversationSync(deps.workerDb, { history: withMethod('history'), profile: withMethod('profile') }, 20);
            await requestConversationSync(deps.runtime, due);
          } catch (error) {
            console.error('[relay] conversation sync sweep failed', error);
          }
        }
        // The images customers sent that wait to be fetched (CV5c, #2357); images that will never be fetched are dropped in the same call.
        await requestConversationAttachments(deps.runtime, await dueConversationAttachments(deps.workerDb));
      }
      // Drafts that outlived their time (CV8): in every deployment, with a model or without, since a live draft's text is customer-derived and
      // does not outlive its 7 days (ADR-0041).
      await sweepConversationDrafts({ workerDb: deps.workerDb });
      // The expired "you are replying" markers of the Inbox (CV3).
      await sweepConversationComposing({ workerDb: deps.workerDb });
      // The expired first-seen keys of WhatsApp webhook events (#5085).
      await purgeInboundFirstSeen({ workerDb: deps.workerDb });
      // The campaign draft requests the job never answered (ads W1b): in every deployment, so a member can ask again after 15 minutes.
      await sweepAdsCampaignRequests({ workerDb: deps.workerDb });
      // Creative Asset Studio requests the job never answered (Wave K2, #13207): swept after 15 minutes.
      await sweepAdsCreativeRequests({ workerDb: deps.workerDb });
      // The new conversations Vy drafts a reply for (CV8): only where a model is configured.
      if (deps.conversationWriter) await requestDueConversationDrafts({ runtime: deps.runtime, workerDb: deps.workerDb });
      // The blobs whose images are gone (an erased customer, a purged thread, a removed message): deleted from the store, in every deployment.
      await sweepConversationBlobs({ workerDb: deps.workerDb, store: deps.store });
      // Doomed note attachment blobs across all deletion paths (delete, trash_empty, member_items_purge, PDPL erase, org_purge): swept in every deployment.
      await sweepNoteAttachmentBlobs({ workerDb: deps.workerDb, store: deps.store });
      // Doomed project task attachment blobs across all deletion paths (delete, task remove, detach, PDPL erase, org_purge): swept in every deployment.
      await sweepProjectTaskAttachmentBlobs({ workerDb: deps.workerDb, store: deps.store });
      // Doomed Messenger attachment blobs across all deletion paths (draft delete, message delete, draft sweep, channel cascade, org_purge): swept in every deployment regardless of wakeBroker.
      await sweepMessengerAttachmentBlobs({ workerDb: deps.workerDb, store: deps.store });
      if (deps.runtime.installed('messenger')) {
        await sweepMessengerDraftAttachments({ workerDb: deps.workerDb }).catch((err: unknown) => {
          console.error('[messenger-attachment-sweep] draft sweep failed', err instanceof Error ? err.name : 'error');
        });
      }
      // Doomed sign blobs from erased unsigned meeting minutes envelopes (#6129): swept in every deployment.
      await sweepSignBlobs({ workerDb: deps.workerDb, store: deps.store });
      if (crm) {
        const pendingQuotes = await listPendingShipmentQuotes(deps.workerDb, 50);
        for (const row of pendingQuotes) {
          await boss.send(
            QUEUES.crmOrderShipmentQuote,
            { orgId: row.org_id, shipmentId: row.shipment_id },
            { singletonKey: jobKey(row.org_id, QUEUES.crmOrderShipmentQuote, row.shipment_id), singletonSeconds: 60, retryLimit: 1 },
          );
        }
      }
      if (projects && (await hasGithubWebhookWork(deps.workerDb))) {
        await boss.send(
          QUEUES.projectsGithubWebhook,
          { trigger: 'relay' },
          { singletonKey: systemJobKey(QUEUES.projectsGithubWebhook, 'drain'), singletonSeconds: 5 },
        );
      }
      if (projects && (await hasGithubOutboundWork(deps.workerDb))) {
        await boss.send(
          QUEUES.projectsGithubSweep,
          { trigger: 'relay' },
          { singletonKey: systemJobKey(QUEUES.projectsGithubSweep, 'drain'), singletonSeconds: 5 },
        );
      }
    } catch (error) {
      console.error('[relay]', error);
    } finally {
      running = false;
    }
  };

  const listener = new pg.Client({ connectionString: deps.connectionString, application_name: 'crove-relay-listen' });
  // Without a handler a dropped connection would crash the process; the 1 s timer keeps draining the outbox.
  listener.on('error', (error) => console.error('[relay] listen connection lost', error.message));
  await listener.connect();
  await listener.query('LISTEN ludy_outbox');
  listener.on('notification', () => void relay());
  let billingInvalidateListener: BillingInvalidateListener | null = null;
  if (billingCommercial) {
    billingInvalidateListener = await startBillingInvalidateListener({
      createClient: () =>
        new pg.Client({
          connectionString: deps.connectionString,
          application_name: 'ludy-billing-invalidate-listen',
          keepAlive: true,
          keepAliveInitialDelayMillis: 10_000,
          connectionTimeoutMillis: 10_000,
        }),
      onInvalidate: (orgId) => {
        try {
          billingInvalidate?.(orgId);
        } catch (error) {
          console.warn('[billing-invalidate] worker cache clear failed', error instanceof Error ? error.name : 'unknown');
        }
        enqueueOrgCoworkerReconcile(orgId);
      },
    });
  }
  const timer = setInterval(() => void relay(), 1000);
  void relay();
  const instance = deps.instance ?? hostname();
  const worked = AVAILABLE_MODULES.filter((module) => module === 'kernel' || deps.runtime.installed(module));
  // One beat at a time, in order: the stop's beat below lands after any beat still in flight, never before it (#1887).
  let beats: Promise<void> = Promise.resolve();
  const heartbeat = (modules: readonly string[] = worked) =>
    (beats = beats.then(() => beat(deps.workerDb, instance, modules, deps.build)).catch((error) => console.error('[heartbeat]', error)));
  const heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS);
  await heartbeat();
  // Back-pressure (#894): checked every 10 s; one check at a time, none after stop. Its start and end go to the alert
  // webhook too (the security alerts' target, the prober's chat), when one is set.
  const alertTarget = deps.securityAlerts?.target ?? null;
  let pressureChecking = false;
  const pressureCheck = async () => {
    if (pressureChecking || stopped) return;
    pressureChecking = true;
    try {
      await checkBackPressure({
        work: background,
        readLagSeconds: () => outboxLagSeconds(deps.workerDb),
        thresholdSeconds: deps.outboxLagPauseSeconds ?? DEFAULT_OUTBOX_LAG_PAUSE_SECONDS,
        notify: alertTarget?.webhookUrl
          ? async (text) => {
              const delivery = await postMessage(
                { text: `[Ludy] Worker on ${alertTarget.instance}: ${text}`, ludy: { kind: 'back_pressure', instance: alertTarget.instance } },
                { webhookUrl: alertTarget.webhookUrl, format: alertTarget.webhookFormat, telegramChatId: alertTarget.telegramChatId },
              );
              if (!delivery.ok) console.error(`[back-pressure] could not post the alert: ${delivery.error ?? 'unknown error'}`);
            }
          : undefined,
      });
    } catch (error) {
      console.error('[back-pressure]', error);
    } finally {
      pressureChecking = false;
    }
  };
  const pressureTimer = setInterval(() => void pressureCheck(), BACK_PRESSURE_CHECK_MS);
  // The held sweep (ADR-0053, C3b): the events parked while their app was off go back on the outbox once it is on, oldest first; one sweep at a time, none after stop.
  let releasing = false;
  let lastWaiting = 0;
  const heldCursor: SweepCursor = { after: null };
  const heldSweep = async () => {
    if (releasing || stopped) return;
    releasing = true;
    try {
      const done = await releaseHeld(deps.workerDb, (orgId, app) => deps.runtime.appOn(orgId, app, { fresh: true }), heldCursor);
      // The number that wait is how an app left off for good shows: logged when it changes what is waiting, and when events go back.
      if (done.released > 0 || done.waiting !== lastWaiting) console.log(`[relay] held events: ${done.released} put back, ${done.waiting} still wait (${done.pairs} org and app pairs)`);
      lastWaiting = done.waiting;
    } catch (error) {
      console.error('[relay] held sweep', error);
    } finally {
      releasing = false;
    }
  };
  const heldTimer = setInterval(() => void heldSweep(), HELD_SWEEP_MS);
  if (nativePushTimer) void nativePushSweep();
  console.log('[worker] started');

  return async () => {
    stopped = true;
    clearInterval(timer);
    clearInterval(heartbeatTimer);
    // A clean stop works no module any more, so a module a redeploy leaves out drops out of the prober's job age at
    // once; a worker that dies without this beat keeps its modules counted for 7 days (#1887). Sent first, beside the
    // drain below: a job still running is not queued, and the drain may take the whole stop grace period.
    const lastBeat = heartbeat([]);
    clearInterval(pressureTimer);
    clearInterval(heldTimer);
    if (socialTimer) clearInterval(socialTimer);
    if (removeTimer) clearInterval(removeTimer);
    if (mailTimer) clearInterval(mailTimer);
    if (emailCampaignTimer) clearInterval(emailCampaignTimer);
    if (emailSequenceTimer) clearInterval(emailSequenceTimer);
    if (emailJourneyTimer) clearInterval(emailJourneyTimer);
    if (evergreenTimer) clearInterval(evergreenTimer);
    if (recurringTimer) clearInterval(recurringTimer);
    if (projectsRecurringTimer) clearInterval(projectsRecurringTimer);
    if (projectsRetainerTimer) clearInterval(projectsRetainerTimer);
    if (projectsSopPlaybookTimer) clearInterval(projectsSopPlaybookTimer);
    if (projectsCommsScheduledTimer) clearInterval(projectsCommsScheduledTimer);
    if (reminderTimer) clearInterval(reminderTimer);
    if (queueLowTimer) clearInterval(queueLowTimer);
    if (digestTimer) clearInterval(digestTimer);
    if (todayMailTimer) clearInterval(todayMailTimer);
    if (missingInvoiceTimer) clearInterval(missingInvoiceTimer);
    clearInterval(proposalNudgeTimer);
    clearInterval(mcpProposalNoticeTimer);
    if (nativePushTimer) clearInterval(nativePushTimer);
    clearInterval(mcpEngageReadsNoticeTimer);
    clearInterval(securityTimer);
    if (billingOverageTimer) clearInterval(billingOverageTimer);
    if (billingCoworkerTimer) clearInterval(billingCoworkerTimer);
    if (billingInvalidateListener) await billingInvalidateListener.close();
    if (closingTimer) clearInterval(closingTimer);
    if (documentRequestReminderTimer) clearInterval(documentRequestReminderTimer);
    if (reportTimer) clearInterval(reportTimer);
    if (feedTimer) clearInterval(feedTimer);
    if (listeningTimer) clearInterval(listeningTimer);
    if (refreshTimer) clearInterval(refreshTimer);
    if (hubRevokeTimer) clearInterval(hubRevokeTimer);
    if (calendarTimer) clearInterval(calendarTimer);
    if (repMailboxTimer) clearInterval(repMailboxTimer);
    if (resealTimer) clearInterval(resealTimer);
    if (hrChatTimer) clearInterval(hrChatTimer);
    if (hrChatRemindersTimer) clearInterval(hrChatRemindersTimer);
    if (hrNotificationRemindersTimer) clearInterval(hrNotificationRemindersTimer);
    if (hrCertRenewalTimer) clearInterval(hrCertRenewalTimer);
    if (meetingsTimer) clearInterval(meetingsTimer);
    if (metricsTimer) clearInterval(metricsTimer);
    if (sizeTimer) clearInterval(sizeTimer);
    if (mailInlineReclassifyTimer) clearInterval(mailInlineReclassifyTimer);
    if (vaultBackfillTimer) clearInterval(vaultBackfillTimer);
    if (holdTimer) clearInterval(holdTimer);
    if (accountTimer) clearInterval(accountTimer);
    if (externalTimer) clearInterval(externalTimer);
    if (lateIdTimer) clearInterval(lateIdTimer);
    await listener.end().catch(() => {});
    await boss.stop({ graceful: true, timeout: 10_000 }).catch(() => {});
    if (sentCopyScheduler) await sentCopyScheduler.drain(5_000);
    // Waited for 5 s at most after the drain: a stop that cannot reach the database leaves the modules counted, as a
    // death does.
    await Promise.race([lastBeat, new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
  };
}
