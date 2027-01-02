import { createHash, randomUUID, type X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import type pg from 'pg';
import type { ExtractClient } from '@ludy/extract-contract';
import type { Db } from '@ludy/db';
import { schemaMissing } from '@ludy/db/migrate';
import {
  HELP_CENTER_ARTICLE_SLUG_MAX,
  HELP_CENTER_ORG_SLUG_MAX,
  HR_KIOSK_TOKEN_HEADER,
  brandSlug,
  ACCEPTED_ARCHIVE_TYPES,
  ACCEPTED_UPLOAD_TYPES,
  AGREEMENT_TYPES,
  CAREERS_PAGE_PREFIX,
  DIRECT_UPLOAD_MAX_BYTES,
  EXPENSE_RECEIPT_TYPES,
  HR_EVIDENCE_TYPES,
  HR_BANK_FILE_COLUMNS,
  HR_DECLARATION_KINDS,
  HR_INTERVIEW_BOOKING_PAGE_PATH,
  MAX_IMPORT_BYTES,
  MAX_MEETING_AUDIO_BYTES,
  MAX_MEETING_VIDEO_BYTES,
  MAX_SOCIAL_VIDEO_BYTES,
  MAX_SOCIAL_VIDEO_MS,
  MAX_UPLOAD_BYTES,
  ORG_HEADER,
  NOTE_SHARE_SESSION_HEADER,
  NOTEBOOK_SHARE_PAGE_PREFIX,
  NOTEBOOK_SHARE_SESSION_HEADER,
  NOTEBOOK_SHARE_TOKEN_HEADER,
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES,
  PROJECT_SNAG_PHOTO_MAX_BYTES,
  PROJECT_PORTAL_TOKEN_PATTERN,
  NOTE_SHARE_PAGE_PREFIX,
  PROJECT_INTAKE_PAGE_PREFIX,
  PROJECT_PORTAL_PAGE_PREFIX,
  ROADMAP_VOTER_HEADER,
  SIGN_DEPOSIT_PROOF_MAX_BYTES,
  SIGN_DIRECT_PAGE_PATH,
  extractReferralCodeFromUrl,
  extractUtmFromUrl,
  mergePublicUtm,
  sanitizeAffiliateCode,
  sanitizePublicUtmPayload,
  sanitizeReferralCode,
  SIGN_PAGE_PATH,
  SIGN_PUBLIC_HUB_PAGE_PREFIX,
  SOCIAL_IMAGE_TYPES,
  DEFAULT_EXTENSION_IDS,
  DESKTOP_CLIENT_ID,
  LIVE_CHUNK_MAX_BYTES,
  LIVE_CHUNK_WINDOW_SECONDS,
  LIVE_CHUNK_MAX_COUNT,
  LIVE_CHUNK_MAX_SECONDS,
  MEETING_PLATFORM_TRANSCRIPT_MAX_BYTES,
  RECORDING_STOP_REASONS,
  type RecordingStopReason,
  zExtensionAuthorize,
  XLSX_CONTENT_TYPE,
  accountParents,
  type FixedAsset,
  CASH_FORECAST_DOCUMENTS_MAX,
  type ReceivableReview,
  type HrBankFile,
  type HrDeclarationDocument,
  zHrBankFileQuery,
  zSupplierPaymentBankFileQuery,
  type SupplierPaymentBankFile,
  zHrDeclarationDocument,
  type MisaGoodsCode,
  type HouseholdCnkd,
  type HouseholdQtt,
  type HouseholdS1a,
  type HouseholdS2a,
  type HouseholdS2b,
  type HouseholdS2c,
  type HouseholdS2d,
  type HouseholdS2e,
  type StockCard,
  type StockReportRow,
  type UploadPurpose,
  VOUCHER_TYPES,
  type VoucherType,
  zEmailPreviewTicketInput,
  zMailMessagePreviewTicketInput,
  type MailMessagePreviewSourceView,
  zMeetingTranscriptImport,
  BALANCE_CONFIRMATION_TOKEN_PATTERN,
  DOCUMENT_REQUEST_TOKEN_PATTERN,
  PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES,
  PROJECT_WORK_ORDER_TOKEN_PATTERN,
  WORK_ORDER_TOKEN_HEADER,
  conversationAttachmentMaxBytes,
  type ConversationAttachmentKind,
  zRecordingStopReason,
  type ConversationAttachmentType,
  type ExportTemplateBuiltinId,
  HELP_CENTER_PUBLIC_PREFIX,
  ROADMAP_DEFAULT_BOARD_SENTINEL,
  ROADMAP_PAGE_PREFIX,
  WEB_CHAT_TOKEN_HEADER,
  WEB_CHAT_WIDGET_HEADER,
} from '@ludy/kernel-contract';
import {
  BlobConflictError,
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  DomainError,
  archiveKey,
  EXTENSION_SCOPES,
  fileKey,
  openVerified,
  putFile,
  readVerified,
  sha256Hex,
  stagedWriteFor,
  decryptBlobChunks,
  generateMediaDataKey,
  hasFreshMfa,
  mapPlaintextRangeToChunks,
  plaintextLengthFromCiphertextLength,
  unwrapMediaKeyWithSubkey,
  wrapMediaKeyWithSubkey,
  type BlobMediaBinding,
  type BlobStore,
  type CredentialBroker,
  type ExtensionScope,
  type MediaKeyBinding,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { myOrgs, ORG_NOT_OFFBOARDING, OWNER_RUN_EXPORT_TABLES, type OrgExportView, type OwnerRunExportTable } from '@ludy/kernel';
import {
  JOURNAL_EXPORT_LIMIT,
  MISA_SME_BANK_CREDIT,
  MISA_SME_BANK_DEBIT,
  MISA_SME_CASH_PAYMENT,
  MISA_SME_CASH_RECEIPT,
  MISA_SME_PURCHASE_GOODS,
  MISA_SME_PURCHASE_SERVICE,
  MISA_SME_SALES,
  buildJournalWorkbook,
  buildLedgerWorkbook,
  buildStatementsWorkbook,
  buildStatementsHtkkXml,
  buildFixedAssetsWorkbook,
  buildReceivableReviewWorkbook,
  buildStockWorkbook,
  buildCnkdWorkbook,
  buildQttWorkbook,
  buildS1aWorkbook,
  buildS2aWorkbook,
  buildS2bWorkbook,
  buildS2cWorkbook,
  buildS2dWorkbook,
  buildS2eWorkbook,
  buildMisaWorkbook,
  applyMisaCatalogToTemplate,
  buildMisaCatalogCodeIndex,
  EMPTY_MISA_CATALOG_STORE,
  type MisaCatalogCodeIndex,
  type MisaCatalogEntry,
  type MisaCatalogSlot,
  buildCustomExportWorkbook,
  buildPresetExportWorkbook,
  isBuiltinExportPresetId,
  purchaseRows,
  resolveCashField,
  resolvePurchaseField,
  resolveSalesField,
  buildSupplierPaymentBankFileWorkbook,
  buildFct01NtnnXml,
  buildFctWorkbook,
  toFctExportInput,
  buildVat01Xml,
  buildVatWorkbook,
  vatReportDocumentCount,
  xmlCarryForward,
  cashRows,
  goodsPurchaseRows,
  salesRows,
  servicePurchaseRows,
  type CashVoucher,
  type JournalEntryView,
  type FinancialStatements,
  type StatementsFiling,
  type LedgerBook,
  type PurchaseVoucher,
  type RecordedArchive,
  type RecordedPeriodArchive,
  type SalesVoucher,
  type FctDeclaration,
  type VatDeclaration,
  type VatReport,
} from '@ludy/mod-finance';
import { readLogoImage, renderQuotePdf, type QuoteDocumentData } from '@ludy/mod-crm';
import { buildBankFileWorkbook, buildDeclarationWorkbook, hashKioskDeviceToken } from '@ludy/mod-hr';
import { readYearArchiveManifest, verifyYearArchive } from './year-archive.ts';
import { readPeriodArchiveManifest, verifyPeriodArchive } from './period-archive.ts';
import { hostedLoginTokenOrigin, hostedLoginView } from './auth-hosted-login.ts';
import { oauthSignInView } from './auth-oauth.ts';
import { clientBucket, createDbEmailLimiter, emailSendRequest, type EmailLimiter } from './auth-email-limit.ts';
import {
  createDbInviteChecks,
  createDbRefusalLimiter,
  emailChangeGate,
  emailChangeRefused,
  INVITE_TOKEN_HEADER,
  limitInviteChecks,
  methodRefused,
  signupAllowed,
  signupGate,
  signupInviteToken,
  SignupRefusalsLimited,
  signupRefusalsLimited,
  signupRefused,
  type InviteChecks,
  type RefusalLimiter,
  type SignupRules,
} from './auth-signup-policy.ts';
import { actorOf, bearerIssuedToOAuthClient, oauthClientRefused, type Authenticate, type AuthUser } from './auth.ts';
import { BOT_PIECES_IN_FLIGHT_PER_SESSION, botActorOf, botTokenOf, exchangeBotGrant, isBotRefusal, noticeRefusalAtEdge, verifyBotToken, type BotBilling } from './auth-bot.ts';
import { authorizeExtensionRoute, exchangeClientId, exchangeExtensionCode, newExtensionCode, voidUndeliveredExtensionToken, wellFormedExtensionCode, wellFormedVerifier } from './auth-extension.ts';
import { ConcurrencyLimiter, type Semaphore } from './concurrency.ts';
import { onepiece, sealMedia, sizeText, streamPieces } from './media-seal.ts';
import { assembleLivePieces } from './meetings-live-assemble.ts';
import { extractAudioFromVideo, mediaAudioExtractorFor, type MediaAudioExtractor } from './meetings-extract.ts';
import { decryptedWindows, mediaMeasurerFor, unavailable as mediaProbeUnavailable, type MediaMeasurer } from './meetings-measure.ts';
import { MEDIA_TICKET_KEY_LABEL, MEDIA_TICKET_MAX_TTL_SECONDS, MEDIA_TICKET_PURPOSE, peekMediaTicketKeyId, signMediaTicket, verifyMediaTicket, wellFormedMediaTicket } from './media-ticket.ts';
import {
  EMAIL_PREVIEW_TICKET_KEY_LABEL,
  EMAIL_PREVIEW_TICKET_MAX_TTL_SECONDS,
  EMAIL_PREVIEW_TICKET_PURPOSE,
  emailPreviewCsp,
  emailPreviewTicketKey,
  signEmailPreviewTicket,
  verifyEmailPreviewTicket,
  wellFormedEmailPreviewTicket,
} from './email-preview-ticket.ts';
import { embedMailInlineImages } from './mail-inline-images.ts';
import {
  MAIL_PREVIEW_TICKET_KEY_LABEL,
  MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS,
  MAIL_PREVIEW_TICKET_PURPOSE,
  mailPreviewCsp,
  mailPreviewTicketKey,
  signMailPreviewTicket,
  verifyMailPreviewTicket,
  wellFormedMailPreviewTicket,
} from './mail-preview-ticket.ts';
import { BODY_STALL_TIMEOUT_MS } from './upload-timeouts.ts';
import { logEvent, runWithLogContext, setLogContext } from './log.ts';
import { apiOrigins, appOrigins, appUrl, isAllowedAppOrigin, publicAuthUrl, resolveAllowedApiOrigin, type Config } from './config.ts';
import { buildEmailApiV1OpenApiSpec } from './email-api-v1-openapi.ts';
import { corsMiddleware } from './cors.ts';
import { exportAad, exportSealer } from './export-seal.ts';
import { streamedBody } from './owner-run-export.ts';
import { MAX_EMAIL_BYTES, acceptInboundEmail, secretMatches } from './inbound.ts';
import { MAX_MAIL_WEBHOOK_BYTES, acceptMailWebhook } from './mail-events.ts';
import {
  EMAIL_PROVIDER_WEBHOOKS_PER_MINUTE,
  EMAIL_PROVIDER_WEBHOOK_PATH,
  acceptEmailProviderWebhook,
  isValidEmailProviderName,
  isValidEmailProviderWebhookKey,
} from './email-provider-webhook.ts';
import { MAX_BANK_FEED_WEBHOOK_BYTES, acceptBankFeedWebhook } from './bank-feed-webhook.ts';
import { BANK_FEED_HOOKS_PER_MINUTE, MAX_BANK_FEED_HOOK_BYTES, acceptBankFeedHook, bankFeedHookAckOf } from './bank-feed-hook.ts';
import type { PaymentDisbursementProvider } from '@ludy/payment-disbursement';
import {
  acceptDisbursementHook,
  DISBURSEMENT_HOOKS_PER_MINUTE,
  DISBURSEMENT_WEBHOOKS_PER_MINUTE,
  MAX_DISBURSEMENT_HOOK_BYTES,
} from './payment-disbursement-webhook.ts';
import {
  MAX_PAYMENT_COLLECTION_HOOK_BYTES,
  PAYMENT_COLLECTION_HOOKS_PER_MINUTE,
  acceptPaymentCollectionWebhook,
} from './payment-collection-hook.ts';
import { acceptPaymentCollectionHook } from './payment-collection-webhook.ts';
import {
  SANDBOX_COLLECTION_SECRET,
  sandboxPaymentCollection,
  type PaymentCollectionProvider,
} from '@ludy/payment-collection';
import { MARKETPLACE_APP_PUSHES_PER_MINUTE, MARKETPLACE_PUSHES_PER_MINUTE, MARKETPLACE_PUSH_ADDRESS_PER_MINUTE, MAX_MARKETPLACE_PUSH_BYTES, acceptMarketplaceAppPush, acceptMarketplacePush, isMarketplaceHookKey } from './marketplace-push-hook.ts';
import type { PartnerApp } from './marketplace-partner-app.ts';
import {
  BITBUCKET_EVENT_HEADER,
  BITBUCKET_REQUEST_UUID_HEADER,
  BITBUCKET_SIGNATURE_HEADER,
  BITBUCKET_WEBHOOK_PATH,
  GITHUB_DELIVERY_HEADER,
  GITHUB_EVENT_HEADER,
  GITHUB_PAT_HOOK_BUDGET_PER_MINUTE,
  GITHUB_PAT_WEBHOOK_PATH,
  GITHUB_SIGNATURE_HEADER,
  GITHUB_WEBHOOK_ADDRESS_LIMIT_PER_MINUTE,
  GITHUB_WEBHOOK_PATH,
  GITLAB_EVENT_HEADER,
  GITLAB_EVENT_UUID_HEADER,
  GITLAB_TOKEN_HEADER,
  GITLAB_WEBHOOK_PATH,
  MAX_GITHUB_WEBHOOK_BYTES,
  acceptGithubAppWebhook,
  acceptGithubPatHook,
  isGithubHookKey,
  type GithubAppWebhookConfig,
} from './projects-github-webhook.ts';
import {
  ListeningDeliveryReplayCache,
  MAX_SOCIAL_LISTENING_WEBHOOK_BYTES,
  SOCIAL_LISTENING_DELIVERY_HEADER,
  SOCIAL_LISTENING_SIGNATURE_HEADER,
  SOCIAL_LISTENING_TIMESTAMP_HEADER,
  SOCIAL_LISTENING_WEBHOOK_ADDRESS_LIMIT_PER_MINUTE,
  SOCIAL_LISTENING_WEBHOOK_PATH,
  SOCIAL_LISTENING_WEBHOOK_SOURCE_LIMIT_PER_MINUTE,
  acceptSocialListeningWebhook,
  isValidListeningHookKey,
  verifyListeningWebhookHeaders,
} from './social-listening-webhook.ts';
import {
  MESSENGER_INCOMING_WEBHOOK_HOOK_LIMIT_PER_MINUTE,
  MESSENGER_INCOMING_WEBHOOK_IP_LIMIT_PER_MINUTE,
  MESSENGER_INCOMING_WEBHOOK_MAX_BYTES,
  MESSENGER_INCOMING_WEBHOOK_PATH,
  MESSENGER_WEBHOOK_TOKEN_HEADER,
  extractMessengerWebhookToken,
  handleMessengerIncomingWebhook,
  isValidMessengerHookKey,
  sha256HexUtf8,
} from './messenger-incoming-webhook.ts';
import { MAX_MISA_AMIS_CALLBACK_BYTES, acceptMisaAmisCallback, unsignedMisaAmisLimiterFor } from './misa-amis-callback.ts';
import type { AmisCallbackKey } from '@ludy/misa-amis';
import { FACEBOOK_MAX_NOTICE_BYTES, TELEGRAM_MAX_NOTICE_BYTES, WHATSAPP_MAX_NOTICE_BYTES, ZALO_MAX_NOTICE_BYTES } from '@ludy/channel';
import { ZALO_SIGNATURE_HEADER, ZALO_WEBHOOK_PATH, ZaloReplayCache, acceptZaloWebhook, type ZaloWebhookConfig } from './zalo-webhook.ts';
import { ZOOM_MAX_NOTICE_BYTES, ZOOM_SIGNATURE_HEADER, ZOOM_TIMESTAMP_HEADER, ZOOM_WEBHOOK_PATH, ZoomReplayCache, acceptZoomWebhook, type ZoomWebhookConfig } from './zoom-webhook.ts';
import { TELEGRAM_SECRET_HEADER, TELEGRAM_WEBHOOK_PATH, TELEGRAM_UNAUTHORIZED, TelegramReplayCache, acceptTelegramWebhook, telegramWebhookAuthorized, type TelegramWebhookConfig } from './telegram-webhook.ts';
import { FACEBOOK_SIGNATURE_HEADER, FACEBOOK_WEBHOOK_PATH, FacebookReplayCache, acceptFacebookWebhook, verifyFacebookWebhookChallenge, type FacebookWebhookConfig } from './facebook-webhook.ts';
import { WHATSAPP_SIGNATURE_HEADER, WHATSAPP_WEBHOOK_PATH, WhatsAppReplayCache, acceptWhatsAppWebhook, verifyWhatsAppWebhookChallenge, type WhatsAppWebhookConfig } from './whatsapp-webhook.ts';
import { ADS_DELETION_PATH, MAX_ADS_DELETION_BYTES } from './ads-deletion.ts';
import { acceptMetaDeletion, metaDeletionStatus, renderMetaDeletionStatus } from './meta-deletion.ts';
import { mergeAppPreviousCutover, resolveMetaPreviousPolicies, type MetaPreviousUntilInput } from './meta-previous-signatures.ts';
import type { BankFeedProvider } from '@ludy/bank-feed';
import { createInviteMailSender } from './invite-mail.ts';
import { createCredentialBroker } from './credentials.ts';
import { pgBossSchemaVersion } from './jobs-schema.ts';
import type { MailProvider } from './mail.ts';
import { RateLimiter, type RateLimitDecision } from './rate-limit.ts';
import { DraftBudget } from './ai-draft-limit.ts';
import { mountMcp, mountOauthProvider } from './mcp-endpoint.ts';
import { mountPartnerApiV1 } from './partner-api-v1.ts';
import type { OauthServer } from './oauth-server.ts';
import { reviewAnswer, reviewFile, reviewMedia, reviewView, REVIEW_ANSWERS_PER_MINUTE, REVIEW_ANSWERS_PER_TOKEN_PER_MINUTE, REVIEW_FILES_PER_MINUTE, REVIEW_VIEWS_PER_MINUTE } from './review-link.ts';
import { minutesView, MINUTES_VIEWS_PER_MINUTE } from './minutes-link.ts';
import {
  DOCUMENT_REQUEST_TOKEN_HEADER,
  DOCUMENT_REQUEST_TOKEN_UPLOADS_PER_MINUTE,
  DOCUMENT_REQUEST_TOKEN_VIEWS_PER_MINUTE,
  DOCUMENT_REQUEST_UPLOAD_MAX_BYTES,
  DOCUMENT_REQUEST_UPLOAD_MAX_CONCURRENT,
  DOCUMENT_REQUEST_UPLOAD_PER_IP_CONCURRENT,
  DOCUMENT_REQUEST_UPLOADS_PER_MINUTE,
  DOCUMENT_REQUEST_VIEWS_PER_MINUTE,
  documentRequestPublicUpload,
  documentRequestPublicView,
} from './document-request-link.ts';
import {
  BALANCE_CONFIRM_RESPOND_MAX_CONCURRENT,
  BALANCE_CONFIRM_RESPOND_PER_IP_CONCURRENT,
  BALANCE_CONFIRM_RESPONDS_PER_MINUTE,
  BALANCE_CONFIRM_TOKEN_HEADER,
  BALANCE_CONFIRM_TOKEN_RESPONDS_PER_MINUTE,
  BALANCE_CONFIRM_TOKEN_VIEWS_PER_MINUTE,
  BALANCE_CONFIRM_VIEWS_PER_MINUTE,
  balanceConfirmationPublicRespond,
  balanceConfirmationPublicView,
} from './balance-confirm-link.ts';
import {
  CAREERS_CV_MAX_BYTES,
  CAREERS_JSON_MAX_BYTES,
  CAREERS_OPENING_APPLIES_PER_MINUTE,
  CAREERS_PUBLIC_APPLIES_PER_MINUTE,
  CAREERS_PUBLIC_VIEWS_PER_MINUTE,
  runPublicCareersApply,
  runPublicCareersView,
  type CareersApplyRawInput,
} from './hr-careers-http.ts';
import {
  INTERVIEW_BOOKING_BOOKS_PER_MINUTE,
  INTERVIEW_BOOKING_JSON_MAX_BYTES,
  INTERVIEW_BOOKING_VIEWS_PER_MINUTE,
  runPublicInterviewBookingBook,
  runPublicInterviewBookingView,
} from './hr-interview-booking-http.ts';
import {
  PREBOARDING_OCR_JSON_MAX_BYTES,
  PREBOARDING_OCR_PER_MINUTE,
  PREBOARDING_SUBMITS_PER_MINUTE,
  PREBOARDING_SUBMIT_JSON_MAX_BYTES,
  PREBOARDING_VIEWS_PER_MINUTE,
  PREBOARDING_VIEW_JSON_MAX_BYTES,
  runPublicPreboardingOcrId,
  runPublicPreboardingSubmit,
  runPublicPreboardingView,
} from './hr-preboarding-http.ts';
import {
  KIOSK_OFFLINE_SYNC_MAX_BYTES,
  KIOSK_OFFLINE_SYNC_PER_MINUTE,
  KIOSK_PUNCH_MAX_BYTES,
  KIOSK_PUNCH_PER_MINUTE,
  KIOSK_QR_MAX_BYTES,
  KIOSK_QR_PER_MINUTE,
  KIOSK_STATUS_MAX_BYTES,
  KIOSK_STATUS_PER_MINUTE,
  extractKioskDeviceToken,
  runKioskOfflineSync,
  runKioskPunch,
  runKioskQr,
  runKioskStatus,
} from './hr-kiosk-http.ts';
import { QuoteAcceptError, quoteAcceptPublic, quoteDeclinePublic, quoteLogo, quoteView, readLogoFile, QUOTE_ACCEPTS_PER_MINUTE, QUOTE_DECLINES_PER_MINUTE, QUOTE_LOGO_READS_MAX, QUOTE_VIEWS_PER_MINUTE } from './quote-link.ts';
import {
  orderLogo,
  orderReturnClaimSubmit,
  orderView,
  ORDER_LOGO_READS_MAX,
  ORDER_RETURN_CLAIM_SUBMITS_PER_MINUTE,
  ORDER_VIEWS_PER_MINUTE,
} from './order-link.ts';
import {
  customerPortalFeedbackSubmit,
  customerPortalLogo,
  customerPortalReturnClaimSubmit,
  customerPortalView,
  CUSTOMER_PORTAL_FEEDBACK_SUBMITS_PER_MINUTE,
  CUSTOMER_PORTAL_LOGO_READS_MAX,
  CUSTOMER_PORTAL_RETURN_CLAIM_SUBMITS_PER_MINUTE,
  CUSTOMER_PORTAL_VIEWS_PER_MINUTE,
} from './customer-portal-link.ts';
import {
  feedbackLinkSubmit,
  feedbackLinkView,
  FEEDBACK_SUBMITS_PER_MINUTE,
  FEEDBACK_VIEWS_PER_MINUTE,
} from './feedback-link.ts';
import {
  HELP_CENTER_ARTICLE_PER_MINUTE,
  HELP_CENTER_INQUIRY_BODY_MAX,
  HELP_CENTER_INQUIRY_PER_IP_PER_ORG_PER_HOUR,
  HELP_CENTER_INQUIRY_PER_ORG_PER_MINUTE,
  HELP_CENTER_INQUIRY_REQUESTS_PER_MINUTE,
  HELP_CENTER_LIST_PER_MINUTE,
  HELP_CENTER_VOTE_PER_MINUTE,
  HELP_CENTER_VOTE_PER_TARGET_PER_MINUTE,
  helpCenterPublicArticle,
  helpCenterPublicInquirySubmit,
  helpCenterPublicList,
  helpCenterPublicVote,
  matchPublicHelpCenterPagePath,
  normalizeHelpCenterSlug,
  resolveHelpCenterEmbedFrameAncestors,
} from './help-center-public.ts';
import { reportView, REPORT_VIEWS_PER_MINUTE } from './report-link.ts';
import { registerSignDossierRoutes } from './sign-dossier-http.ts';
import {
  SIGN_DIRECT_EMAIL_OTP_REQUESTS_PER_MINUTE,
  SIGN_DIRECT_OTP_REQUESTS_PER_MINUTE,
  SIGN_DIRECT_OTP_VERIFIES_PER_MINUTE,
  SIGN_DIRECT_PDFS_PER_MINUTE,
  SIGN_DIRECT_STARTS_PER_MINUTE,
  SIGN_DIRECT_TOKEN_OTP_REQUESTS_PER_MINUTE,
  SIGN_DIRECT_TOKEN_OTP_VERIFIES_PER_MINUTE,
  SIGN_DIRECT_TOKEN_PDFS_PER_MINUTE,
  SIGN_DIRECT_TOKEN_STARTS_PER_MINUTE,
  SIGN_DIRECT_TOKEN_VIEWS_PER_MINUTE,
  SIGN_DIRECT_VIEWS_PER_MINUTE,
  resolvePublicDirectPdf,
  runSignDirectOtpRequest,
  runSignDirectOtpVerify,
  runSignDirectStart,
  runSignDirectView,
} from './sign-direct-link.ts';
import {
  SIGN_PUBLIC_HUB_ACTIONS_PER_MINUTE,
  SIGN_PUBLIC_HUB_EMAIL_OTP_REQUESTS_PER_MINUTE,
  SIGN_PUBLIC_HUB_LISTS_PER_MINUTE,
  SIGN_PUBLIC_HUB_TEMPLATE_ACTIONS_PER_MINUTE,
  resolvePublicHubPdf,
  runSignPublicHubAction,
  runSignPublicHubList,
} from './sign-public-hub.ts';
import {
  EMAIL_API_V1_BATCH_MAX_BODY_BYTES,
  EMAIL_API_V1_CANCEL_MAX_BODY_BYTES,
  EMAIL_API_V1_IP_PER_MINUTE,
  EMAIL_API_V1_KEY_PER_MINUTE,
  EMAIL_API_V1_MAX_BODY_BYTES,
  runEmailApiV1AudienceMembersMutate,
  runEmailApiV1ContactUpsert,
  runEmailApiV1DomainsList,
  runEmailApiV1MessageCancel,
  runEmailApiV1MessageGet,
  runEmailApiV1Send,
  runEmailApiV1SendBatch,
  runEmailApiV1SequenceEnroll,
  runEmailApiV1SubscriptionRecord,
  runEmailApiV1SuppressionsList,
  runEmailApiV1TemplateGet,
  runEmailApiV1TemplatesList,
  type EmailApiV1Outcome,
} from './email-api-v1.ts';
import {
  SIGN_API_V1_IP_PER_MINUTE,
  SIGN_API_V1_KEY_DRAFT_PER_MINUTE,
  SIGN_API_V1_KEY_READ_PER_MINUTE,
  SIGN_API_V1_KEY_SEND_PER_MINUTE,
  readSignApiV1ArtifactBytes,
  resolveSignApiV1FileSource,
  runSignApiV1EnvelopeGet,
  runSignApiV1EnvelopeSend,
  runSignApiV1EnvelopesList,
  runSignApiV1FromTemplate,
  runSignApiV1TemplatesList,
  type SignApiV1Outcome,
} from './sign-api-v1.ts';
import {
  SOCIAL_API_V1_IP_PER_MINUTE,
  SOCIAL_API_V1_KEY_MEDIA_PER_MINUTE,
  SOCIAL_API_V1_KEY_READ_PER_MINUTE,
  SOCIAL_API_V1_KEY_WRITE_PER_MINUTE,
  authenticateSocialApiV1Media,
  runSocialApiV1ChannelSetsList,
  runSocialApiV1ChannelsList,
  runSocialApiV1MediaUpload,
  runSocialApiV1PostCreate,
  runSocialApiV1PostGet,
  type SocialApiV1AuthContext,
  type SocialApiV1MediaBodySource,
  type SocialApiV1Outcome,
} from './social-api-v1.ts';
import {
  ROADMAP_PUBLIC_IDEAS_PER_MINUTE,
  ROADMAP_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE,
  ROADMAP_PUBLIC_OTP_REQUESTS_PER_MINUTE,
  ROADMAP_PUBLIC_OTP_VERIFIES_PER_MINUTE,
  ROADMAP_PUBLIC_VIEWS_PER_MINUTE,
  ROADMAP_PUBLIC_VOTES_PER_MINUTE,
  deriveRoadmapClaimKey,
  matchPublicRoadmapPagePath,
  resolveDefaultPublicRoadmapBoard,
  resolveRoadmapEmbedFrameAncestors,
  runPublicRoadmapOtpRequest,
  runPublicRoadmapOtpVerify,
  runPublicRoadmapSubmitIdea,
  runPublicRoadmapView,
  runPublicRoadmapVote,
  verifyRoadmapVoterClaim,
} from './projects-public-roadmap.ts';
import {
  PORTAL_PUBLIC_CHANGE_ORDER_DECIDES_PER_MINUTE,
  PORTAL_PUBLIC_CHANGE_ORDER_TOKEN_DECIDES_PER_MINUTE,
  PORTAL_PUBLIC_CSAT_SUBMITS_PER_MINUTE,
  PORTAL_PUBLIC_CSAT_TOKEN_SUBMITS_PER_MINUTE,
  PORTAL_PUBLIC_DEFECT_PHOTO_TOKEN_UPLOADS_PER_MINUTE,
  PORTAL_PUBLIC_DEFECT_PHOTO_UPLOAD_MAX_CONCURRENT,
  PORTAL_PUBLIC_DEFECT_PHOTO_UPLOAD_PER_IP_CONCURRENT,
  PORTAL_PUBLIC_DEFECT_PHOTO_UPLOADS_PER_MINUTE,
  PORTAL_PUBLIC_DEFECT_SUBMITS_PER_MINUTE,
  PORTAL_PUBLIC_DEFECT_TOKEN_SUBMITS_PER_MINUTE,
  PORTAL_PUBLIC_PROOF_DECIDES_PER_MINUTE,
  PORTAL_PUBLIC_PROOF_FILE_MAX_CONCURRENT,
  PORTAL_PUBLIC_PROOF_FILE_PER_IP_CONCURRENT,
  PORTAL_PUBLIC_PROOF_FILES_PER_MINUTE,
  PORTAL_PUBLIC_PROOF_PINS_PER_MINUTE,
  PORTAL_PUBLIC_PROOF_TOKEN_DECIDES_PER_MINUTE,
  PORTAL_PUBLIC_PROOF_TOKEN_FILES_PER_MINUTE,
  PORTAL_PUBLIC_PROOF_TOKEN_PINS_PER_MINUTE,
  PORTAL_PUBLIC_RFI_SUBMITTAL_DECIDES_PER_MINUTE,
  PORTAL_PUBLIC_RFI_SUBMITTAL_TOKEN_DECIDES_PER_MINUTE,
  PORTAL_PUBLIC_SITE_LOG_PHOTO_MAX_CONCURRENT,
  PORTAL_PUBLIC_SITE_LOG_PHOTO_PER_IP_CONCURRENT,
  PORTAL_PUBLIC_SITE_LOG_PHOTOS_PER_MINUTE,
  PORTAL_PUBLIC_SITE_LOG_TOKEN_PHOTOS_PER_MINUTE,
  PORTAL_PUBLIC_DELIVERABLE_DOWNLOADS_PER_MINUTE,
  PORTAL_PUBLIC_DOC_REQUEST_TOKEN_UPLOADS_PER_MINUTE,
  PORTAL_PUBLIC_DOC_REQUEST_UPLOAD_MAX_CONCURRENT,
  PORTAL_PUBLIC_DOC_REQUEST_UPLOAD_PER_IP_CONCURRENT,
  PORTAL_PUBLIC_DOC_REQUEST_UPLOADS_PER_MINUTE,
  PORTAL_PUBLIC_FEEDBACK_PER_MINUTE,
  PORTAL_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE,
  PORTAL_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE,
  PORTAL_PUBLIC_OTP_REQUESTS_PER_MINUTE,
  PORTAL_PUBLIC_OTP_VERIFIES_PER_MINUTE,
  PORTAL_PUBLIC_VIEWS_PER_MINUTE,
  derivePortalSessionKey,
  formatClearPortalSessionCookie,
  formatPortalSessionSetCookie,
  handleProjectPortalDocumentRequestDownload,
  portalChangeOrderDecide,
  portalCsatSubmit,
  portalDefectPhotoUpload,
  portalDefectSubmit,
  portalDeliverableDownload,
  portalDocumentRequestUpload,
  portalFeedbackSubmit,
  portalOtpRequest,
  portalOtpVerify,
  portalProofDecide,
  portalProofFile,
  portalProofPinCreate,
  portalRfiSubmittalDecide,
  portalSiteLogPhoto,
  portalView,
  verifyPortalSessionForBody,
} from './projects-portal.ts';
import {
  PROJECT_INTAKE_FORM_SUBMITS_PER_MINUTE,
  PROJECT_INTAKE_SUBMITS_PER_MINUTE,
  PROJECT_INTAKE_VIEWS_PER_MINUTE,
  projectIntakeSubmit,
  projectIntakeView,
} from './projects-intake-link.ts';
import {
  WORK_ORDER_PUBLIC_ATTACHMENT_DELETES_PER_MINUTE,
  WORK_ORDER_PUBLIC_SUBMITS_PER_MINUTE,
  WORK_ORDER_PUBLIC_TOKEN_ATTACHMENT_DELETES_PER_MINUTE,
  WORK_ORDER_PUBLIC_TOKEN_SUBMITS_PER_MINUTE,
  WORK_ORDER_PUBLIC_TOKEN_UPLOADS_PER_MINUTE,
  WORK_ORDER_PUBLIC_TOKEN_VIEWS_PER_MINUTE,
  WORK_ORDER_PUBLIC_UPLOAD_MAX_CONCURRENT,
  WORK_ORDER_PUBLIC_UPLOAD_PER_IP_CONCURRENT,
  WORK_ORDER_PUBLIC_UPLOADS_PER_MINUTE,
  WORK_ORDER_PUBLIC_VIEWS_PER_MINUTE,
  handleProjectWorkOrderAttachmentDownload,
  workOrderPublicAttachmentDelete,
  workOrderPublicAttachmentUpload,
  workOrderPublicSubmit,
  workOrderPublicView,
} from './projects-work-order-link.ts';
import {
  NOTE_SHARE_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE,
  NOTE_SHARE_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE,
  NOTE_SHARE_PUBLIC_OTP_REQUESTS_PER_MINUTE,
  NOTE_SHARE_PUBLIC_OTP_VERIFIES_PER_MINUTE,
  NOTE_SHARE_PUBLIC_VIEWS_PER_MINUTE,
  WIKI_SHARE_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE,
  WIKI_SHARE_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE,
  WIKI_SHARE_PUBLIC_OTP_REQUESTS_PER_MINUTE,
  WIKI_SHARE_PUBLIC_OTP_VERIFIES_PER_MINUTE,
  WIKI_SHARE_PUBLIC_TOKEN_VIEWS_PER_MINUTE,
  WIKI_SHARE_PUBLIC_VIEWS_PER_MINUTE,
  deriveNoteShareSessionKey,
  deriveWikiShareSessionKey,
  extractWikiBodyWithToken,
  formatClearNoteShareSessionCookie,
  formatClearWikiShareSessionCookie,
  formatNoteShareSessionSetCookie,
  formatWikiShareSessionSetCookie,
  noteShareOtpRequest,
  noteShareOtpVerify,
  noteShareView,
  verifyNoteShareSessionForBody,
  verifyWikiShareSessionForBody,
  wikiShareOtpRequest,
  wikiShareOtpVerify,
  wikiShareView,
} from './notes-share-link.ts';
import {
  SIGN_ATTACHMENT_MAX_BYTES,
  SIGN_ATTACHMENT_UPLOADS_MAX,
  SIGN_ATTACHMENTS_PER_MINUTE,
  SIGN_DELEGATES_PER_MINUTE,
  SIGN_COMMENTS_PER_MINUTE,
  SIGN_CHANGE_REQUESTS_PER_MINUTE,
  SIGN_TOKEN_CHANGE_REQUESTS_PER_MINUTE,
  runSignChangeRequest,
  SIGN_ENGAGEMENT_PER_MINUTE,
  SIGN_TOKEN_ENGAGEMENT_PER_MINUTE,
  runSignPageEngagement,
  SIGN_DEPOSIT_NOTICE_PER_MINUTE,
  SIGN_DEPOSIT_NOTICE_UPLOADS_MAX,
  SIGN_DEPOSIT_QR_PER_MINUTE,
  SIGN_OTP_REQUESTS_PER_MINUTE,
  SIGN_OTP_VERIFIES_PER_MINUTE,
  SIGN_PASSCODE_VERIFIES_PER_MINUTE,
  SIGN_PDF_READS_MAX,
  SIGN_PDFS_PER_MINUTE,
  SIGN_SUBMITS_PER_MINUTE,
  SIGN_TOKEN_ATTACHMENTS_PER_MINUTE,
  SIGN_TOKEN_COMMENTS_PER_MINUTE,
  SIGN_TOKEN_DELEGATES_PER_MINUTE,
  SIGN_TOKEN_DEPOSIT_NOTICE_PER_MINUTE,
  SIGN_TOKEN_DEPOSIT_QR_PER_MINUTE,
  SIGN_TOKEN_OTP_REQUESTS_PER_MINUTE,
  SIGN_TOKEN_OTP_VERIFIES_PER_MINUTE,
  SIGN_TOKEN_PASSCODE_VERIFIES_PER_MINUTE,
  SIGN_TOKEN_PDFS_PER_MINUTE,
  SIGN_TOKEN_SUBMITS_PER_MINUTE,
  SIGN_TOKEN_VIEWS_PER_MINUTE,
  SIGN_VERIFY_PER_MINUTE,
  SIGN_VIEWS_PER_MINUTE,
  readPublicDepositQrBytes,
  readPublicPdfBytes,
  resolvePublicDepositQr,
  resolvePublicPdf,
  runSignAttachmentUpload,
  runSignComment,
  runSignDecline,
  runSignDelegate,
  resolveSignEmbedFrameAncestors,
  runSignDepositNotice,
  runSignOtpRequest,
  runSignOtpVerify,
  runSignPasscodeVerify,
  runSignSubmit,
  runSignVerify,
  runSignView,
  type SignBilling,
} from './sign-link.ts';
import { bookingFeed, renderBookingFeedIcs } from './booking-feed.ts';
import {
  GIFT_CARD_TOKEN_VIEWS_PER_MINUTE,
  GIFT_CARD_VIEWS_PER_MINUTE,
  extractGiftCardToken,
  giftCardView,
} from './gift-card-link.ts';
import { CALENDAR_FEED_HITS_PER_MINUTE, calendarFeed, renderIcs } from './calendar-feed.ts';
import { notesTodoFeed, renderTodoFeedIcs } from './notes-todo-feed.ts';
import { projectCalendarFeed, renderProjectCalendarFeedIcs } from './projects-calendar-feed.ts';
import {
  BIO_HITS_PER_MINUTE,
  BIO_IMAGE_MAX_CONCURRENT_READS,
  BIO_INQUIRY_BODY_MAX,
  BIO_INQUIRY_PER_IP_PER_SLUG_PER_HOUR,
  BIO_INQUIRY_PER_SLUG_PER_MINUTE,
  BIO_INQUIRY_REQUESTS_PER_MINUTE,
  bioPageCsp,
  bioGo,
  bioImage,
  bioInquirySubmit,
  bioView,
  isValidBioSlug,
  renderBioPage,
  type BioInquiryFormValues,
} from './bio-page.ts';
import {
  LANDING_PAGE_IMAGE_MAX_CONCURRENT_READS,
  LANDING_PAGE_PER_IP_PER_SLUG_PER_HOUR,
  LANDING_PAGE_PER_SLUG_PER_MINUTE,
  LANDING_PAGE_PROMO_CHECKS_PER_MINUTE,
  LANDING_PAGE_SUBMITS_PER_MINUTE,
  LANDING_PAGE_SUBMIT_BODY_MAX,
  LANDING_PAGE_VIEWS_PER_MINUTE,
  extractReferrerHost,
  isValidLandingSlug,
  landingPageCheckout,
  landingPageCsp,
  landingPageImage,
  landingPagePromoPreview,
  landingPageRestockWaitlistJoin,
  landingPageSubmit,
  landingPageView,
  landingValuesForView,
  normalizeLandingCatalogPayload,
  renderLandingPage,
  type LandingPageRenderValues,
  type LandingPageUtms,
} from './landing-page-http.ts';
import {
  WEB_CHAT_CONFIG_PER_MINUTE,
  WEB_CHAT_MESSAGE_BODY_MAX,
  WEB_CHAT_MESSAGE_PER_MINUTE,
  WEB_CHAT_MESSAGE_PER_SESSION_PER_MINUTE,
  WEB_CHAT_POLL_PER_MINUTE,
  WEB_CHAT_READ_BODY_MAX,
  WEB_CHAT_READ_PER_MINUTE,
  WEB_CHAT_SCRIPT_PER_MINUTE,
  WEB_CHAT_SESSION_BODY_MAX,
  WEB_CHAT_SESSION_PER_MINUTE,
  WEB_CHAT_SESSION_PER_WIDGET_PER_MINUTE,
  isValidWebChatToken,
  isValidWebChatWidgetKey,
  renderWebChatWidgetScript,
  resolveWebChatCors,
  toPublicConfigResponse,
  webChatCorsHeaders,
  webChatAttachmentGet,
  webChatMarkRead,
  webChatMessageSend,
  webChatMessagesPoll,
  webChatPublicConfig,
  webChatSessionCreate,
} from './web-chat-http.ts';
import {
  ChallengeStore,
  ConcurrencySemaphore,
  PUBLIC_PAGE_CSP,
  WindowRateLimiter,
  deriveEdgeChallengeSecret,
  formError,
  rateLimit,
  wantsJson,
} from './public-edge.ts';
import {
  EMAIL_SIGNUP_PER_FORM_PER_MINUTE,
  EMAIL_SIGNUP_SUBMITS_PER_MINUTE,
  EMAIL_SIGNUP_VIEWS_PER_MINUTE,
  emailSignupConfirmCommit,
  emailSignupConfirmView,
  emailSignupFormSubmit,
  emailSignupFormView,
  emailSignupPageCsp,
  generateSignupScriptNonce,
  renderSignupConfirmPromptPage,
  renderSignupConfirmResultPage,
  renderSignupFormPage,
  requestMetaSha256,
  validatedEmbedOrigins,
} from './email-signup.ts';
import {
  EMAIL_CLICK_HEADERS,
  EMAIL_CLICK_REDIRECTS_PER_MINUTE,
  resolveCampaignClickRedirect,
} from './email-click.ts';
import {
  EMAIL_OPEN_HEADERS,
  EMAIL_OPEN_PIXEL_GIF,
  EMAIL_OPEN_PIXELS_PER_MINUTE,
  recordCampaignOpen,
} from './email-open.ts';
import { parseUnsubscribeKeyRing, type UnsubscribeKeyRing } from './email-unsubscribe-tokens.ts';
import {
  computePreferencesVersion,
  EMAIL_UNSUBSCRIBE_HEADERS,
  EMAIL_UNSUBSCRIBE_POSTS_PER_MINUTE,
  EMAIL_UNSUBSCRIBE_VIEWS_PER_MINUTE,
  emailUnsubscribeApply,
  emailUnsubscribeView,
  renderGenericUnsubscribePage,
  renderUnsubscribePage,
  UNSUBSCRIBE_PREFS_MAX_BODY,
  type UnsubscribeAction,
} from './email-unsubscribe.ts';
import { createTurnstileVerifier, type TurnstileVerifier } from './turnstile.ts';
import {
  BOOKING_POLLS_PER_MINUTE,
  BOOKING_REQUESTS_PER_MINUTE,
  BOOKING_VIEWS_PER_MINUTE,
  bookingManageAsk,
  bookingManageView,
  bookingRequest,
  bookingStatus,
  bookingView,
  groupSessionPublicCancel,
  groupSessionPublicRegister,
  groupSessionPublicStatus,
} from './booking-page.ts';
import { STATUS_PAGE_CSP, readStatusFile, renderStatusPage, statusView, type ProbeStatus } from './status-page.ts';
import { AUTH_MAIL_TEMPLATE_CSP, AUTH_MAIL_TEMPLATE_ROUTE, renderAuthMailTemplate } from './auth-mail-templates.ts';
import { WEB_MANIFEST_PATH, brandedManifest } from './web-manifest.ts';
import { decodeAvatarDataUrl, fetchChannelAvatarDataUrl } from './channel-avatar-fetch.ts';
import { OAuthPendingSelectionStore } from './oauth-pending-selection.ts';
import {
  findChannelOAuthAttemptMeta,
  OAUTH_RETURN_ORIGIN_PER_MINUTE,
  resolveAllowedReturnOrigin,
  zOAuthReturnOriginInput,
} from './auth-oauth-attempt.ts';
import { opsAlert } from './ops-alert.ts';
import { campaignQrTarget, CAMPAIGN_QR_HITS_PER_MINUTE } from './campaign-qr-link.ts';
import { shortLinkTarget, SHORT_LINK_HITS_PER_MINUTE } from './short-link.ts';
import { ORG_SLUG, attachmentDisposition } from './attachment.ts';
import {
  createAgentProvisioningHttpClient,
  createExternalAgentConnectorsHttpClient,
  createExternalAgentHttpClient,
  NOOP_AGENT_PROVISIONING_PORT,
  NOOP_EXTERNAL_AGENT_CHAT_PORT,
  NOOP_EXTERNAL_AGENT_CONNECTORS_PORT,
  withAiScope,
  type AgentProvisioningPort,
  type AiMeter,
  type ExternalAgentChatPort,
  type ExternalAgentConnectorsPort,
} from '@ludy/agent';
import { mountAdsManagedSpendRoutes } from './ads-managed-spend.ts';
import { mountMessengerAttachmentRoutes } from './messenger-attachments-http.ts';
import { mountUserAvatarRoutes } from './user-avatar-http.ts';
import { mountCoworkerChatRoutes } from './coworker-chat.ts';
import { mountExternalConnectorRoutes } from './external-connectors.ts';
import { CRM_DOSSIER_UPLOAD_MAX_BODY_BYTES, handleCrmCompanyDossierUpload } from './crm-company-dossier-http.ts';
import { handleHrCvExtractPoll, handleHrCvExtractUpload } from './hr-cv-http.ts';
import { mountMeetingTranscriptExtractRoutes } from './meeting-transcript-extract-http.ts';
import { handleSignDocxConvertPoll, handleSignDocxConvertUpload } from './sign-docx-http.ts';
import type { ModelPort } from './member-vy-ports.ts';
import type { SignAi } from './sign-ai.ts';
import type {
  CoworkerBillingEntitlementItem,
  CoworkerBillingSnapshotPort,
  CoworkerBillingSnapshotResult,
  ResourceQuotasSnapshot,
} from '@ludy/kernel';

type HttpBillingSnapshotPort = (
  orgId: string,
) => Promise<
  | { readonly kind: 'self_host' }
  | { readonly kind: 'unavailable'; readonly reason?: string | undefined }
  | {
      readonly kind: 'fresh';
      readonly snapshot: {
        readonly coworkers?: readonly CoworkerBillingEntitlementItem[] | undefined;
        readonly quotas?: ResourceQuotasSnapshot['quotas'] | undefined;
      };
    }
  | {
      readonly kind: 'stale';
      readonly snapshot: {
        readonly coworkers?: readonly CoworkerBillingEntitlementItem[] | undefined;
        readonly quotas?: ResourceQuotasSnapshot['quotas'] | undefined;
      };
    }
>;

function toCoworkerBillingSnapshotPort(port: HttpBillingSnapshotPort | undefined): CoworkerBillingSnapshotPort | undefined {
  if (!port) return undefined;
  return async (orgId: string): Promise<CoworkerBillingSnapshotResult> => {
    const res = await port(orgId);
    if (res.kind === 'self_host') return { kind: 'self_host' };
    if (res.kind === 'unavailable') return res.reason !== undefined ? { kind: 'unavailable', reason: res.reason } : { kind: 'unavailable' };
    if (!res.snapshot.coworkers) return { kind: 'unavailable' };
    return res.kind === 'fresh'
      ? { kind: 'fresh', snapshot: { coworkers: res.snapshot.coworkers } }
      : { kind: 'stale', snapshot: { coworkers: res.snapshot.coworkers } };
  };
}
import {
  BILLING_INVALIDATE_CHANNEL,
  BILLING_INVALIDATE_MAX_BYTES,
  BILLING_INVALIDATE_PATH,
  BILLING_INVALIDATE_PER_MINUTE,
  verifyBillingInvalidateRequest,
  type BillingInvalidateKeyConfig,
} from './billing-invalidate.ts';
import { createRpcHandler, resolveMembership, resolveOrg, type BookingReader, type RpcChannels, type SocialDrafter } from './rpc.ts';
import {
  EXTERNAL_ORG_WEBHOOK_MAX_BYTES,
  EXTERNAL_ORG_WEBHOOK_PATH,
  EXTERNAL_ORG_WEBHOOK_REPLAY_WINDOW_MS,
  EXTERNAL_ORG_WEBHOOKS_PER_MINUTE,
  ExternalOrgWebhookReplayCache,
  acceptExternalOrgWebhook,
  type ExternalOrgWebhookVerifier,
} from './external-org-webhook.ts';
import type { ConversationReader } from './conversations-ai.ts';
import type { TaxCodeLookup } from './tax-lookup.ts';
import type { PortalSync } from './portal-sync.ts';
import { createVideoStreamProbe, hasVideoTrack, imageSize, sniffVideo, videoDurationMs, type ImageSize } from './media-probe.ts';
import { safeFilename, sniffType } from './sniff.ts';
import { matchesConversationAttachmentSignature, sniffConversationAttachment } from './conversation-media.ts';
import { handleConversationOutboundAttachmentDelete, handleConversationOutboundAttachmentUpload } from './conversation-outbound-media.ts';
import { formatAttachmentContentDisposition, sanitizeAttachmentFilename } from './attachment-helpers.ts';
import { handleMailAttachmentUpload } from './mail-attachments-http.ts';
import { handleNoteAttachmentDownload, handleNoteAttachmentUpload } from './note-attachments.ts';
import {
  PROJECT_ATTACHMENT_CSP,
  handleProjectCommsAttachmentDownload,
  handleProjectCommsAttachmentUpload,
  handleProjectDrawingRevisionDownload,
  handleProjectDrawingRevisionUpload,
  handleProjectProofRevisionDownload,
  handleProjectProofRevisionUpload,
  handleProjectEquipmentPhotoDownload,
  handleProjectEquipmentPhotoUpload,
  handleProjectPunchItemPhotoDownload,
  handleProjectPunchItemPhotoUpload,
  handleProjectSiteLogPhotoDownload,
  handleProjectSiteLogPhotoUpload,
  handleProjectTaskAttachmentDownload,
  handleProjectTaskAttachmentUpload,
} from './project-attachments.ts';
import { handleEnexImportUpload, handleTodoistImportUpload } from './note-imports.ts';
import { directTransferOrigin } from './storage.ts';
import {
  MAX_BUFFERED_BYTES,
  MAX_STREAM_LIFETIME_MS,
  STREAM_CHECK_QUERY,
  STREAM_TICKET_TTL_SECONDS,
  StreamConnection,
  newTicket,
  streamScopeOf,
  STREAM_FILTERED_APPS,
  ticketActor,
  ticketHash,
  wellFormedTicket,
  type StreamHub,
  type StreamScope,
  type TicketBinding,
  type TicketStore,
} from './stream.ts';

// Exchanges of a one-time extension code for a token per minute per client address (#2582): a person signs in a few times.
const EXTENSION_TOKEN_EXCHANGES_PER_MINUTE = 10;
// Requests with an extension token per minute per client address, taken before the token is looked up: a flood of random
// well-formed tokens must not cost a database round trip each. One browser makes a few requests while recording.
const EXTENSION_BEARER_PER_MINUTE = 600;
// Extension bearer write requests per minute per token (#3742): bounds Quick Capture, Web Clipper, and meeting
// capture/upload writes per token independently of the general /api per-user budget.
const EXTENSION_WRITES_PER_MINUTE = 30;
// The meeting bot's two routes (L4b-3, #6081): grant exchanges per client address, and pieces per session (one piece per 5 seconds, so a 15 second cadence stays well under).
const BOT_EXCHANGES_PER_MINUTE = 20;
const BOT_CHUNKS_PER_MINUTE = 12;
// Refused bot requests per client address per minute (a bad token or grant guessed at).
const BOT_REFUSALS_PER_MINUTE = 30;

// A uuid in text form, any case.
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HttpDeps {
  config: Config;
  // The MCP endpoint's authorization server (ADR-0051, #2975), made when OAUTH_SERVER=on: its routes and POST /mcp exist only then.
  oauth?: OauthServer;
  // /readyz fails while a live worker runs a build older than this one (#1952, plan §3.5); off for the "all" process.
  workerBuildCheck?: boolean;
  // When true (standalone api role behind Caddy, #14147), /healthz returns 503 until readiness passes once, then
  // latches 200 in memory so steady-state health checks stay lightweight with zero DB queries.
  healthzGateReady?: boolean;
  runtime: Runtime;
  store: BlobStore;
  broker?: CredentialBroker;
  extract?: ExtractClient;
  // Measures the length of meeting media in crove-media (#2985). Unset: made from config.MEDIA_URL (none when that is unset too).
  mediaMeasurer?: MediaMeasurer;
  // Takes the audio out of a video uploaded as a meeting's audio (#3337); none without MEDIA_URL.
  mediaExtractor?: MediaAudioExtractor;
  authenticate: Authenticate;
  pool: pg.Pool;
  // Optional Kysely handle built by kernel.ts (ludy_app); required when EXTERNAL_ORG_SYNC_MODE=jwt.
  db?: Db;
  aiEnabled: boolean;
  // Outbound mail for invites (issue #129). Unset: off, and the inviter passes the one-time link on.
  mailer?: MailProvider;
  // Dedicated HMAC key ring for Email E6 one-click unsubscribe and preference links (#543).
  unsubscribeKeyRing?: UnsubscribeKeyRing;
  // Refused requests per minute per client address on POST /webhooks/mail/:provider (counted on 400/401, peeked before bodyLimit).
  mailWebhookLimit?: RateLimiter;
  // Refused requests per minute per client address + webhookKey on POST /webhooks/mail/org/:provider/:webhookKey (#11940, Wave C5b).
  emailProviderWebhookLimit?: RateLimiter;
  // Separate higher per-IP ceiling across webhook keys to cap key-guessing without letting one misconfigured org starve peers on shared ESP IPs.
  emailProviderWebhookIpLimit?: RateLimiter;
  // The bank feed adapters that take signed notices, by provider id (ADR-0039): POST /api/bank-feed/<id>/webhook exists
  // for these alone, with finance installed.
  bankFeedWebhooks?: Readonly<Record<string, BankFeedProvider>>;
  // Notices per minute per client address; one is checked and queued per call.
  bankFeedWebhookLimit?: RateLimiter;
  // The bank feed adapters whose provider signs notices with each customer's own secret (Tingee, #4203): POST /api/bank-feed/<id>/webhook/<hookKey> exists for these alone, with finance installed. The address carries a key of one
  // connection (only its SHA-256 is stored); the API stores the raw notice and the worker verifies it with the connection's sealed secret.
  bankFeedHooks?: Readonly<Record<string, BankFeedProvider>>;
  // Requests per minute per client address, checked before the body is read, and notices per minute per hook, checked once the hook is found.
  bankFeedHookLimit?: RateLimiter;
  bankFeedHookBudget?: RateLimiter;
  // Isolated supplier batch payout ("Chi ho") signed webhook hooks (Wave 26-1, #12946):
  // POST /api/payment-disbursement/:provider/webhook/:hookKey validates per-IP rate limit, 16 KB cap,
  // timestamp window, and SHA-256 hookKey lookup (org_app_on('finance') -> opaque 404); worker verifies HMAC-SHA512.
  disbursementHooks?: Readonly<Record<string, PaymentDisbursementProvider>>;
  disbursementHookLimit?: RateLimiter;
  disbursementHookBudget?: RateLimiter;
  // Live payment collection webhooks (Tingee, ADR-0025; Issue #12908):
  // POST /api/payment-collection/:provider/webhook/:hookKey parks raw notices via API-only definer (zero broker.open).
  paymentCollectionLiveHooks?: Readonly<Record<string, PaymentCollectionProvider>>;
  paymentCollectionLiveHookLimit?: RateLimiter;
  paymentCollectionLiveHookBudget?: RateLimiter;
  // Offline sandbox payment collection webhook handlers (dev/tests only; Issue #9532):
  // POST /api/payment-collection/:provider/webhook/:orgId validates raw-body HMAC-SHA512 + +/-5 min replay window.
  paymentCollectionHooks?: Readonly<
    Record<
      string,
      {
        provider: PaymentCollectionProvider;
        resolveSecret: (orgId: string) => Promise<string | null>;
      }
    >
  >;
  paymentCollectionHookLimit?: RateLimiter;
  // The marketplaces whose push (webhook) the route takes (TikTok Shop, Shopee, Lazada; #4346, S2 of #4315): POST /api/marketplace/<adapter>/webhook/<hookKey> exists for these alone, with finance installed, and only where
  // the deployment runs the adapter (MARKETPLACE_PROVIDERS) and holds a credential broker (the worker's relay opens the connection's secret). Unset or empty: the route does not exist.
  // `apps` (#5491, slice 4): the adapters this deployment runs on Ludy's OWN partner app, with the app (its key and secret, from the environment): each gets ONE callback address without a hook key, verified here
  // with the deployment's secret. `appLimit`: requests a minute per client address to that route, counted ahead of the signature (its own limit, not `limit`'s); `appBudget`: the VERIFIED pushes the whole app takes a minute
  // for one adapter, charged only after the signature checks out (#5550; tests pass their own).
  marketplacePush?: { adapters: readonly string[]; limit?: RateLimiter; budget?: RateLimiter; apps?: Readonly<Record<string, PartnerApp>>; appLimit?: RateLimiter; appBudget?: RateLimiter };
  // MISA AMIS's callback with the result of a save (#3903): the route exists only where the deployment holds the ClientID (the HMAC key of the signature); without it the path is not served.
  // The HMAC keys of the callback's signature: one ClientID (MISA AMIS's), or one per product the deployment holds (MISA AMIS and MISA ASP, #4103), tried all, never told apart.
  misaAmisCallback?: { clientId: string } | { keys: readonly AmisCallbackKey[] };
  misaAmisCallbackLimit?: RateLimiter;
  misaAmisCallbackUnsignedLimit?: RateLimiter;
  // Zalo OA's webhook for the conversation core (#2304): the app id and the OA secret key that sign its notices. Unset: the route does
  // not exist.
  zaloWebhook?: ZaloWebhookConfig;
  // Notices per minute per client address for that route.
  zaloWebhookLimit?: RateLimiter;
  // The events that route has parked lately (replay guard); unset: its own, one per process.
  zaloReplays?: ZaloReplayCache;
  // Zoom's webhook for the recording import (meetings integrations C3, #3175): the app's secret token that signs its notices. Unset, or the Meetings module off: the route does not exist.
  zoomWebhook?: ZoomWebhookConfig;
  // Refused or unsigned requests per minute per client address for that route.
  zoomWebhookLimit?: RateLimiter;
  // The notices that route has answered lately (replay guard); unset: its own, one per process.
  zoomReplays?: ZoomReplayCache;
  // Vendor-neutral optional signed internal billing cache-invalidation route (#12738 Slice 1D, Section 4.5).
  // Unset (default self-host when BILLING_ENTITLEMENTS_URL is unset): POST /api/internal/billing/invalidate returns 404.
  billingInvalidate?: {
    keys: BillingInvalidateKeyConfig;
    onInvalidate?: ((orgId: string) => void) | undefined;
    limit?: RateLimiter | undefined;
    now?: (() => number) | undefined;
  };
  // Server-side billing snapshot reader for Cloud paid coworker gating (#12738 Slice 1D) and resource quotas (#13453).
  billingSnapshot?: HttpBillingSnapshotPort | undefined;
  // Vendor-neutral optional signed webhook port for external OIDC org lifecycle events (ADR-0068 Step 2, #8037).
  // Unset (default self-host) or EXTERNAL_ORG_SYNC_MODE=off: POST /api/internal/external-org/webhook returns 404.
  externalOrgWebhook?: {
    verifier: ExternalOrgWebhookVerifier;
    // System runtime connected as ludy_worker (required for kernel.org.sync_external_system).
    workerRuntime: Runtime;
    // Optional Db connected as ludy_app for lookupExternalOrg (defaults to createDb(deps.pool)).
    db?: Db;
    limit?: RateLimiter;
    replays?: ExternalOrgWebhookReplayCache;
    replayWindowMs?: number;
    now?: () => number;
  };
  // Telegram's webhook for the conversation core (#3132): the keys the per-connection secret is derived from. Unset: the route does not exist.
  telegramWebhook?: TelegramWebhookConfig;
  // Refused requests per minute per client address for that route.
  telegramWebhookLimit?: RateLimiter;
  // Verified updates per minute per hook (a flood on a public bot).
  telegramHookLimit?: RateLimiter;
  // The messages that route has parked lately (replay guard); unset: its own, one per process.
  telegramReplays?: TelegramReplayCache;
  // Meta Page webhook for the conversation core (CV2, #2307): the app secret and verify token that guard it. Unset: the route does not exist.
  facebookWebhook?: FacebookWebhookConfig;
  // Refused requests per minute per client address for that route.
  facebookWebhookLimit?: RateLimiter;
  // The comment events that route has parked lately (replay guard); unset: its own, one per process.
  facebookReplays?: FacebookReplayCache;
  // WhatsApp Business webhook for the conversation core (#3131): the app secret and verify token of the WhatsApp product's Meta app. Unset: the route does not exist.
  whatsappWebhook?: WhatsAppWebhookConfig;
  // Refused requests per minute per client address for that route.
  whatsappWebhookLimit?: RateLimiter;
  // The events that route has parked lately (replay guard); unset: its own, one per process.
  whatsappReplays?: WhatsAppReplayCache;
  // Meta's data deletion callback for the Ads connection (plan section 9, #2219): the app secret (and previous secret, #2776) that signs the request. Unset
  // (no Meta ads app configured): the route does not exist. With ads installed only.
  adsDeletion?: { appSecret: string; appSecretPrevious?: string | undefined; verifyPreviousSignatures?: boolean | undefined; verifyPreviousUntil?: MetaPreviousUntilInput };
  // The app that runs ads (the write connection's), when it is set (#2366): the same callback also verifies a request signed by it, and a
  // person's write grant is found by the hash keyed with its secret (and previous secret, #2776). With ads installed only.
  adsWriteDeletion?: { appSecret: string; appSecretPrevious?: string | undefined; verifyPreviousSignatures?: boolean | undefined; verifyPreviousUntil?: MetaPreviousUntilInput };
  // The Pages app's secret for the conversations of the Facebook Pages and Instagram accounts, answered by the same callback (CV6, #2305).
  // The Threads app's secret rides along (#3138): a Threads-only deployment has no Pages secret, so appSecret is optional.
  conversationsDeletion?: {
    appSecret?: string | undefined;
    appSecretPrevious?: string | undefined;
    instagramAppSecret?: string | undefined;
    instagramAppSecretPrevious?: string | undefined;
    threadsAppSecret?: string | undefined;
    threadsAppSecretPrevious?: string | undefined;
    verifyPreviousSignatures?: boolean | undefined;
    verifyPreviousUntil?: MetaPreviousUntilInput;
    pagesVerifyPrevious?: boolean | undefined;
    pagesVerifyPreviousUntil?: MetaPreviousUntilInput;
    instagramVerifyPrevious?: boolean | undefined;
    instagramVerifyPreviousUntil?: MetaPreviousUntilInput;
    threadsVerifyPrevious?: boolean | undefined;
    threadsVerifyPreviousUntil?: MetaPreviousUntilInput;
  };
  // Requests per minute per client address for that callback and its status page.
  adsDeletionLimit?: RateLimiter;
  // Per-client budget for Supabase Auth's emails (#190). Unset: the database limiter on `pool`.
  emailLimiter?: EmailLimiter;
  // The member invite checks for AUTH_SIGNUP_POLICY (#350, #563). Unset: the database checks on `pool`.
  signupInviteChecks?: InviteChecks;
  // The cap on sign-up refusals that tell who holds an invite (#564). Unset: the database limiter on `pool`.
  signupRefusalLimiter?: RefusalLimiter;
  // Per-user request limit on /api (issue #162). Default: built from API_RATE_LIMIT_PER_MINUTE; null turns it off.
  rateLimiter?: RateLimiter | null;
  // Per-client budgets of the public review page (#589, #9796). Unset: REVIEW_VIEWS_PER_MINUTE, REVIEW_ANSWERS_PER_MINUTE, REVIEW_ANSWERS_PER_TOKEN_PER_MINUTE.
  reviewLimits?: { views: RateLimiter; answers: RateLimiter; answerTokens?: RateLimiter; files?: RateLimiter };
  // The public report page's budget per client (#643). Unset: REPORT_VIEWS_PER_MINUTE.
  reportLimit?: RateLimiter;
  // The public quote page's budget per client (#2694). Unset: QUOTE_VIEWS_PER_MINUTE.
  quoteLimit?: RateLimiter;
  quoteAcceptLimit?: RateLimiter;
  quoteAcceptTokenLimit?: RateLimiter;
  quoteDeclineLimit?: RateLimiter;
  quoteDeclineTokenLimit?: RateLimiter;
  // The public minutes page's budget per client (#4822), apart from the quote page's. Unset: MINUTES_VIEWS_PER_MINUTE.
  minutesLimit?: RateLimiter;
  // The public quote page's logo budget per client (#2814), apart from the page's. Unset: QUOTE_VIEWS_PER_MINUTE.
  quoteLogoLimit?: RateLimiter;
  // How many logo reads (a stored file read whole into memory) run at once in this process, across every client (#2814). Unset: QUOTE_LOGO_READS_MAX.
  quoteLogoReads?: ConcurrencyLimiter;
  // The public sales order tracking/payment page's budgets per client (#12303) and return/warranty claims (#12631). Unset: ORDER_VIEWS_PER_MINUTE / ORDER_LOGO_READS_MAX.
  orderLimit?: RateLimiter;
  orderLogoLimit?: RateLimiter;
  orderLogoReads?: ConcurrencyLimiter;
  orderReturnClaimLimit?: RateLimiter;
  orderReturnClaimTokenLimit?: RateLimiter;
  // The public Unified Customer Self-Service Hub page's budgets per client (#12389), inline CSAT submit (#12508), and inline return/warranty claim submit (#12631).
  customerPortalLimit?: RateLimiter;
  customerPortalLogoLimit?: RateLimiter;
  customerPortalLogoReads?: ConcurrencyLimiter;
  customerPortalFeedbackLimit?: RateLimiter;
  customerPortalFeedbackTokenLimit?: RateLimiter;
  customerPortalReturnClaimLimit?: RateLimiter;
  customerPortalReturnClaimTokenLimit?: RateLimiter;
  // The public CSAT feedback collector page's budgets per client and per token hash (#12508, Wave G4).
  feedbackViewLimit?: RateLimiter;
  feedbackSubmitLimit?: RateLimiter;
  feedbackSubmitTokenLimit?: RateLimiter;
  // The public Digital Gift Card / Store Credit balance viewer's budgets per client and per token hash (#12629, Wave H3).
  giftCardLimit?: RateLimiter;
  giftCardTokenLimit?: RateLimiter;
  // The public Customer Support Help Center portal's budgets per client and per article target (#13306, Slice 1).
  helpCenterListLimit?: RateLimiter;
  helpCenterArticleLimit?: RateLimiter;
  helpCenterVoteLimit?: RateLimiter;
  helpCenterVoteTargetLimit?: RateLimiter;
  helpCenterInquiryLimits?: {
    requests?: RateLimiter;
    perOrg?: RateLimiter;
    perIpPerOrgHour?: WindowRateLimiter;
    challengeSecret?: string | Buffer;
    challengeDifficulty?: number;
    now?: () => number;
  };
  // Plan entitlements lookup used to fail closed on disabled or un-entitled modules on public edge routes (#3324).
  billing?: SignBilling;
  // Per-client, per-token-hash, and bounded PDF read concurrency limiters for public eSign routes (#3324).
  signLimits?: Partial<{
    views: RateLimiter;
    tokenViews: RateLimiter;
    pdfs: RateLimiter;
    tokenPdfs: RateLimiter;
    pdfReads: ConcurrencyLimiter;
    otpRequest: RateLimiter;
    tokenOtpRequest: RateLimiter;
    otpVerify: RateLimiter;
    tokenOtpVerify: RateLimiter;
    submit: RateLimiter;
    tokenSubmit: RateLimiter;
    delegate: RateLimiter;
    tokenDelegate: RateLimiter;
    comment: RateLimiter;
    tokenComment: RateLimiter;
    engagement: RateLimiter;
    tokenEngagement: RateLimiter;
    changeRequest: RateLimiter;
    tokenChangeRequest: RateLimiter;
    attachment: RateLimiter;
    tokenAttachment: RateLimiter;
    attachmentUploads: ConcurrencyLimiter;
    depositQr: RateLimiter;
    tokenDepositQr: RateLimiter;
    depositNotice: RateLimiter;
    tokenDepositNotice: RateLimiter;
    depositNoticeUploads: ConcurrencyLimiter;
    verify: RateLimiter;
  }>;
  // Per-client and per-token/email rate limiters for public direct signing routes (#3551).
  signDirectLimits?: Partial<{
    views: RateLimiter;
    tokenViews: RateLimiter;
    pdfs: RateLimiter;
    tokenPdfs: RateLimiter;
    otpRequest: RateLimiter;
    tokenOtpRequest: RateLimiter;
    emailOtpRequest: RateLimiter;
    otpVerify: RateLimiter;
    tokenOtpVerify: RateLimiter;
    start: RateLimiter;
    tokenStart: RateLimiter;
  }>;
  // Per-client and per-template/email rate limiters for the public self-service template hub (#3820).
  signPublicHubLimits?: Partial<{
    lists: RateLimiter;
    actions: RateLimiter;
    templateActions: RateLimiter;
    emailOtpRequest: RateLimiter;
  }>;
  // Per-client, per-key-hash, and download concurrency limiters for external /api/v1/sign/* API routes (#4441).
  signApiV1Limits?: Partial<{
    ip: RateLimiter;
    keyRead: RateLimiter;
    keyDraft: RateLimiter;
    keySend: RateLimiter;
    pdfReads: ConcurrencyLimiter;
  }>;
  // Per-client and per-key-hash rate limiters for external /api/v1/email/* API routes (#10368).
  emailApiV1Limits?: Partial<{
    ip: RateLimiter;
    key: RateLimiter;
  }>;
  // Per-client and per-key-hash rate limiters for external /api/v1/social/* API routes (#13453).
  socialApiV1Limits?: Partial<{
    ip: RateLimiter;
    keyRead: RateLimiter;
    keyMedia: RateLimiter;
    keyWrite: RateLimiter;
  }>;
  // Per-client and per-email rate limiters for Projects Public Roadmap public routes (#4399).
  roadmapLimits?: Partial<{
    views: RateLimiter;
    otpRequest: RateLimiter;
    emailOtpRequest: RateLimiter;
    otpVerify: RateLimiter;
    ideas: RateLimiter;
    votes: RateLimiter;
  }>;
  // Per-client rate limiters for Projects Client Portal public routes (#5893, #5894, #6305).
  portalLimits?: Partial<{
    views: RateLimiter;
    otpRequest: RateLimiter;
    emailOtpRequest: RateLimiter;
    otpVerify: RateLimiter;
    emailOtpVerify: RateLimiter;
    feedback: RateLimiter;
    deliverableDownload: RateLimiter;
    deliverableSlots: ConcurrencyLimiter;
    docRequestUploads: RateLimiter;
    docRequestTokenUploads: RateLimiter;
    docRequestUploadSlots: ConcurrencyLimiter;
    changeOrderDecides: RateLimiter;
    changeOrderTokenDecides: RateLimiter;
    rfiSubmittalDecides: RateLimiter;
    rfiSubmittalTokenDecides: RateLimiter;
    csatSubmit: RateLimiter;
    csatTokenSubmit: RateLimiter;
    defectSubmit: RateLimiter;
    defectTokenSubmit: RateLimiter;
    defectPhotoUploads: RateLimiter;
    defectPhotoTokenUploads: RateLimiter;
    defectPhotoUploadSlots: ConcurrencyLimiter;
    proofFiles: RateLimiter;
    proofTokenFiles: RateLimiter;
    proofFileSlots: ConcurrencyLimiter;
    proofPins: RateLimiter;
    proofTokenPins: RateLimiter;
    proofDecides: RateLimiter;
    proofTokenDecides: RateLimiter;
    siteLogPhotos: RateLimiter;
    siteLogTokenPhotos: RateLimiter;
    siteLogPhotoSlots: ConcurrencyLimiter;
    intakeViews: RateLimiter;
    intakeSubmits: RateLimiter;
    intakeFormSubmits: RateLimiter;
    workOrderViews: RateLimiter;
    workOrderTokenViews: RateLimiter;
    workOrderSubmits: RateLimiter;
    workOrderTokenSubmits: RateLimiter;
    workOrderUploads: RateLimiter;
    workOrderTokenUploads: RateLimiter;
    workOrderUploadSlots: ConcurrencyLimiter;
    workOrderAttachmentDeletes: RateLimiter;
    workOrderTokenAttachmentDeletes: RateLimiter;
  }>;
  // Per-client rate limiters for Notes public read-only share link routes (#8344, Wave 17A Slice 2).
  noteShareLimits?: Partial<{
    views: RateLimiter;
    otpRequest: RateLimiter;
    emailOtpRequest: RateLimiter;
    otpVerify: RateLimiter;
    emailOtpVerify: RateLimiter;
  }>;
  // Per-client, per-token-hash, and per-email rate limiters for Notes public multi-page wiki routes (#10619, Wave 34D Slice 1).
  wikiShareLimits?: Partial<{
    views: RateLimiter;
    tokenViews: RateLimiter;
    otpRequest: RateLimiter;
    tokenOtpRequest: RateLimiter;
    emailOtpRequest: RateLimiter;
    otpVerify: RateLimiter;
    tokenOtpVerify: RateLimiter;
    emailOtpVerify: RateLimiter;
  }>;
  // Per-client, per-opening, and CV upload concurrency limiters for HR Stage 7F public careers routes (#5383).
  careersLimits?: Partial<{
    views: RateLimiter;
    applies: RateLimiter;
    openingApplies: RateLimiter;
    cvUploads: ConcurrencyLimiter;
    interviewBookingViews: RateLimiter;
    interviewBookingBooks: RateLimiter;
    preboardingViews: RateLimiter;
    preboardingSubmits: RateLimiter;
    preboardingOcr: RateLimiter;
  }>;
  // Per-IP and per-device-hash rate limiters for HR Stage 38B paired kiosk HTTP edge (#10095).
  kioskLimits?: Partial<{
    statusIp: RateLimiter;
    statusDevice: RateLimiter;
    qrIp: RateLimiter;
    qrDevice: RateLimiter;
    punchIp: RateLimiter;
    punchDevice: RateLimiter;
    offlineSyncIp: RateLimiter;
    offlineSyncDevice: RateLimiter;
  }>;
  // Per-IP, per-token-hash, and upload concurrency limiters for Finance public document-request upload links (#9725, #9824).
  documentRequestLinkLimits?: Partial<{
    views: RateLimiter;
    tokenViews: RateLimiter;
    uploads: RateLimiter;
    tokenUploads: RateLimiter;
    uploadLimiter: ConcurrencyLimiter;
  }>;
  // Per-IP, per-token-hash, and respond concurrency limiters for Finance public balance-confirmation links (#9888).
  balanceConfirmLinkLimits?: Partial<{
    views: RateLimiter;
    tokenViews: RateLimiter;
    responds: RateLimiter;
    tokenResponds: RateLimiter;
    respondLimiter: ConcurrencyLimiter;
  }>;
  // The posting calendar feed's budget per client (#862). Unset: CALENDAR_FEED_HITS_PER_MINUTE.
  calendarFeedLimit?: RateLimiter;
  // The per-client budget of link-in-bio pages, their links and images (#707, #8199), replaceable in tests.
  bioLimit?: RateLimiter;
  bioInquiryLimits?: {
    requests?: RateLimiter;
    perSlug?: RateLimiter;
    perIpPerSlugHour?: WindowRateLimiter;
    challengeSecret?: string | Buffer;
    challengeDifficulty?: number;
    now?: () => number;
  };
  bioImageSemaphore?: ConcurrencySemaphore;
  // Per-client, per-slug, and image concurrency limiters for public campaign landing pages (/p/<slug>, #12123).
  landingPageLimits?: {
    views?: RateLimiter;
    submits?: RateLimiter;
    promoChecks?: RateLimiter;
    perSlug?: RateLimiter;
    perIpPerSlugHour?: WindowRateLimiter;
    now?: () => number;
  };
  landingPageImageSemaphore?: ConcurrencySemaphore;
  // Per-client, per-widget, and per-session rate limiters for public website live chat widget routes (#12307).
  webChatLimits?: Partial<{
    script: RateLimiter;
    config: RateLimiter;
    sessionIp: RateLimiter;
    sessionIpWidgetHour: WindowRateLimiter;
    sessionWidget: RateLimiter;
    messageIp: RateLimiter;
    messageSession: RateLimiter;
    poll: RateLimiter;
    read: RateLimiter;
  }>;
  // The public booking page (#1318): page reads, requests per address, and requests per event type.
  bookingLimits?: { views: RateLimiter; requests: RateLimiter; perType: RateLimiter; polls: RateLimiter };
  // Checks a booking request's Turnstile token (#1353); unset, built from TURNSTILE_SECRET when the deployment sets it.
  turnstile?: TurnstileVerifier | null;
  // The per-client budget of short link redirects (#706), replaceable in tests.
  shortLinkLimit?: RateLimiter;
  campaignQrLimit?: RateLimiter;
  // Exchanges of a one-time code for an extension token per minute per client address (#2582), replaceable in tests.
  extensionTokenLimit?: RateLimiter;
  // Requests per minute per client address that carry an extension token, counted before the token is looked up.
  extensionBearerLimit?: RateLimiter;
  // Write requests per minute per extension token (#3742); null turns it off. Default: EXTENSION_WRITES_PER_MINUTE.
  extensionWriteLimit?: RateLimiter | null;
  // Staged upload completions running at once in this process (issue #223). Default: UPLOAD_COMPLETE_CONCURRENCY.
  uploadCompletes?: ConcurrencyLimiter;
  // Uploads that may be larger than MAX_UPLOAD_BYTES (Social videos, #409) running at once. Default: 2 per process.
  largeUploads?: ConcurrencyLimiter;
  // Meeting video uploads (up to 2 GB held in memory): one per process at a time.
  videoUploads?: ConcurrencyLimiter;
  // How long a raw meeting upload may go without receiving a byte before it is cancelled (tests shorten it).
  mediaStallMs?: number;
  // Refused meeting video tickets per client address (#2703). Default: STREAM_REDEEM_FAILURES_PER_MINUTE.
  videoTicketFailures?: RateLimiter;
  // Meeting video responses being read at once, per user (#2703). Default: VIDEO_STREAMS_PER_USER each, MEETINGS_VIDEO_STREAMS_MAX in all.
  videoStreams?: ConcurrencyLimiter;
  // Every other POST /api/files running at once (#432): each holds its body (up to MAX_FILES_PER_UPLOAD files, about
  // 26 MB) in memory. Default: twice UPLOAD_COMPLETE_CONCURRENCY, and half of that for one user.
  directUploads?: ConcurrencyLimiter;
  // Exports of the books (/api/export/*, GET and the two household worksheets by POST) building at once in this process (#2121). Default: EXPORT_CONCURRENCY, and
  // two of them for one user.
  exports?: ConcurrencyLimiter;
  // Channel connections (ADR-0025): the broker that seals tokens, and whether the sandbox channel is on. Unset: no
  // channel can be connected through the API.
  channels?: RpcChannels;
  // The AI budget meter of an API request's model calls, as the member who made it (#2382). Unset (tests with fake
  // writers): a call to the real model is refused, since the agent package sends none unmetered.
  aiMeter?: (actor: UserActor) => AiMeter;
  // Drafts Social posts with the deployment's model (Social plan S7); unset: AI drafting answers 503.
  socialWriter?: SocialDrafter;
  // Reads a client's message for booking suggestions (#1440); unset: suggestions give the next free slots only.
  bookingReader?: BookingReader;
  // The Inbox's suggested intent and likely contacts (CV3, #2306); unset: no suggestion.
  conversationReader?: ConversationReader;
  // The recorder's Vy summarizing a meeting (#2580, M6 part B2); unset: the summary is off.
  summaryModel?: ModelPort | null;
  // Vy's eSign field placement and risky clause review (#3351); unset: manual signing with AI off.
  signAi?: SignAi['reader'];
  // The deployment's AI prices (AI_PRICE_*), for the cost a translation shows before the click (#3184); unset: no figure.
  aiPrice?: { inputPerMTok: string; outputPerMTok: string };
  // The public tax registry lookup for onboarding (issue #324); unset: off (TAX_CODE_LOOKUP_URL).
  taxLookup?: TaxCodeLookup;
  // Pluggable enterprise tax-code lookup for parties (issue #4988, TC1); false when TAX_LOOKUP_PROVIDER=off.
  partyTaxLookup?: boolean;
  // The assisted purchase-invoice sync from the tax portal (issue #325); unset: off (TAX_PORTAL_SYNC).
  portalSync?: PortalSync;
  // Realtime invalidation (issue #69). Unset: /api/stream answers 404 and the app keeps polling.
  stream?: StreamDeps;
  // Optional wait timeout in ms for worker-side CV PDF/DOCX extraction before returning 202 pending (#4446).
  hrCvWaitMs?: number;
  // Optional wait timeout in ms for worker-side eSign .docx -> PDF conversion before returning 202 pending (#4721).
  signDocxWaitMs?: number;
  // Optional wait timeout in ms for worker-side Meetings .docx transcript extraction before returning 202 pending (#7688).
  meetingsTranscriptExtractWaitMs?: number;
  // Projects GitHub Integration (#5158, ADR-0060): App webhook secrets; unset disables App webhook while PAT hooks stay org/module-gated.
  githubWebhook?: GithubAppWebhookConfig;
  githubWebhookLimits?: Partial<{ address: RateLimiter; hook: RateLimiter }>;
  // BYO social listening & review webhook limits/replays/clock (#9894).
  socialListeningWebhookLimits?: Partial<{ address: RateLimiter; source: RateLimiter }>;
  socialListeningReplays?: ListeningDeliveryReplayCache;
  socialListeningNow?: () => number;
  // External AI coworker chat gateway port (#5682); defaults to NOOP_EXTERNAL_AGENT_CHAT_PORT when AGENT_GATEWAY_URL is unset.
  externalAgentChat?: ExternalAgentChatPort | null;
  // External AI coworker provisioning gateway port (#7289); defaults to NOOP_AGENT_PROVISIONING_PORT when AGENT_GATEWAY_URL is unset.
  agentProvisioning?: AgentProvisioningPort | null;
  // External AI agent connectors bridge port (#11756); defaults to NOOP_EXTERNAL_AGENT_CONNECTORS_PORT when AGENT_GATEWAY_URL is unset.
  externalAgentConnectors?: ExternalAgentConnectorsPort | null;
  coworkerChatConcurrency?: ConcurrencyLimiter;
}

export interface StreamDeps {
  hub: StreamHub;
  tickets: TicketStore;
  // Open streams in this process, and per user (STREAM_MAX_CONNECTIONS, STREAM_MAX_PER_USER).
  slots: ConcurrencyLimiter;
  recheckSeconds: number;
  // Background re-checks running at once in this process (STREAM_RECHECK_CONCURRENCY). Unset: unbounded.
  rechecks?: Semaphore;
  // Failed ticket redeems per client address (issue #281). Default: STREAM_REDEEM_FAILURES_PER_MINUTE.
  redeemFailures?: RateLimiter;
  // Ticket redeems in flight in this process. Default: STREAM_REDEEMS_IN_FLIGHT.
  redeems?: ConcurrencyLimiter;
}

// What a refused stream tells the client to wait before it tries again (it polls meanwhile).
export const STREAM_RETRY_SECONDS = 15;
// GET /api/stream redeems its ticket before any user is known, so the redeem is capped by client address instead
// (issue #281). Only failures count: the SPA redeems each fresh ticket once, so a client that keeps presenting unknown,
// spent or expired tickets is probing, and is refused (429) before the database is asked. Per process, like the
// request rate limit; with TRUSTED_PROXY_HOPS unset behind a reverse proxy every client shares the proxy's address and
// so this budget. The budget is peeked before and spent after the redeem, so one burst of concurrent failures may pass
// it by up to the per-address in-flight cap. The in-flight cap bounds the database work of many addresses at once (503 STREAM_BUSY past it), and
// one address may hold only a quarter of it.
export const STREAM_REDEEM_FAILURES_PER_MINUTE = 20;
// Meeting video responses one user may be reading at once through a ticket (#2703): a player opens a few ranges together.
export const VIDEO_STREAMS_PER_USER = 3;
const VIDEO_STREAMS_RETRY_SECONDS = 2;
export const STREAM_REDEEMS_IN_FLIGHT = 32;
export const STREAM_REDEEMS_IN_FLIGHT_PER_CLIENT = 8;

// Store errors that are not server faults. A blob missing behind a file row, or a key holding other bytes, is
// still logged: either one means storage and database disagree. Other store errors (access, I/O) stay 500.
function storeProblem(error: unknown): DomainError | null {
  if (error instanceof BlobNotFoundError) return new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
  if (error instanceof BlobConflictError) return new DomainError('CONFLICT', 409, 'Tệp đã tồn tại với nội dung khác');
  if (error instanceof BlobTooLargeError) return new DomainError('TOO_LARGE', 413, 'Tệp vượt quá 25 MB');
  // The stored object is not the one the file row recorded (red-team S25). Never served; an operator investigates.
  if (error instanceof BlobIntegrityError) return new DomainError('BLOB_INTEGRITY', 500, 'Tệp lưu trữ không khớp với bản đã ghi nhận; đã chặn tải về');
  return null;
}

function problem(c: Context, error: unknown) {
  const store = storeProblem(error);
  const domain = error instanceof DomainError ? error : (store ?? new DomainError('INTERNAL', 500, 'Lỗi hệ thống'));
  // The file's key holds its content hash: in the log (with the error), never in the posted line.
  if (error instanceof BlobIntegrityError) opsAlert('[http] ALERT evidence integrity: a stored file does not match its recorded sha256', error);
  else if (domain.status === 500 || store) console.error('[http]', error);
  // The wait of an org over its upload cap (#7253), where a client that does not show the server's words can read it.
  const wait = (domain.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
  if (domain.code === 'UPLOAD_LIMIT_REACHED' && typeof wait === 'number' && Number.isFinite(wait) && wait > 0) c.header('retry-after', String(Math.ceil(wait)));
  return c.json({ code: domain.code, message: domain.message }, domain.status);
}

// The bytes as a one-chunk stream that calls release once the chunk is taken or the stream is cancelled, and after five
// minutes at the latest, so a connection that neither reads nor closes cannot keep a slot for good.
function held(bytes: Uint8Array, release: () => void): ReadableStream<Uint8Array> {
  setTimeout(release, 5 * 60_000).unref();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(bytes);
      controller.close();
      release();
    },
    cancel() {
      release();
    },
  });
}

export const HELD_STREAM_FAILSAFE_MS = 15 * 60_000;
export const HELD_STREAM_CLEANUP_TIMEOUT_MS = 5_000;

// Streams verified blob chunks directly to an HTTP response while holding the large-transfer slot until EOF, cancel, or failsafe timeout (#414, #9818).
export function heldStream(
  chunks: AsyncIterable<Uint8Array>,
  release: () => void,
  close?: () => Promise<void>,
  failsafeMs: number = HELD_STREAM_FAILSAFE_MS,
  cleanupTimeoutMs: number = HELD_STREAM_CLEANUP_TIMEOUT_MS,
): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]();
  let released = false;
  let closing: Promise<void> | null = null;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamClosedOrErrored = false;

  const releaseSlot = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    release();
  };

  const runStep = (fn: (() => unknown) | undefined): Promise<unknown> => {
    if (!fn) return Promise.resolve();
    try {
      return Promise.resolve(fn());
    } catch (error) {
      return Promise.reject(error);
    }
  };

  const cleanup = (returnIterator: boolean): Promise<void> => {
    if (closing) return closing;
    clearTimeout(timer);
    closing = (async () => {
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Kick off iterator.return() and close() together so closing the underlying handle/socket unblocks any
        // pending iterator.next(), bounded by a short grace timeout so a hung teardown cannot leak the slot.
        const returnDone = returnIterator ? runStep(() => iterator.return?.()) : Promise.resolve();
        const closeDone = runStep(close);
        const settled = Promise.allSettled([returnDone, closeDone]);
        const grace = new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, cleanupTimeoutMs);
          graceTimer.unref();
        });
        await Promise.race([settled, grace]);
      } finally {
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        releaseSlot();
      }
    })();
    return closing;
  };

  const onFailsafeTimeout = () => {
    void cleanup(true).finally(() => {
      if (streamController && !streamClosedOrErrored) {
        streamClosedOrErrored = true;
        try {
          streamController.error(new DOMException('Stream download timed out.', 'TimeoutError'));
        } catch {
          // Stream may already be closed or errored.
        }
      }
    });
  };

  const timer = setTimeout(onFailsafeTimeout, failsafeMs);
  timer.unref();

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    async pull(controller) {
      if (closing) return;
      try {
        const step = await iterator.next();
        if (closing) return;
        if (step.done) {
          await cleanup(false);
          if (!streamClosedOrErrored) {
            streamClosedOrErrored = true;
            try {
              controller.close();
            } catch {
              // Stream may already be closed or cancelled.
            }
          }
          return;
        }
        controller.enqueue(step.value);
      } catch (error) {
        const wasClosing = closing !== null;
        await cleanup(true);
        if (!wasClosing && !streamClosedOrErrored) {
          streamClosedOrErrored = true;
          try {
            controller.error(error);
          } catch {
            // Stream may already be closed or errored.
          }
        }
      }
    },
    async cancel() {
      streamClosedOrErrored = true;
      await cleanup(true);
    },
  });
}

function body(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export const PDF_STREAM_LEASE_MS = 60_000;
export const PUBLIC_PDF_STREAM_LEASE_MS = 15_000;
export const PDF_STREAM_MAX_LEASE_MS = 120_000;
const PDF_STREAM_CHUNK_BYTES = 64 * 1024;

interface OutgoingResponseTarget {
  readonly writableFinished?: boolean;
  readonly closed?: boolean;
  readonly destroyed?: boolean;
  destroy?: () => unknown;
  on?: (event: string, listener: () => void) => unknown;
  once?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
  removeListener?: (event: string, listener: () => void) => unknown;
  addEventListener?: (event: string, listener: () => void) => unknown;
  removeEventListener?: (event: string, listener: () => void) => unknown;
}

// Keep PDF read pool slots held until Node finishes flushing or closes the socket (or until the in-memory Web
// stream finishes/cancels when no Node outgoing response is attached), bounded by a progress-resetting idle lease
// (chunk enqueue and outgoing 'drain') plus an absolute max lease cap (#4682, #5024).
export function releaseOnResponseClose(
  bytes: Uint8Array,
  release: () => void,
  c?: Context,
  leaseMs: number = PDF_STREAM_LEASE_MS,
  maxLeaseMs: number = PDF_STREAM_MAX_LEASE_MS,
): ReadableStream<Uint8Array> {
  const effectiveMaxLeaseMs = Math.max(leaseMs, maxLeaseMs);
  let released = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let detachListeners: (() => void) | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let payload: Uint8Array | null = bytes;
  let streamClosedOrErrored = false;

  const finish = () => {
    if (released) return;
    released = true;
    payload = null;
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (maxTimer !== undefined) {
      clearTimeout(maxTimer);
      maxTimer = undefined;
    }
    detachListeners?.();
    detachListeners = undefined;
    release();
  };

  const outgoing = (c?.env as { outgoing?: OutgoingResponseTarget } | undefined)?.outgoing;
  const signal = c?.req?.raw?.signal;
  let hasOutgoing = false;

  const onLeaseExpired = () => {
    if (released) return;
    finish();
    if (
      outgoing &&
      typeof outgoing.destroy === 'function' &&
      !outgoing.writableFinished &&
      !outgoing.closed &&
      !outgoing.destroyed
    ) {
      try {
        outgoing.destroy();
      } catch {
        // Ignore errors when aborting a stalled outgoing response target.
      }
    }
    if (streamController && !streamClosedOrErrored) {
      streamClosedOrErrored = true;
      try {
        streamController.error(new Error('PDF response stream lease expired'));
      } catch {
        // Stream may already be closed or errored.
      }
    }
  };

  const resetIdleTimer = () => {
    if (released) return;
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    idleTimer = setTimeout(onLeaseExpired, leaseMs);
    idleTimer.unref?.();
  };

  if (signal?.aborted || outgoing?.writableFinished || outgoing?.closed || outgoing?.destroyed) {
    finish();
  } else {
    const cleanups: Array<() => void> = [];
    detachListeners = () => {
      for (const cleanup of cleanups) cleanup();
    };

    if (outgoing && typeof outgoing === 'object') {
      const attach =
        typeof outgoing.on === 'function'
          ? (evt: 'finish' | 'close') => outgoing.on!(evt, finish)
          : typeof outgoing.once === 'function'
            ? (evt: 'finish' | 'close') => outgoing.once!(evt, finish)
            : typeof outgoing.addEventListener === 'function'
              ? (evt: 'finish' | 'close') => outgoing.addEventListener!(evt, finish)
              : null;
      const attachDrain =
        typeof outgoing.on === 'function'
          ? () => outgoing.on!('drain', resetIdleTimer)
          : typeof outgoing.addEventListener === 'function'
            ? () => outgoing.addEventListener!('drain', resetIdleTimer)
            : null;
      if (attach) {
        hasOutgoing = true;
        let drainAttached = false;
        cleanups.push(() => {
          const detach =
            typeof outgoing.off === 'function'
              ? (evt: 'finish' | 'close' | 'drain', fn: () => void) => outgoing.off!(evt, fn)
              : typeof outgoing.removeListener === 'function'
                ? (evt: 'finish' | 'close' | 'drain', fn: () => void) => outgoing.removeListener!(evt, fn)
                : typeof outgoing.removeEventListener === 'function'
                  ? (evt: 'finish' | 'close' | 'drain', fn: () => void) => outgoing.removeEventListener!(evt, fn)
                  : null;
          if (detach) {
            detach('finish', finish);
            detach('close', finish);
            if (drainAttached) {
              detach('drain', resetIdleTimer);
            }
          }
        });
        attach('finish');
        if (!released) attach('close');
        if (!released && attachDrain) {
          drainAttached = true;
          attachDrain();
        }
      }
    }

    if (signal && !released) {
      cleanups.push(() => {
        signal.removeEventListener('abort', finish);
      });
      signal.addEventListener('abort', finish, { once: true });
    }

    if (!released) {
      resetIdleTimer();
      maxTimer = setTimeout(onLeaseExpired, effectiveMaxLeaseMs);
      maxTimer.unref?.();
    }
  }

  let offset = 0;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
      },
      pull(controller) {
        if (streamClosedOrErrored) return;
        if (payload !== null && offset < payload.byteLength) {
          const buf = payload;
          const end = Math.min(offset + PDF_STREAM_CHUNK_BYTES, buf.byteLength);
          const chunk = offset === 0 && end === buf.byteLength ? buf : buf.subarray(offset, end);
          offset = end;
          if (offset >= buf.byteLength) {
            payload = null;
          }
          resetIdleTimer();
          controller.enqueue(chunk);
          return;
        }
        payload = null;
        streamClosedOrErrored = true;
        controller.close();
        if (!hasOutgoing) {
          finish();
        }
      },
      cancel() {
        streamClosedOrErrored = true;
        finish();
      },
    },
    { highWaterMark: 0 },
  );
}

// The shape Supabase Auth uses for its own email limit, so the SPA (auth-js) reads the same error code.
function emailRateLimited(retryAfterSeconds: number): Response {
  const error = { code: 429, error_code: 'over_email_send_rate_limit', msg: 'Đã gửi quá nhiều email; vui lòng thử lại sau' };
  return new Response(JSON.stringify(error), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': String(retryAfterSeconds) },
  });
}

// A token Supabase Auth issued to an OAuth client, refused before it reaches Supabase Auth (issue #277). Same code as
// the kernel's verifier, in Supabase Auth's error shape like `emailRateLimited`, so auth-js reads it as `error.code`.
function oauthClientTokenRefused(): Response {
  const refused = oauthClientRefused();
  const error = { code: refused.status, error_code: refused.code, msg: refused.message };
  return new Response(JSON.stringify(error), { status: refused.status, headers: { 'content-type': 'application/json' } });
}

// With TRUSTED_PROXY_HOPS=0 behind a reverse proxy, every client shares the proxy's address and so one email budget,
// one budget of sign-up refusals and one budget of failed stream ticket redeems.
let proxyWarned = false;
function warnIfUntrustedProxy(c: Context, trustedHops: number): void {
  if (proxyWarned || trustedHops > 0 || !c.req.header('x-forwarded-for')) return;
  proxyWarned = true;
  console.warn(
    '[http] requests carry X-Forwarded-For but TRUSTED_PROXY_HOPS=0: behind a reverse proxy every client shares its address, and so one email budget, one budget of sign-up refusals and one budget of failed stream ticket redeems; set TRUSTED_PROXY_HOPS',
  );
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection',
]);

// Copies headers except hop-by-hop ones, including any the Connection header names.
function forwardable(source: Headers, extraDrop: ReadonlySet<string> = new Set()): Headers {
  const named = new Set(
    (source.get('connection') ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  const out = new Headers();
  source.forEach((value, key) => {
    const name = key.toLowerCase();
    if (!HOP_BY_HOP.has(name) && !named.has(name) && !extraDrop.has(name)) out.set(key, value);
  });
  return out;
}
// Client-supplied forwarding headers are dropped; the proxy sets X-Real-IP from the socket instead. Supabase Auth keys
// its rate limits on X-Real-IP, or on Sb-Forwarded-For when GOTRUE_SECURITY_SB_FORWARDED_FOR_ENABLED is on (#34).
const SPOOFABLE = new Set([
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'x-client-ip',
  'sb-forwarded-for',
]);
// Dropped from every request the auth proxy forwards: the forwarding headers above, and the invite token a sign-up
// carries for the sign-up policy (#563), which is the proxy's to read and none of Supabase Auth's business.
const RECIPIENT_HEADER = 'x-ludy-recipient';
const RETIRED_RECIPIENT_HEADER = 'x-crove-recipient';
const RETIRED_INVITE_HEADER = 'x-crove-invite';

function normalizeHeaderValue(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

function readOrgHeader(c: Context): string | null {
  return normalizeHeaderValue(c.req.header(ORG_HEADER));
}

function readInviteHeader(c: Context): string | undefined {
  return normalizeHeaderValue(c.req.header(INVITE_TOKEN_HEADER)) ?? undefined;
}

function readRecipientHeader(c: Context): string | null {
  const primary = normalizeHeaderValue(c.req.header(RECIPIENT_HEADER));
  if (primary !== null) return primary;
  if (normalizeHeaderValue(c.req.header(RETIRED_RECIPIENT_HEADER)) !== null) {
    throw new DomainError('LEGACY_RECIPIENT_HEADER', 400, 'Header x-crove-recipient has been retired; send x-ludy-recipient instead');
  }
  return null;
}

// Keep retired x-crove-invite scrubbed at proxy egress so dual-header requests never leak it upstream while only x-ludy-invite authorizes signup.
const PROXY_DROPPED = new Set([...SPOOFABLE, INVITE_TOKEN_HEADER, RETIRED_INVITE_HEADER]);
// Public Supabase Auth endpoints the web app needs. Everything else (notably /admin) is not reachable.
const AUTH_PUBLIC_PATHS =
  /^\/(?:token|signup|verify|recover|user|logout|otp|resend|settings|health|authorize|callback|reauthenticate|factors(?:\/[\w-]+(?:\/(?:challenge|verify))?)?|\.well-known\/jwks\.json)$/;
// The status page re-reads the prober's file at most this often (#678).
const STATUS_CACHE_MS = 5_000;
// Signed notices one client address may post a minute: a provider posts a few per bank event, from a handful of addresses.
const BANK_FEED_WEBHOOKS_PER_MINUTE = 120;
// Refused mail webhook requests per minute per client address (verified deliveries are not counted).
const MAIL_WEBHOOKS_PER_MINUTE = 120;
// Refused requests (a bad signature, a body that is no notice) one address may send a minute; verified notices are not counted.
const ZALO_WEBHOOKS_PER_MINUTE = 120;
const ZOOM_WEBHOOKS_PER_MINUTE = 120;
const FACEBOOK_WEBHOOKS_PER_MINUTE = 120;
const WHATSAPP_WEBHOOKS_PER_MINUTE = 120;
const TELEGRAM_WEBHOOKS_PER_MINUTE = 120;
// Verified updates one hook takes a minute: ten a second, far above what a shop's customers write, so only a flood hits it.
const TELEGRAM_VERIFIED_PER_HOOK_PER_MINUTE = 600;
// Meta posts one request per person who removes the app: a few a minute is plenty, and a status page is read by one person.
const ADS_DELETION_PER_MINUTE = 60;
// Quote PDFs one member may take a minute (#2695).
const QUOTE_PDFS_PER_MINUTE = 30;
const MAX_FILES_PER_UPLOAD = 5;
// Multipart POST /api/files buffers the form whole (parseBody), so it stays capped at 100 MiB (+ 2 MiB overhead).
// Larger Social videos (> 100 MiB up to SOCIAL_VIDEO_MAX_BYTES = 500 MiB, #414) stream as a raw request body or
// through presigned staging without buffering in RAM.
const MULTIPART_SOCIAL_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_BODY_LIMIT = MULTIPART_SOCIAL_VIDEO_MAX_BYTES + 2 * 1024 * 1024;
const RAW_SOCIAL_VIDEO_CONTENT_TYPE = /^(?:video\/(?:mp4|quicktime)|application\/octet-stream)(?:;|$)/i;
const SOCIAL_VIDEO_SNIFF_MAX_BYTES = 4096;
// What a completion refused for lack of a slot tells the client to wait; the grant stays unused for 5 minutes.
export const UPLOAD_BUSY_RETRY_SECONDS = 3;
export const EXPORT_BUSY_RETRY_SECONDS = 5;
// Cloudflare Turnstile's origin (#1353): its script and the iframe of its widget, on deployments that set the keys.
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
// Google Picker and Google Identity Services (#3174, ADR-0025 amendment of 2026-11-25), on deployments that set MEETINGS_GOOGLE_PICKER_API_KEY and its app id: the member picks a Meet recording in Google's Picker,
// which needs Google's loader and its iframe, and a short-lived `drive.file` token minted by Google Identity Services. The lists follow Google's own documentation for the two products; the names of the Trusted Types
// policies Google's scripts create are [unverified] until a real browser run (the owner's Google project, #3177), so a name may be added then. Off, nothing of Google's is allowed: the policy is exactly what it was.
export const GOOGLE_PICKER_SCRIPT_SRC = ['https://apis.google.com', 'https://accounts.google.com/gsi/client'] as const;
export const GOOGLE_PICKER_FRAME_SRC = ['https://docs.google.com', 'https://accounts.google.com/gsi/'] as const;
export const GOOGLE_PICKER_CONNECT_SRC = ['https://accounts.google.com/gsi/'] as const;
export const GOOGLE_PICKER_STYLE_SRC = ['https://accounts.google.com/gsi/style'] as const;
// ludy-google is ours (apps/app/src/lib/google-picker.ts: the two script URLs, exactly); the other two are the policies Google's loaders are known to create.
export const GOOGLE_PICKER_TRUSTED_TYPES = ['ludy-google', 'goog#html', 'gapi#gapi'] as const;
// apiOrigin is the API's origin when the app is served apart from it (a split deployment), so its media (a meeting's video by
// ticket) may be played; null when the kernel serves the app itself and 'self' is the API.
// connectOrigin: one more origin the app calls (the hosted login's token endpoint, #2704), or null.
export function contentSecurityPolicy(
  authUrl: string,
  storageOrigin: string | null,
  turnstile = false,
  apiOrigin: string | null = null,
  connectOrigin: string | null = null,
  frameAncestors: readonly string[] | null = null,
  googlePicker = false,
  previewOrigin: string | null = null,
): string {
  // Hosted Supabase Auth lives on another origin; the bundled one is proxied under /auth/v1. With presigned
  // transfers the app also posts uploads to, and fetches downloads from, the bucket's origin.
  const authOrigin = new URL(authUrl, 'http://localhost').origin;
  // Trusted Types (#681, plan Decision 6): the DOM's HTML and script sinks (innerHTML, document.write, a script's src,
  // eval) refuse plain strings, and no policy may be created that would turn one into trusted HTML. The SPA needs
  // none: it renders through React and never sets raw HTML (apps/app/test/trusted-types.test.ts). A sink reached
  // with a string throws instead of running markup an attacker smuggled into the page. One named policy may be created,
  // once (no 'allow-duplicates'): ludy-sw, whose only method gives the service worker's fixed URL to
  // navigator.serviceWorker.register() for browser push (#1238, apps/app/src/lib/push.ts). It has no createHTML or
  // createScript, so the HTML and script sinks still refuse every string. With Turnstile keys set (#1353), the booking
  // page loads Turnstile's script from its origin through a second fixed-URL policy, ludy-turnstile, and the widget
  // runs in an iframe of that origin; without them, nothing of Cloudflare's is allowed.
  const previewFrameSources = [
    ...(turnstile ? [TURNSTILE_ORIGIN] : []),
    ...(googlePicker ? GOOGLE_PICKER_FRAME_SRC : []),
    ...(previewOrigin ? [previewOrigin] : apiOrigin ? [apiOrigin] : []),
  ];
  return [
    "default-src 'self'",
    `script-src 'self'${turnstile ? ` ${TURNSTILE_ORIGIN}` : ''}${googlePicker ? ` ${GOOGLE_PICKER_SCRIPT_SRC.join(' ')}` : ''}`,
    googlePicker ? `style-src 'self' ${GOOGLE_PICKER_STYLE_SRC.join(' ')}` : "style-src 'self'",
    "img-src 'self' blob: data:",
    // A meeting's audio plays from a blob URL the app makes, and its video from the stream route by ticket (#2703): media-src
    // would otherwise fall back to default-src, which refuses blob: and, apart from the API, the API's origin.
    `media-src 'self' blob:${apiOrigin ? ` ${apiOrigin}` : ''}`,
    `connect-src 'self' ${[...new Set([authOrigin, ...(storageOrigin ? [storageOrigin] : []), ...(connectOrigin ? [connectOrigin] : []), ...(googlePicker ? GOOGLE_PICKER_CONNECT_SRC : [])])].join(' ')}`,
    ...(previewFrameSources.length > 0 ? [`frame-src ${[...new Set(previewFrameSources)].join(' ')}`] : []),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    frameAncestors && frameAncestors.length > 0 ? `frame-ancestors ${frameAncestors.join(' ')}` : "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    `trusted-types ludy-sw${turnstile ? ' ludy-turnstile' : ''}${googlePicker ? ` ${GOOGLE_PICKER_TRUSTED_TYPES.join(' ')}` : ''}`,
  ].join('; ');
}

// The socket address, or with trusted reverse proxies the X-Forwarded-For entry they appended.
function clientIp(c: Context, trustedHops: number): string | null {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  const socket = incoming?.socket?.remoteAddress ?? null;
  if (trustedHops === 0) return socket;
  const chain = (c.req.header('x-forwarded-for') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return chain[chain.length - trustedHops] ?? socket;
}

export function createHttpApp(deps: HttpDeps) {
  const { config, runtime, store, authenticate } = deps;
  const app = new Hono<{ Variables: { user: AuthUser } }>();
  // One drafts budget (#386) for the API: a person's own drafts and the MCP draft tool of an AI app take their turns from the same counters and the same one-at-a-time rule.
  const drafts = new DraftBudget({ replicas: config.LUDY_API_REPLICAS });
  const dealBookingBroker = (() => {
    const broker = deps.broker ?? deps.channels?.broker;
    return broker && broker.id !== 'none' ? broker : createCredentialBroker(config);
  })();
  // The account selections of multi-account OAuth grants (#9012), shared by the RPC calls that make and use them and by the route below that shows their pictures (#12694).
  const configuredAppOrigins = appOrigins(config);
  const canonicalAppOrigin = URL.canParse(appUrl(config)) ? new URL(appUrl(config)).origin : null;
  const oauthPendingSelections = deps.channels?.oauthPendingSelections ?? new OAuthPendingSelectionStore(deps.channels?.connectClock ? { now: deps.channels.connectClock } : {});
  const rpcChannels = deps.channels ? { ...deps.channels, oauthPendingSelections, allowedAppOrigins: configuredAppOrigins } : undefined;
  const deriveMailPreviewTicketKey = (): Buffer | null => {
    try {
      const broker = deps.broker ?? createCredentialBroker(config);
      if (broker.id !== 'none' && broker.derive) {
        return broker.derive(MAIL_PREVIEW_TICKET_KEY_LABEL);
      }
    } catch {
      // Fall through to AUTH_JWT_SECRET check below.
    }
    if (typeof config.AUTH_JWT_SECRET === 'string' && config.AUTH_JWT_SECRET.trim().length > 0) {
      return mailPreviewTicketKey(config.AUTH_JWT_SECRET);
    }
    return null;
  };
  const mintMailPreviewTicket = (args: {
    orgId: string;
    user: AuthUser;
    messageId: string;
    allowRemoteImages: boolean;
  }): { previewUrl: string; expiresInSeconds: number } => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const tokenExp = args.user.tokenExp;
    if (tokenExp === undefined) {
      throw new DomainError('MAIL_PREVIEW_UNAVAILABLE', 503, 'Không thể cấp vé xem trước thư lúc này');
    }
    if (tokenExp <= nowSeconds) {
      throw new DomainError('UNAUTHENTICATED', 401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');
    }
    const exp = Math.min(nowSeconds + MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS, tokenExp);
    const key = deriveMailPreviewTicketKey();
    if (!key) {
      throw new DomainError('MAIL_PREVIEW_UNAVAILABLE', 503, 'Không thể cấp vé xem trước thư lúc này');
    }
    try {
      const ticket = signMailPreviewTicket(key, {
        orgId: args.orgId,
        userId: args.user.userId,
        sessionId: args.user.sessionId,
        aal: args.user.aal,
        mfaAt: args.user.mfaAt,
        messageId: args.messageId,
        allowRemoteImages: args.allowRemoteImages,
        purpose: MAIL_PREVIEW_TICKET_PURPOSE,
        iat: nowSeconds,
        exp,
      });
      const previewOrigin = trimTrailingSlashes(config.USER_CONTENT_URL ?? config.PUBLIC_URL);
      return {
        previewUrl: `${previewOrigin}/api/mail/message-preview?ticket=${encodeURIComponent(ticket)}`,
        expiresInSeconds: exp - nowSeconds,
      };
    } finally {
      key.fill(0);
    }
  };
  const rpc = createRpcHandler(
    runtime,
    deps.mailer ? createInviteMailSender(deps.mailer, appUrl(config), {}, config.INBOUND_DOMAIN && config.INBOUND_SECRET ? config.INBOUND_DOMAIN : null, config.BRAND_NAME) : undefined,
    rpcChannels,
    deps.socialWriter,
    deps.taxLookup,
    drafts,
    undefined,
    deps.portalSync,
    deps.bookingReader,
    deps.aiMeter,
    deps.aiEnabled,
    deps.conversationReader,
    deps.summaryModel ?? null,
    deps.aiPrice,
    deps.signAi ?? null,
    store,
    undefined,
    drafts.replicas,
    config.EXTERNAL_ORG_SYNC_MODE === 'jwt' && deps.db ? { mode: 'jwt', db: deps.db } : undefined,
    dealBookingBroker,
    deps.billing?.snapshot
      ? async (orgId) => {
          const res = await deps.billing!.snapshot!(orgId);
          if (res.kind === 'fresh') {
            return {
              kind: 'fresh' as const,
              snapshot: {
                ...res.snapshot,
                quotas: { ...res.snapshot.quotas, seats: res.snapshot.quotas.seats ?? { hard: null } },
              },
            };
          }
          if (res.kind === 'stale') {
            return {
              kind: 'stale' as const,
              snapshot: {
                ...res.snapshot,
                quotas: { ...res.snapshot.quotas, seats: res.snapshot.quotas.seats ?? { hard: null } },
              },
            };
          }
          return res;
        }
      : undefined,
    mintMailPreviewTicket,
  );
  const perMinute = config.API_RATE_LIMIT_PER_MINUTE;
  const limiter = deps.rateLimiter !== undefined ? deps.rateLimiter : perMinute > 0 ? new RateLimiter({ perMinute }) : null;

  // The authorization server's own routes (ADR-0032, #2975), before the global middleware below: the provider writes its answer on the Node response itself.
  if (deps.oauth) {
    mountOauthProvider(app, {
      oauth: deps.oauth,
      runtime,
      clientKey: (c) => clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)),
      registerPerMinute: config.OAUTH_REGISTER_PER_MINUTE,
      registerGlobalPerMinute: config.OAUTH_REGISTER_GLOBAL_PER_MINUTE,
      allowedOrigins: (config.MCP_ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter((o) => o.length > 0),
    });
  }

  // A request id per request (#2175): in every log line the request makes (JSON logs), and in the `x-request-id` answer
  // header, so a report ("the upload failed at 10:42") can be matched to its lines. Always generated here: an id a caller
  // sent is never trusted or logged. The access line carries the method, the matched route pattern (never the path, which
  // can hold a token), the status and the time, and nothing of the request's headers, cookies, query or body; it is printed
  // only with LOG_FORMAT=json, and not for the health probes that run every few seconds.
  app.use('*', async (c, next) => {
    const requestId = randomUUID();
    const started = Date.now();
    await runWithLogContext({ requestId }, async () => {
      try {
        await next();
      } finally {
        const status = c.res.status;
        // Hono copies a finished response whose headers are fixed, so this reaches every answer.
        c.header('x-request-id', requestId);
        const route = c.req.routePath;
        if (route !== '/healthz' && route !== '/readyz') {
          logEvent(status >= 500 ? 'error' : 'info', 'request', { method: c.req.method, route, status, durationMs: Date.now() - started });
        }
      }
    });
  });
  // Google Identity Services opens its consent window with window.open and reads the answer through window.opener, which Hono's default Cross-Origin-Opener-Policy `same-origin` cuts (#3174). Only a deployment that
  // set the Picker's keys relaxes it, to `same-origin-allow-popups` (the page still cannot be reached by a window that opened it). secureHeaders writes its headers after the handler, so it has to be set here, not per page.
  const googlePickerOn = Boolean(config.MEETINGS_GOOGLE_PICKER_API_KEY && config.MEETINGS_GOOGLE_PICKER_APP_ID);
  app.use('/api/email/preview', async (c, next) => {
    await next();
    c.res.headers.delete('x-frame-options');
  });
  // Allow cross-origin iframe embedding on /-/f/:form ONLY when the route handler explicitly emitted validated HTTPS frame-ancestors (#8946).
  app.use('/-/f/:form', async (c, next) => {
    await next();
    const csp = c.res.headers.get('content-security-policy') ?? '';
    if (csp.includes('frame-ancestors https://')) {
      c.res.headers.delete('x-frame-options');
      c.res.headers.set('cross-origin-resource-policy', 'cross-origin');
    }
  });
  // Allow cross-origin iframe embedding on /-/sign ONLY when ?embed=1&org=<slug> emitted validated HTTPS frame-ancestors (#9930),
  // cross-origin script embedding for the public website live chat widget on GET/HEAD /api/web-chat/widget.js (#12307),
  // and iframe embedding for GET/HEAD /api/mail/message-preview using its strict CSP frame-ancestors (#13487).
  // Runs outside secureHeaders so the outer pass preserves headers after secureHeaders runs without registering an ALL route on GET-only endpoints.
  app.use('*', async (c, next) => {
    await next();
    if (
      c.req.path === SIGN_PAGE_PATH ||
      c.req.path.startsWith(`${HELP_CENTER_PUBLIC_PREFIX}/`) ||
      c.req.path.startsWith(`${ROADMAP_PAGE_PREFIX}/`)
    ) {
      const csp = c.res.headers.get('content-security-policy') ?? '';
      if (csp.includes('frame-ancestors https://')) {
        c.res.headers.delete('x-frame-options');
        c.res.headers.set('cross-origin-resource-policy', 'cross-origin');
      }
    } else if (
      c.req.path === '/api/mail/message-preview' &&
      (c.req.method === 'GET' || c.req.method === 'HEAD')
    ) {
      c.res.headers.delete('x-frame-options');
    } else if (
      (c.req.path === '/api/web-chat/widget.js' || c.req.path.startsWith('/api/web-chat/attachments/')) &&
      (c.req.method === 'GET' || c.req.method === 'HEAD') &&
      c.res.status === 200
    ) {
      c.res.headers.set('cross-origin-resource-policy', 'cross-origin');
    }
  });
  app.use('*', secureHeaders({ crossOriginResourcePolicy: 'same-site', ...(googlePickerOn ? { crossOriginOpenerPolicy: 'same-origin-allow-popups' } : {}) }));
  // A web app on another origin (APP_URL, #2261) calls this API cross-origin: the allowlisted origins get CORS headers and
  // their preflights are answered here, before the rate limit and the session check (a preflight carries no token).
  app.use('*', corsMiddleware(config.CORS_ALLOWED_ORIGINS));

  const HEALTHZ_PROBE_TIMEOUT_MS = 2_000;
  type ReadinessResult =
    | { ready: true }
    | { ready: false; reason: 'database' | 'schema' | 'jobs_schema' | 'auth_grants' | 'worker_build' };

  const checkReadiness = async (): Promise<ReadinessResult> => {
    const client = await deps.pool.connect().catch(() => null);
    if (!client) return { ready: false, reason: 'database' };
    try {
      const missing = await schemaMissing(client, config.MIGRATIONS_DIR);
      if (missing.length > 0) return { ready: false, reason: 'schema' };
      // The vendored ludy_jobs schema must be the version this pg-boss release expects (External-tenant gate T6).
      const jobs = await client.query<{ version: number | null }>('SELECT ludy_kernel.jobs_schema_version() AS version');
      if (jobs.rows[0]?.version !== pgBossSchemaVersion()) return { ready: false, reason: 'jobs_schema' };
      // The session check fails closed until it can read Supabase Auth's tables (ADR-0028).
      if (config.AUTH_SESSION_CHECK === 'db') {
        const { rows } = await client.query<{ ok: boolean }>('SELECT ludy_kernel.auth_grants_ready() AS ok');
        if (!rows[0]?.ok) return { ready: false, reason: 'auth_grants' };
      }
      // Worker build >= API build (#1952, plan §3.5): the deploy rolls the workers out first and back last, and this API
      // takes no traffic while a live worker (a beat in the last 90 seconds) runs an older build, or one of unknown
      // build time (a release before #1952). Builds are ordered by CROVE_BUILD_TIME, the commit's date; without one
      // (a local build) nothing is compared. No live worker is not a reason: the prober alerts on a missing heartbeat,
      // and readiness must not flap on a worker's restart.
      if (deps.workerBuildCheck && config.LUDY_BUILD_TIME) {
        const { rows } = await client.query<{ older: number }>('SELECT older FROM ludy_kernel.worker_build_lag($1::timestamptz)', [config.LUDY_BUILD_TIME]);
        if ((rows[0]?.older ?? 0) > 0) return { ready: false, reason: 'worker_build' };
      }
      return { ready: true };
    } catch {
      return { ready: false, reason: 'database' };
    } finally {
      client.release();
    }
  };

  let initialReady = !deps.healthzGateReady;
  let initialReadyProbe: Promise<ReadinessResult> | null = null;
  // Keep at most one cold-start readiness check in flight so repeated 2s Caddy probes never exhaust the DB pool.
  // Each HTTP request races its own 2s deadline against that single probe and returns 503 if it has not settled yet.
  const probeInitialReadiness = (): Promise<ReadinessResult> => {
    if (!initialReadyProbe) {
      const currentProbe = checkReadiness()
        .then((result) => {
          if (result.ready) initialReady = true;
          return result;
        })
        .finally(() => {
          if (initialReadyProbe === currentProbe) initialReadyProbe = null;
        });
      initialReadyProbe = currentProbe;
    }
    const probe = initialReadyProbe;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<ReadinessResult>((resolve) => {
      timer = setTimeout(() => resolve({ ready: false, reason: 'database' }), HEALTHZ_PROBE_TIMEOUT_MS);
      timer.unref?.();
    });
    return Promise.race([probe, deadline]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  };

  app.get('/healthz', async (c) => {
    if (initialReady) return c.json({ ok: true });
    const result = await probeInitialReadiness();
    return result.ready ? c.json({ ok: true }) : c.json({ ok: false }, 503);
  });
  app.get('/readyz', async (c) => {
    const result = await checkReadiness();
    if (result.ready) initialReady = true;
    return result.ready ? c.json({ ready: true }) : c.json({ ready: false, reason: result.reason }, 503);
  });

  // The build and the committed migrations missing from the ledger (#892, plan §4.11), for the deploy's smoke test.
  // Public like /readyz: migration names are in the source; nothing about an org.
  app.get('/version', async (c) => {
    const build = config.LUDY_BUILD ?? 'dev';
    const client = await deps.pool.connect().catch(() => null);
    if (!client) return c.json({ build, migrationsMissing: null }, 503);
    try {
      return c.json({ build, migrationsMissing: await schemaMissing(client, config.MIGRATIONS_DIR) });
    } catch {
      return c.json({ build, migrationsMissing: null }, 503);
    } finally {
      client.release();
    }
  });

  // The MCP endpoint and its authorization server (ADR-0051 decision 2, #2975): POST /mcp, the metadata, the /oauth routes and the consent page's two calls.
  // They sit outside /api: they take no browser session (an access token of the embedded authorization server, or the signed-in user's own bearer on the consent calls).
  if (deps.oauth) {
    mountMcp(app, {
      config,
      runtime,
      oauth: deps.oauth,
      authenticate,
      clientKey: (c) => clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)),
      serverVersion: config.LUDY_BUILD ?? 'dev',
      draftBudget: drafts,
    });
    mountPartnerApiV1(app, {
      config,
      runtime,
      oauth: deps.oauth,
      clientKey: (c) => clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)),
    });
  }

  // OpenAI Apps / Connectors Directory domain verification challenge (#9027, docs/plan/mcp-directory-submission.md):
  // registered unconditionally before the SPA fallback so unset returns 404 instead of index.html.
  app.all('/.well-known/openai-apps-challenge', (c) => {
    const token = config.OPENAI_APPS_CHALLENGE_TOKEN;
    if (token === undefined) return c.body(null, 404);
    if (c.req.method === 'GET') {
      return c.body(token, 200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
      });
    }
    if (c.req.method === 'HEAD') {
      return c.body(null, 200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(Buffer.byteLength(token, 'utf8')),
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
      });
    }
    return c.body(null, 405, { allow: 'GET, HEAD' });
  });

  const allowedExtensionIds = config.EXTENSION_IDS ?? [...DEFAULT_EXTENSION_IDS];
  app.get('/api/config', (c) =>
    c.json({
      authUrl: publicAuthUrl(config),
      authAnonKey: config.PUBLIC_AUTH_ANON_KEY ?? null,
      // Sign-in buttons besides email and password (AUTH_OAUTH_PROVIDERS, #2704): provider ids of the identity provider.
      authProviders: config.AUTH_OAUTH_PROVIDERS,
      // The identity provider's hosted login page and its token endpoint (AUTH_HOSTED_LOGIN_*, #2704); null: none.
      hostedLogin: hostedLoginView(config),
      // How people sign in (AUTH_SIGN_IN, #4704) and, in `oauth` mode, the identity provider's OAuth App; null otherwise.
      signIn: config.AUTH_SIGN_IN,
      oauthSignIn: oauthSignInView(config),
      aiEnabled: deps.aiEnabled,
      // The MCP endpoint and its authorization server are on (OAUTH_SERVER=on, #2975): Settings then lists the connected AI apps.
      mcpEnabled: deps.oauth !== undefined,
      // External Agent Gateway (DOS Claw) is configured (AGENT_GATEWAY_URL, #5682, #11756); false in standalone self-host mode.
      externalAgentEnabled: Boolean(config.externalAgentGateway),
      // Automatic coworker provisioning via the External Agent Gateway (#7289); false in standalone self-host mode.
      externalAgentProvisioning:
        Boolean(config.externalAgentGateway) ||
        (deps.agentProvisioning !== undefined &&
          deps.agentProvisioning !== null &&
          deps.agentProvisioning !== NOOP_AGENT_PROVISIONING_PORT),
      // presigned: the app uploads to a staging key and downloads from the bucket (plan §7.6); direct: through the kernel.
      uploads: store.direct ? 'presigned' : 'direct',
      // Active Social video upload ceiling in bytes (#414; up to 500 MiB, configurable via SOCIAL_VIDEO_MAX_BYTES).
      socialVideoMaxBytes: config.SOCIAL_VIDEO_MAX_BYTES,
      // The store can sign a short-lived URL for a platform that fetches media (Zalo OA, Instagram, Threads), also when
      // uploads are direct (R2, #2192): the composer then lets those channels take images.
      platformMediaUrls: Boolean(store.fetchUrls),
      inboundEnabled: Boolean(config.INBOUND_DOMAIN && config.INBOUND_SECRET),
      mailEnabled: deps.mailer?.enabled ?? false,
      // The shell's feedback and support link (SUPPORT_URL, issue #310); null hides it.
      supportUrl: config.SUPPORT_URL ?? null,
      // The booking page shows Cloudflare Turnstile with this site key (#1353); null shows none.
      turnstileSiteKey: config.TURNSTILE_SITE_KEY ?? null,
      // Google Picker for the audio of a Meet recording (#3174): the browser's API key, the Google project number and the OAuth client id, public values; null when the operator set none.
      googlePicker:
        config.MEETINGS_GOOGLE_PICKER_API_KEY && config.MEETINGS_GOOGLE_PICKER_APP_ID && config.MEETINGS_GOOGLE_CLIENT_ID
          ? { apiKey: config.MEETINGS_GOOGLE_PICKER_API_KEY, appId: config.MEETINGS_GOOGLE_PICKER_APP_ID, clientId: config.MEETINGS_GOOGLE_CLIENT_ID }
          : null,
      // The product name users see (BRAND_NAME, #1040); the app fills its messages and the page title with it.
      brandName: config.BRAND_NAME,
      // The Ludy extension ids that may sign in (EXTENSION_IDS, #2740); the connect page refuses any other.
      extensionIds: allowedExtensionIds,
      // Ludy Desktop sign-in (#4586): on by default; off refuses desktop sign-in codes and exchanges.
      desktopSignIn: config.DESKTOP_SIGN_IN === 'on',
      // Ludy Desktop recording (ADR-0055 slice 3, #4516): off until #2585 legal answers are recorded.
      meetingsDesktopCapture: config.MEETINGS_DESKTOP_CAPTURE === 'on',
      // The terms and privacy notice linked at sign-up and invite acceptance (#688); null hides each link.
      termsUrl: config.TERMS_URL ?? null,
      privacyUrl: config.PRIVACY_URL ?? null,
      // The shell links to /status only when the deployment serves it (STATUS_FILE, #678).
      statusPage: Boolean(config.STATUS_FILE),
      // Onboarding offers "look up" next to the tax code only when the server has a registry to ask (issue #324).
      taxCodeLookup: Boolean(deps.taxLookup),
      // CRM party enterprise tax-code lookup (issue #4988, TC1); false when TAX_LOOKUP_PROVIDER=off.
      partyTaxLookup: Boolean(deps.partyTaxLookup),
      // The reconciliation screen offers "Lấy danh sách từ cổng thuế" only when the deployment turned it on (issue #325).
      taxPortalSync: Boolean(deps.portalSync),
      // Dedicated user-content origin for sandboxed email template previews (#541); null falls back to the API origin.
      userContentUrl: config.USER_CONTENT_URL ?? null,
      // The SPA shows the menus of these modules only (plan Decision 12).
      modules: runtime.modules(),
      // The app subscribes to /api/stream and polls only while it is down (issue #69).
      stream: Boolean(deps.stream),
      // Who may create an account (#350): open, invite_only or allowlist. The allowed domains stay on the server.
      signupPolicy: config.AUTH_SIGNUP_POLICY,
      // Channels the app may offer to connect without a platform account (ADR-0025).
      // OAuth providers only with a credential key: their tokens could not be sealed otherwise.
      // Bank feeds (ADR-0039, Wave 26-2 #12947): which providers this deployment offers; none hides the feature.
      bankFeeds: {
        sandbox: Boolean(deps.channels?.bankFeedSandbox),
        tingee: Boolean(deps.channels?.bankFeedHosted && Object.hasOwn(deps.channels.bankFeedHosted, 'bank_tingee')),
        sepay: Boolean(deps.channels?.bankFeedHosted && Object.hasOwn(deps.channels.bankFeedHosted, 'bank_sepay')),
        wise: Boolean(deps.channels?.bankFeedHosted && Object.hasOwn(deps.channels.bankFeedHosted, 'bank_wise')),
        stripe: Boolean(deps.channels?.bankFeedHosted && Object.hasOwn(deps.channels.bankFeedHosted, 'bank_stripe')),
        plaid: Boolean(deps.channels?.bankFeedHosted && Object.hasOwn(deps.channels.bankFeedHosted, 'bank_plaid')),
        gocardless: Boolean(deps.channels?.bankFeedHosted && Object.hasOwn(deps.channels.bankFeedHosted, 'bank_gocardless')),
      },
      // Ad platforms (ADR-0040): which this deployment offers; none leaves the Ads screen with nothing to connect.
      ads: { sandbox: Object.hasOwn(deps.channels?.adsPlatforms ?? {}, 'sandbox_ads') },
      channels: { sandbox: Boolean(deps.channels?.sandbox), bluesky: Boolean(deps.channels?.bluesky), telegram: Boolean(deps.channels?.telegram), mastodon: Boolean(deps.channels?.mastodon), discord: Boolean(deps.channels?.discord), wordpress: Boolean(deps.channels?.wordpress), ...(deps.channels?.whatsapp ? { whatsapp: true } : {}), oauth: deps.channels && deps.channels.broker.id !== 'none' ? Object.keys(deps.channels.connectors ?? {}).sort() : [] },
    }),
  );

  // Dual-domain OAuth callback bounce lookup (#13286): unauthenticated, rate-limited, non-consuming endpoint called
  // on APP_URL/channels/oauth/:provider/callback BEFORE requireAuth() so users signed in only on an allowlisted alias
  // origin (e.g. app.ludy.so) bounce cleanly back to that origin without hitting APP_URL/login.
  // Returns ONLY { returnOrigin: string | null } re-validated against appOrigins(config), exposing zero org/user PII.
  const oauthReturnOriginLimit = new RateLimiter({ perMinute: OAUTH_RETURN_ORIGIN_PER_MINUTE });
  app.post('/api/channels/oauth/return-origin', bodyLimit({ maxSize: 1024 }), async (c) => {
    const decision = oauthReturnOriginLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
    if (!decision.allowed) {
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      return rateLimited(c, decision.retryAfterSeconds);
    }
    const noStore = { 'cache-control': 'no-store' };
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ code: 'VALIDATION', returnOrigin: null }, 400, noStore);
    }
    const parsed = zOAuthReturnOriginInput.safeParse(body);
    if (!parsed.success) {
      return c.json({ code: 'VALIDATION', returnOrigin: null }, 400, noStore);
    }
    if (configuredAppOrigins.length <= 1) {
      return c.json({ returnOrigin: null }, 200, noStore);
    }
    const meta = await findChannelOAuthAttemptMeta(runtime, parsed.data.state).catch(() => null);
    if (!meta || meta.consumedAt !== null || meta.provider !== parsed.data.provider) {
      return c.json({ returnOrigin: null }, 200, noStore);
    }
    const returnOrigin = resolveAllowedReturnOrigin(meta.returnOrigin, configuredAppOrigins, canonicalAppOrigin);
    return c.json({ returnOrigin }, 200, noStore);
  });

  // The public status page (#678): drawn from the prober's last result, no account needed and nothing about an org on
  // it. The file is read at most every few seconds, whatever the traffic.
  if (config.STATUS_FILE) {
    const statusFile = config.STATUS_FILE;
    let cached: { readAt: number; status: ProbeStatus | null } | null = null;
    app.get('/status', async (c) => {
      const now = Date.now();
      if (!cached || now - cached.readAt > STATUS_CACHE_MS) cached = { readAt: now, status: await readStatusFile(statusFile) };
      const page = renderStatusPage(statusView(cached.status, new Date(now)), config.BRAND_NAME);
      return c.html(page, 200, { 'content-security-policy': STATUS_PAGE_CSP, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    });
  }

  // Ludy-branded Supabase Auth email templates (#3577): served over HTTP inside the Compose network to the bundled
  // auth service (GOTRUE_MAILER_TEMPLATES_* -> http://ludy:8080/auth-templates/<kind>.html). Strict 5-file allowlist,
  // zero dynamic filesystem reads and zero tenant data.
  app.get(AUTH_MAIL_TEMPLATE_ROUTE, (c) => {
    const html = renderAuthMailTemplate(c.req.param('name'), config.BRAND_NAME);
    if (html === null) return c.json({ code: 'NOT_FOUND' }, 404);
    return c.html(html, 200, {
      'content-security-policy': AUTH_MAIL_TEMPLATE_CSP,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
  });

  // Self-hosted Supabase Auth behind the same origin.
  if (config.AUTH_UPSTREAM_URL) {
    const upstream = config.AUTH_UPSTREAM_URL.replace(/\/$/, '');
    const emailLimiter =
      deps.emailLimiter ??
      createDbEmailLimiter(deps.pool, {
        perClientPerHour: config.AUTH_EMAIL_CLIENT_LIMIT_PER_HOUR,
        addressIntervalSeconds: config.AUTH_EMAIL_ADDRESS_INTERVAL_SECONDS,
      });
    const autoconfirm = config.AUTH_AUTOCONFIRM === 'true';
    const signupRules: SignupRules = { policy: config.AUTH_SIGNUP_POLICY, domains: new Set(config.AUTH_SIGNUP_ALLOWED_DOMAINS) };
    const inviteChecks = deps.signupInviteChecks ?? createDbInviteChecks(deps.pool);
    const refusalLimiter =
      deps.signupRefusalLimiter ??
      createDbRefusalLimiter(deps.pool, {
        perClientPerHour: config.AUTH_SIGNUP_REFUSAL_LIMIT_PER_HOUR,
        globalPerHour: config.AUTH_SIGNUP_REFUSAL_GLOBAL_LIMIT_PER_HOUR,
      });
    app.all('/auth/v1/*', bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
      const url = new URL(c.req.url);
      const path = url.pathname.replace(/^\/auth\/v1/, '');
      if (!AUTH_PUBLIC_PATHS.test(path)) return c.json({ code: 'NOT_FOUND' }, 404);
      const headers = forwardable(c.req.raw.headers, PROXY_DROPPED);
      // Supabase Auth accepts the access tokens its OAuth server issues to third-party clients wherever it accepts a
      // browser's (ADR-0028 fact 11). Of the paths above, it authenticates /user, /logout, /reauthenticate and every
      // /factors path with that token (`requireAuthentication`, v2.197.0), so an OAuth client could change the
      // user's email or password, enroll or remove factors, or sign every session out. A browser never holds such a
      // token, so it is refused on every forwarded path, before the email budget and without reaching Supabase Auth.
      // The header checked is the one forwarded; the token is decoded, never verified (Supabase Auth does that).
      if (bearerIssuedToOAuthClient(headers.get('authorization'), config.AUTH_OAUTH_CLIENT_ID)) return oauthClientTokenRefused();
      const ip = clientIp(c, config.TRUSTED_PROXY_HOPS);
      if (ip) headers.set('x-real-ip', ip);
      const method = c.req.method;
      const payload = method === 'GET' || method === 'HEAD' ? null : new Uint8Array(await c.req.arrayBuffer());
      // A request that could create an account under a restricted sign-up policy (#350): one the proxy cannot check
      // is refused here; one with a readable email is checked below, after it took its email slot.
      const gate = signupGate(signupRules, { path, search: url.searchParams, contentType: headers.get('content-type'), body: payload });
      if (gate.kind === 'refuse') return signupRefused();
      if (gate.kind === 'method') return methodRefused();
      // Under allowlist an account may not move to an address outside it either (#564 item 4).
      if (emailChangeGate(signupRules, { method, path, body: payload }) === 'refuse') return emailChangeRefused();
      // A request that makes Supabase Auth send an email takes a slot of its client's budget first (#190).
      const sends = emailSendRequest(method, path, payload, autoconfirm);
      const client = clientBucket(ip);
      let reservation: string | null = null;
      if (sends) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        const verdict = await emailLimiter.reserve({ client, target: sends.target }).catch((error: unknown) => {
          console.error('[auth-proxy] email limiter unavailable:', error instanceof Error ? error.message : error);
          return null;
        });
        if (!verdict) return c.json({ code: 'AUTH_UNAVAILABLE', message: 'Dịch vụ đăng nhập không phản hồi' }, 503);
        if (!verdict.allowed) return emailRateLimited(verdict.retryAfterSeconds);
        reservation = verdict.reservation;
      }
      if (gate.kind === 'check') {
        // The invite token the web app sends with a sign-up from an accept link (#563); the header is never forwarded.
        const token = signupInviteToken(readInviteHeader(c));
        // Each lookup of whether the address holds an invite takes a refusal slot of the client's IPv4 address or IPv6
        // /48 and of the deployment, given back when the sign-up is admitted (#564 item 1).
        // The refusal cap counts per client address too, so warn about a reverse proxy without TRUSTED_PROXY_HOPS
        // here as well (with AUTH_AUTOCONFIRM a sign-up takes no email slot, so the warning above never ran).
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        const checks = limitInviteChecks(inviteChecks, refusalLimiter, clientBucket(ip, 48));
        const allowed = await signupAllowed(signupRules, gate.email, token, checks).catch((error: unknown) => {
          if (error instanceof SignupRefusalsLimited) return error;
          console.error('[auth-proxy] sign-up policy check unavailable:', error instanceof Error ? error.message : error);
          return null;
        });
        if (allowed === null || allowed instanceof SignupRefusalsLimited) {
          if (reservation) {
            await emailLimiter.release(reservation, client).catch((error: unknown) => {
              console.error('[auth-proxy] email reservation not released:', error instanceof Error ? error.message : error);
            });
          }
          if (allowed) return signupRefusalsLimited(allowed.retryAfterSeconds);
          return c.json({ code: 'AUTH_UNAVAILABLE', message: 'Dịch vụ đăng nhập không phản hồi' }, 503);
        }
        // A refused sign-up keeps its email slot: the per-client budget (AUTH_EMAIL_CLIENT_LIMIT_PER_HOUR) also bounds
        // how many addresses one client can try, which caps probing for who holds an invite.
        if (!allowed) return signupRefused();
      }
      const response = await fetch(`${upstream}${path}${url.search}`, {
        method,
        headers,
        body: payload ? body(payload) : null,
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null);
      // A refused request sent no email, so it gives its slot back. One left unanswered (timeout, dropped connection)
      // keeps it: Supabase Auth may still have sent the email.
      if (reservation && response && response.status >= 400) {
        await emailLimiter.release(reservation, client).catch((error: unknown) => {
          console.error('[auth-proxy] email reservation not released:', error instanceof Error ? error.message : error);
        });
      }
      if (!response) return c.json({ code: 'AUTH_UNAVAILABLE', message: 'Dịch vụ đăng nhập không phản hồi' }, 503);
      // fetch() already decoded the body, so the upstream content-encoding no longer applies.
      const out = forwardable(response.headers, new Set(['content-encoding']));
      return new Response(response.body, { status: response.status, headers: out });
    });
  }

  // Delivery events from the mail provider (#539, #4960, #11939), when it has signed/authenticated webhooks
  // (Resend with RESEND_WEBHOOK_SECRET, Amazon SES with SES_SNS_TOPIC_ARN, Postmark with POSTMARK_WEBHOOK_SECRET or Basic Auth).
  // Outside /api: the provider authenticates with its signature/secret, not a session. Unknown providers and throttled probes are refused before bodyLimit;
  // reserve atomically with take() ahead of bodyLimit and refund on verified 200/202 deliveries or transient 503 capacity so concurrent invalid bursts cannot bypass peek().
  const mailer = deps.mailer;
  if (mailer?.parseWebhook) {
    const mailLimit = deps.mailWebhookLimit ?? new RateLimiter({ perMinute: MAIL_WEBHOOKS_PER_MINUTE });
    app.post(
      '/webhooks/mail/:provider',
      async (c, next) => {
        c.header('cache-control', 'no-store');
        if (c.req.param('provider') !== mailer.name) {
          c.header('connection', 'close');
          return c.json({ code: 'NOT_FOUND' }, 404);
        }
        const decision = mailLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        await next();
        c.res.headers.set('cache-control', 'no-store');
      },
      bodyLimit({ maxSize: MAX_MAIL_WEBHOOK_BYTES }),
      async (c) => {
        const bucket = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        try {
          const headers: Record<string, string | undefined> = {};
          c.req.raw.headers.forEach((value, name) => {
            headers[name.toLowerCase()] = value;
          });
          const outcome = await acceptMailWebhook(runtime, mailer, { headers, body: await c.req.text() });
          if (outcome.status === 503) {
            mailLimit.refund(bucket);
            c.header('retry-after', String(outcome.retryAfterSeconds));
            return c.json({ code: outcome.code }, 503);
          }
          if (outcome.status === 401 || outcome.status === 400) {
            return c.json({ code: outcome.code }, outcome.status);
          }
          mailLimit.refund(bucket);
          return c.json({ queued: outcome.queued }, outcome.status);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  // Per-org BYO email provider signed webhooks (#11940, Wave C5b): Resend, Amazon SES (SNS), and Postmark.
  // Outside /api: each org's provider authenticates with its sealed webhook secret / SNS topic ARN / Basic Auth.
  // Unknown providers, malformed webhook keys, and throttled probes are refused before bodyLimit; reserve atomically
  // with take() ahead of bodyLimit and refund on verified 200/202 deliveries or transient 503 capacity.
  if (runtime.installed('email')) {
    const emailProviderBroker = deps.channels?.broker ?? deps.broker;
    if (emailProviderBroker && emailProviderBroker.id !== 'none') {
      const emailProviderBilling = deps.billing ?? { entitlements: async () => ['full'] };
      const emailProviderLimit = deps.emailProviderWebhookLimit ?? new RateLimiter({ perMinute: EMAIL_PROVIDER_WEBHOOKS_PER_MINUTE });
      const emailProviderIpLimit =
        deps.emailProviderWebhookIpLimit ?? new RateLimiter({ perMinute: EMAIL_PROVIDER_WEBHOOKS_PER_MINUTE * 5 });
      // Bounded short-lived cache of cryptographically verified webhook keys (max 4096, 5m TTL).
      // Only populated after a verified 200/202 delivery and evicted on 404, so unknown-key floods from a shared
      // ESP IP hit emailProviderIpLimit without blocking verified tenants on that same IP.
      const KNOWN_WEBHOOK_KEYS_MAX = 4096;
      const KNOWN_WEBHOOK_KEY_TTL_MS = 5 * 60_000;
      const knownWebhookKeys = new Map<string, number>();
      const chargedIpBucket = new WeakMap<Request, boolean>();
      const isKnownWebhookKey = (cacheKey: string, nowMs: number): boolean => {
        const exp = knownWebhookKeys.get(cacheKey);
        if (exp === undefined) return false;
        if (exp <= nowMs) {
          knownWebhookKeys.delete(cacheKey);
          return false;
        }
        return true;
      };
      const rememberKnownWebhookKey = (cacheKey: string, nowMs: number): void => {
        if (knownWebhookKeys.has(cacheKey)) knownWebhookKeys.delete(cacheKey);
        else if (knownWebhookKeys.size >= KNOWN_WEBHOOK_KEYS_MAX) {
          const oldest = knownWebhookKeys.keys().next().value;
          if (oldest !== undefined) knownWebhookKeys.delete(oldest);
        }
        knownWebhookKeys.set(cacheKey, nowMs + KNOWN_WEBHOOK_KEY_TTL_MS);
      };
      const sesCertCache = new Map<string, X509Certificate>();
      app.post(
        EMAIL_PROVIDER_WEBHOOK_PATH,
        async (c, next) => {
          c.header('cache-control', 'no-store');
          const providerParam = c.req.param('provider') ?? '';
          const webhookKeyParam = c.req.param('webhookKey') ?? '';
          if (
            !isValidEmailProviderName(providerParam) ||
            !isValidEmailProviderWebhookKey(webhookKeyParam)
          ) {
            c.header('connection', 'close');
            return c.json({ code: 'NOT_FOUND' }, 404);
          }
          const ipBucket = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
          const keyBucket = `${ipBucket}:${webhookKeyParam}`;
          const keyCacheKey = `${providerParam}:${webhookKeyParam}`;
          const decision = emailProviderLimit.take(keyBucket);
          if (!decision.allowed) {
            warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
            c.header('retry-after', String(decision.retryAfterSeconds));
            c.header('connection', 'close');
            return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
          }
          if (!isKnownWebhookKey(keyCacheKey, Date.now())) {
            const ipDecision = emailProviderIpLimit.take(ipBucket);
            if (!ipDecision.allowed) {
              emailProviderLimit.refund(keyBucket);
              warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
              c.header('retry-after', String(ipDecision.retryAfterSeconds));
              c.header('connection', 'close');
              return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: ipDecision.retryAfterSeconds }, 429);
            }
            chargedIpBucket.set(c.req.raw, true);
          }
          await next();
          c.res.headers.set('cache-control', 'no-store');
        },
        bodyLimit({ maxSize: MAX_MAIL_WEBHOOK_BYTES }),
        async (c) => {
          const providerParam = c.req.param('provider') ?? '';
          const webhookKeyParam = c.req.param('webhookKey') ?? '';
          const ipBucket = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
          const keyBucket = `${ipBucket}:${webhookKeyParam}`;
          const keyCacheKey = `${providerParam}:${webhookKeyParam}`;
          const refundIpIfCharged = () => {
            if (chargedIpBucket.get(c.req.raw)) {
              chargedIpBucket.delete(c.req.raw);
              emailProviderIpLimit.refund(ipBucket);
            }
          };
          try {
            const rawBytes = new Uint8Array(await c.req.arrayBuffer());
            let rawBody: string;
            try {
              rawBody = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes);
            } catch {
              return c.json({ code: 'WEBHOOK_MALFORMED' }, 400);
            }
            const headers: Record<string, string | undefined> = {};
            c.req.raw.headers.forEach((value, name) => {
              headers[name.toLowerCase()] = value;
            });
            const outcome = await acceptEmailProviderWebhook(
              runtime,
              emailProviderBroker,
              {
                provider: providerParam,
                webhookKey: webhookKeyParam,
                headers,
                rawBody,
                bodyBytes: rawBytes.byteLength,
              },
              emailProviderBilling,
              { sesCertCache },
            );
            if (outcome.status === 404) {
              knownWebhookKeys.delete(keyCacheKey);
              c.header('connection', 'close');
              return c.json({ code: 'NOT_FOUND' }, 404);
            }
            if (outcome.status === 503) {
              emailProviderLimit.refund(keyBucket);
              refundIpIfCharged();
              c.header('retry-after', String(outcome.retryAfterSeconds));
              return c.json({ code: outcome.code }, 503);
            }
            if (outcome.status === 401 || outcome.status === 400) {
              // The key resolved to a real account: per-key emailProviderLimit throttles that account's bad
              // requests, so refund the shared IP bucket to prevent cross-tenant 429s on shared ESP egress IPs.
              if (outcome.knownAccount) refundIpIfCharged();
              return c.json({ code: outcome.code }, outcome.status);
            }
            rememberKnownWebhookKey(keyCacheKey, Date.now());
            emailProviderLimit.refund(keyBucket);
            refundIpIfCharged();
            return c.json({ queued: outcome.queued }, outcome.status);
          } catch (error) {
            return problem(c, error);
          }
        },
      );
    }
  }

  // A bank feed provider's signed notice (ADR-0039, #2044): public like the mail provider's, checked by the adapter's
  // signature before anything else, rate limited per client address, and only queued: it asks the worker for a pull of a
  // connection that lists the account it names. A provider name no adapter here takes notices for is a 404; with no
  // adapter taking any, the route does not exist.
  const bankFeedWebhooks = deps.bankFeedWebhooks;
  if (bankFeedWebhooks && Object.keys(bankFeedWebhooks).length > 0 && runtime.installed('finance')) {
    // Keep the 120/min per-IP limit until #2045 live Tingee traffic supplies verified provider IP ranges and burst behavior (#2097).
    const noticeLimit = deps.bankFeedWebhookLimit ?? new RateLimiter({ perMinute: BANK_FEED_WEBHOOKS_PER_MINUTE });
    // The per-address limit is its own middleware ahead of the cap: bodyLimit reads a body sent without a Content-Length (a chunked one) up to the cap before it calls the next handler,
    // so a limiter inside the handler would refuse an address only after its body was read (#4047).
    app.post(
      '/api/bank-feed/:provider/webhook',
      async (c, next) => {
        if (!Object.hasOwn(bankFeedWebhooks, c.req.param('provider'))) {
          c.header('connection', 'close');
          return c.json({ code: 'NOT_FOUND' }, 404);
        }
        const decision = noticeLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        await next();
      },
      bodyLimit({ maxSize: MAX_BANK_FEED_WEBHOOK_BYTES }),
      async (c) => {
        const name = c.req.param('provider');
        try {
          const headers: Record<string, string | undefined> = {};
          c.req.raw.headers.forEach((value, header) => {
            headers[header.toLowerCase()] = value;
          });
          const outcome = await acceptBankFeedWebhook(runtime, bankFeedWebhooks[name] as BankFeedProvider, { headers, body: new Uint8Array(await c.req.arrayBuffer()) });
          if (outcome.status === 401 || outcome.status === 400) return c.json({ code: outcome.code }, outcome.status);
          return c.json({ queued: outcome.queued }, outcome.status);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  // A bank feed provider's signed notice at the address of one connection (Tingee, #4203, ADR-0039 as amended): public like the route above, but the provider signs with each customer's own secret, which only the worker can open,
  // so the address carries a hook key of the connection. In order: the per-address limit (its own middleware, ahead of the body cap for the reason given above), the 16 KB cap, then acceptBankFeedHook: the headers and the
  // timestamp window, the lookup of the key's SHA-256 (the org and the connection come from our own row, never from the body; an unknown key is a 404 and nothing is stored), a budget per hook, and the raw notice
  // stored for the worker, which verifies the signature. Nothing of the key, the signature or the body is logged or answered.
  const bankFeedHooks = deps.bankFeedHooks;
  if (bankFeedHooks && Object.keys(bankFeedHooks).length > 0 && runtime.installed('finance')) {
    // Keep the 120/min per-IP limit (before per-hook budget) until #2045 live Tingee traffic supplies verified provider IP ranges and burst behavior (#2097).
    const hookAddressLimit = deps.bankFeedHookLimit ?? new RateLimiter({ perMinute: BANK_FEED_WEBHOOKS_PER_MINUTE });
    const hookBudget = deps.bankFeedHookBudget ?? new RateLimiter({ perMinute: BANK_FEED_HOOKS_PER_MINUTE });
    app.post(
      '/api/bank-feed/:provider/webhook/:hookKey',
      async (c, next) => {
        if (!Object.hasOwn(bankFeedHooks, c.req.param('provider'))) {
          c.header('connection', 'close');
          return c.json({ code: 'NOT_FOUND' }, 404);
        }
        const decision = hookAddressLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        await next();
      },
      bodyLimit({ maxSize: MAX_BANK_FEED_HOOK_BYTES }),
      async (c) => {
        try {
          const headers: Record<string, string | undefined> = {};
          c.req.raw.headers.forEach((value, header) => {
            headers[header.toLowerCase()] = value;
          });
          const hookProvider = bankFeedHooks[c.req.param('provider')] as BankFeedProvider;
          const outcome = await acceptBankFeedHook(runtime, hookProvider, { key: c.req.param('hookKey'), headers, body: new Uint8Array(await c.req.arrayBuffer()) }, hookBudget);
          if (outcome.status === 200) {
            // The provider's own success answer (its adapter declares it; Tingee's is {"code":"00","message":"Success"} with 200).
            const ack = bankFeedHookAckOf(hookProvider);
            return c.json(ack.body, ack.status);
          }
          if (outcome.status === 404) return c.json({ code: 'NOT_FOUND' }, 404);
          if (outcome.status === 429) {
            c.header('retry-after', String(outcome.retryAfterSeconds));
            return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: outcome.retryAfterSeconds }, 429);
          }
          return c.json({ code: outcome.code }, outcome.status);
        } catch (error) {
          // Nothing of the error is logged: a database error's DETAIL can quote the notice's body, which is personal data. The line carries the error's name only.
          console.error('[bank-feed-hook] request failed:', error instanceof Error ? error.name : 'error');
          return c.json({ code: 'INTERNAL', message: 'Lỗi hệ thống' }, 500);
        }
      },
    );
  }

  // Isolated supplier batch payout ("Chi ho") signed webhook intake (Wave 26-1, #12946).
  // API edge holds zero secrets; per-IP rate limit runs ahead of 16 KB body cap; unknown/disabled orgs return opaque 404.
  const disbursementHooks = deps.disbursementHooks;
  if (disbursementHooks && Object.keys(disbursementHooks).length > 0 && runtime.installed('finance')) {
    const disbAddressLimit = deps.disbursementHookLimit ?? new RateLimiter({ perMinute: DISBURSEMENT_WEBHOOKS_PER_MINUTE });
    const disbBudget = deps.disbursementHookBudget ?? new RateLimiter({ perMinute: DISBURSEMENT_HOOKS_PER_MINUTE });
    app.post(
      '/api/payment-disbursement/:provider/webhook/:hookKey',
      async (c, next) => {
        if (!Object.hasOwn(disbursementHooks, c.req.param('provider'))) {
          c.header('connection', 'close');
          return c.json({ code: 'NOT_FOUND' }, 404);
        }
        const decision = disbAddressLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        await next();
      },
      bodyLimit({ maxSize: MAX_DISBURSEMENT_HOOK_BYTES }),
      async (c) => {
        try {
          const headers: Record<string, string | undefined> = {};
          c.req.raw.headers.forEach((value, header) => {
            headers[header.toLowerCase()] = value;
          });
          const hookProvider = disbursementHooks[c.req.param('provider')] as PaymentDisbursementProvider;
          const outcome = await acceptDisbursementHook(
            runtime,
            hookProvider,
            { key: c.req.param('hookKey'), headers, body: new Uint8Array(await c.req.arrayBuffer()) },
            disbBudget,
          );
          if (outcome.status === 200) {
            return c.json({ code: '00', message: 'Success' }, 200);
          }
          if (outcome.status === 404) return c.json({ code: 'NOT_FOUND' }, 404);
          if (outcome.status === 429) {
            c.header('retry-after', String(outcome.retryAfterSeconds));
            return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: outcome.retryAfterSeconds }, 429);
          }
          return c.json({ code: outcome.code }, outcome.status);
        } catch (error) {
          console.error('[payment-disbursement-webhook] request failed:', error instanceof Error ? error.name : 'error');
          return c.json({ code: 'INTERNAL', message: 'Lỗi hệ thống' }, 500);
        }
      },
    );
  }

  // Inbound payment collection webhooks:
  //   1. Live ADR-0025 path: POST /api/payment-collection/:provider/webhook/:hookKey (Issue #12908)
  //      Per-IP rate limit -> 16 KB body cap -> SHA-256 hookKey lookup -> per-hook budget -> park raw notice
  //      via API-only definer (zero broker.open in API edge); worker verifies HMAC-SHA512 + +/-5 min window.
  //   2. Offline sandbox path (dev/tests only): POST /api/payment-collection/:provider/webhook/:orgId (Issue #9532).
  const collectionLiveHooks = deps.paymentCollectionLiveHooks;
  const collectionHooks:
    | Readonly<
        Record<
          string,
          {
            provider: PaymentCollectionProvider;
            resolveSecret: (orgId: string) => Promise<string | null>;
          }
        >
      >
    | undefined =
    deps.paymentCollectionHooks ??
    (process.env.LUDY_PAYMENT_COLLECTION_SANDBOX === '1' && process.env.NODE_ENV !== 'production'
      ? {
          sandbox: {
            provider: sandboxPaymentCollection(),
            resolveSecret: async () => SANDBOX_COLLECTION_SECRET,
          },
        }
      : undefined);

  const hasLiveCollectionHooks = Boolean(collectionLiveHooks && Object.keys(collectionLiveHooks).length > 0);
  const hasSandboxCollectionHooks = Boolean(collectionHooks && Object.keys(collectionHooks).length > 0);
  const collectionHookLimit = deps.paymentCollectionHookLimit ?? new RateLimiter({ perMinute: PAYMENT_COLLECTION_HOOKS_PER_MINUTE });
  const collectionLiveHookLimit = deps.paymentCollectionLiveHookLimit ?? new RateLimiter({ perMinute: BANK_FEED_WEBHOOKS_PER_MINUTE });
  const collectionLiveHookBudget = deps.paymentCollectionLiveHookBudget ?? new RateLimiter({ perMinute: PAYMENT_COLLECTION_HOOKS_PER_MINUTE });

  const handleSandboxCollectionWebhook = async (c: Context, providerName: string, orgId: string) => {
    try {
      const entry = collectionHooks?.[providerName];
      if (!entry) return c.json({ code: 'NOT_FOUND' }, 404);
      const secret = await entry.resolveSecret(orgId);
      if (!secret) return c.json({ code: 'NOT_FOUND' }, 404);
      const headers: Record<string, string | undefined> = {};
      c.req.raw.headers.forEach((value, header) => {
        headers[header.toLowerCase()] = value;
      });
      const outcome = await acceptPaymentCollectionWebhook(runtime, entry.provider, secret, {
        orgId,
        headers,
        body: new Uint8Array(await c.req.arrayBuffer()),
      });
      if (outcome.status === 200) {
        return c.json(
          {
            code: '00',
            message: 'Success',
            duplicate: outcome.result.duplicate,
            matched: outcome.result.matched,
            proposalId: outcome.result.proposalId,
          },
          200,
        );
      }
      return c.json({ code: outcome.code }, outcome.status);
    } catch (error) {
      if (error instanceof DomainError && (error.status === 404 || error.code === 'ORG_NOT_FOUND' || error.code === 'MODULE_NOT_INSTALLED')) {
        return c.json({ code: 'NOT_FOUND' }, 404);
      }
      console.error('[payment-collection-hook] request failed:', error instanceof Error ? error.name : 'error');
      return c.json({ code: 'INTERNAL', message: 'Lỗi hệ thống' }, 500);
    }
  };

  if (hasLiveCollectionHooks && runtime.installed('finance')) {
    app.post(
      '/api/payment-collection/:provider/webhook/:hookKey',
      async (c, next) => {
        const providerName = c.req.param('provider');
        const isLive = Boolean(collectionLiveHooks && Object.hasOwn(collectionLiveHooks, providerName));
        const isSandbox = Boolean(collectionHooks && Object.hasOwn(collectionHooks, providerName));
        if (!isLive && !isSandbox) {
          c.header('connection', 'close');
          return c.json({ code: 'NOT_FOUND' }, 404);
        }
        const limiter = isLive ? collectionLiveHookLimit : collectionHookLimit;
        const decision = limiter.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        await next();
      },
      bodyLimit({ maxSize: MAX_PAYMENT_COLLECTION_HOOK_BYTES }),
      async (c) => {
        const providerName = c.req.param('provider');
        if (!collectionLiveHooks || !Object.hasOwn(collectionLiveHooks, providerName)) {
          return handleSandboxCollectionWebhook(c, providerName, c.req.param('hookKey'));
        }
        try {
          const headers: Record<string, string | undefined> = {};
          c.req.raw.headers.forEach((value, header) => {
            headers[header.toLowerCase()] = value;
          });
          const hookProvider = collectionLiveHooks[providerName] as PaymentCollectionProvider;
          const outcome = await acceptPaymentCollectionHook(
            runtime,
            hookProvider,
            { key: c.req.param('hookKey'), headers, body: new Uint8Array(await c.req.arrayBuffer()) },
            collectionLiveHookBudget,
          );
          if (outcome.status === 200) {
            return c.json({ code: '00', message: 'Success' }, 200);
          }
          if (outcome.status === 404) return c.json({ code: 'NOT_FOUND' }, 404);
          if (outcome.status === 429) {
            c.header('retry-after', String(outcome.retryAfterSeconds));
            return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: outcome.retryAfterSeconds }, 429);
          }
          return c.json({ code: outcome.code }, outcome.status);
        } catch (error) {
          console.error('[payment-collection-hook] request failed:', error instanceof Error ? error.name : 'error');
          return c.json({ code: 'INTERNAL', message: 'Lỗi hệ thống' }, 500);
        }
      },
    );
  }

  if (hasSandboxCollectionHooks && runtime.installed('finance')) {
    app.post(
      '/api/payment-collection/:provider/webhook/:orgId',
      async (c, next) => {
        if (!collectionHooks || !Object.hasOwn(collectionHooks, c.req.param('provider'))) {
          c.header('connection', 'close');
          return c.json({ code: 'NOT_FOUND' }, 404);
        }
        const decision = collectionHookLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        await next();
      },
      bodyLimit({ maxSize: MAX_PAYMENT_COLLECTION_HOOK_BYTES }),
      async (c) => handleSandboxCollectionWebhook(c, c.req.param('provider'), c.req.param('orgId')),
    );
  }

  // A marketplace's signed push at the address of one connection (#4346, S2 of #4315; the verifiers and the worker relay are #4344): public like the routes above, and signed with each seller's own app secret that only the worker
  // can open, so the address carries a hook key of the connection. In order: the adapter must be one the deployment runs (else a 404 and nothing is stored), the per-address limit (ahead of the body cap), the 16 KB cap, then
  // acceptMarketplacePush: the key's SHA-256 is looked up (the org and the connection come from our own row, never from the body), and the RAW bytes are stored for the worker. Every answer is an empty 2xx or a bare 404, never a 429
  // (Shopee disables a subscription below 30% success), and nothing of the key, the header, the body or a secret is logged or answered. Shopee's signed address is built from PUBLIC_URL, never from Host or X-Forwarded-*.
  const marketplacePush = deps.marketplacePush;
  if (marketplacePush && marketplacePush.adapters.length > 0 && runtime.installed('finance')) {
    const pushAddressLimit = marketplacePush.limit ?? new RateLimiter({ perMinute: MARKETPLACE_PUSH_ADDRESS_PER_MINUTE });
    const pushBudget = marketplacePush.budget ?? new RateLimiter({ perMinute: MARKETPLACE_PUSHES_PER_MINUTE });
    app.post(
      '/api/marketplace/:adapter/webhook/:hookKey',
      async (c, next) => {
        // An adapter this deployment does not run, or a key of the wrong shape, is a 404 before any body is read.
        if (!marketplacePush.adapters.includes(c.req.param('adapter')) || !isMarketplaceHookKey(c.req.param('hookKey'))) return c.json({ code: 'NOT_FOUND' }, 404);
        // Over the address limit the push is dropped with an empty success: the periodic poll makes up what it would have said. The proxy warning is the one the other public routes give: behind a proxy that is not counted in
        // TRUSTED_PROXY_HOPS every platform shares one bucket, and this is where that shows.
        if (!pushAddressLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS))).allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          return c.body(null, 200);
        }
        await next();
      },
      bodyLimit({ maxSize: MAX_MARKETPLACE_PUSH_BYTES, onError: (c) => c.body(null, 200) }),
      async (c) => {
        try {
          const outcome = await acceptMarketplacePush(
            runtime,
            c.req.param('adapter'),
            { key: c.req.param('hookKey'), authorization: c.req.header('authorization'), body: new Uint8Array(await c.req.arrayBuffer()) },
            pushBudget,
            config.PUBLIC_URL,
          );
          return outcome.status === 404 ? c.json({ code: 'NOT_FOUND' }, 404) : c.body(null, 200);
        } catch (error) {
          // Nothing of the error is logged: a database error's DETAIL can quote the push's body. The line carries the error's name only.
          console.error('[marketplace-push] request failed:', error instanceof Error ? error.name : 'error');
          return c.json({ code: 'INTERNAL' }, 500);
        }
      },
    );
    // The ONE callback address of Ludy's own partner app for an adapter (#5491, slice 4), `POST /api/marketplace/<adapter>/webhook`: no hook key, the platform signs with the DEPLOYMENT's app secret, so this process checks the
    // signature itself, BEFORE any database work (acceptMarketplaceAppPush). In order: the adapter must be one the deployment runs on its own app (else a 404 and nothing is read), the route's OWN per-address limit
    // (ahead of the body, so a flood from one address costs only a counter; empty 2xx when over, never a 429), the 16 KB cap, then the signature, and only then the seller's and the provider's budgets: they are charged by
    // verified pushes alone, so junk cannot spend what the platform's genuine pushes use (#5550, M1). Every answer is an empty 2xx or a bare 404; nothing of the header, the body, the seller or the secret is logged or answered.
    const partnerApps = marketplacePush.apps;
    if (partnerApps && Object.keys(partnerApps).length > 0) {
      const appAddressLimit = marketplacePush.appLimit ?? new RateLimiter({ perMinute: MARKETPLACE_APP_PUSHES_PER_MINUTE });
      const appBudget = marketplacePush.appBudget ?? new RateLimiter({ perMinute: MARKETPLACE_APP_PUSHES_PER_MINUTE });
      app.post(
        '/api/marketplace/:adapter/webhook',
        async (c, next) => {
          const adapter = c.req.param('adapter');
          if (!Object.hasOwn(partnerApps, adapter) || !marketplacePush.adapters.includes(adapter)) return c.json({ code: 'NOT_FOUND' }, 404);
          if (!appAddressLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS))).allowed) {
            warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
            return c.body(null, 200);
          }
          await next();
        },
        bodyLimit({ maxSize: MAX_MARKETPLACE_PUSH_BYTES, onError: (c) => c.body(null, 200) }),
        async (c) => {
          try {
            const adapter = c.req.param('adapter');
            const outcome = await acceptMarketplaceAppPush(
              runtime,
              adapter,
              partnerApps[adapter] as PartnerApp,
              { authorization: c.req.header('authorization'), body: new Uint8Array(await c.req.arrayBuffer()) },
              { seller: pushBudget, provider: appBudget },
              config.PUBLIC_URL,
            );
            return outcome.status === 404 ? c.json({ code: 'NOT_FOUND' }, 404) : c.body(null, 200);
          } catch (error) {
            console.error('[marketplace-app-push] request failed:', error instanceof Error ? error.name : 'error');
            return c.json({ code: 'INTERNAL' }, 500);
          }
        },
      );
    }
  }

  // Projects GitHub Integration webhooks (#5158, ADR-0060): public, raw bytes buffered only up to 256 KiB after per-IP rate limiting.
  // App webhook verifies HMAC-SHA256 before JSON parsing; PAT per-hook route resolves org via definer and fails closed with opaque 404 when Projects is off.
  if (runtime.installed('projects')) {
    const githubAddressLimit = deps.githubWebhookLimits?.address ?? new RateLimiter({ perMinute: GITHUB_WEBHOOK_ADDRESS_LIMIT_PER_MINUTE });
    const githubPatHookBudget = deps.githubWebhookLimits?.hook ?? new RateLimiter({ perMinute: GITHUB_PAT_HOOK_BUDGET_PER_MINUTE });
    const githubBilling: SignBilling = deps.billing ?? { entitlements: async () => ['full'] };
    if (deps.githubWebhook) {
      const appCfg = deps.githubWebhook;
      app.post(
        GITHUB_WEBHOOK_PATH,
        async (c, next) => {
          const decision = githubAddressLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
          if (!decision.allowed) {
            warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
            c.header('retry-after', String(decision.retryAfterSeconds));
            return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
          }
          await next();
        },
        bodyLimit({ maxSize: MAX_GITHUB_WEBHOOK_BYTES }),
        async (c) => {
          try {
            const outcome = await acceptGithubAppWebhook(runtime, appCfg, {
              signature256: c.req.header(GITHUB_SIGNATURE_HEADER),
              eventType: c.req.header(GITHUB_EVENT_HEADER),
              deliveryId: c.req.header(GITHUB_DELIVERY_HEADER),
              body: new Uint8Array(await c.req.arrayBuffer()),
            });
            if (outcome.status === 202) return c.json({ queued: true }, 202);
            if (outcome.status === 200) return c.json({ ok: true, ignored: true }, 200);
            return c.json({ code: outcome.code }, outcome.status);
          } catch (error) {
            console.error('[projects-github-webhook] request failed:', error instanceof Error ? error.name : 'error');
            return c.json({ code: 'INTERNAL' }, 500);
          }
        },
      );
    }

    const githubPatBroker = deps.channels?.broker ?? deps.broker;
    if (githubPatBroker && githubPatBroker.id !== 'none') {
      const mountGitHookRoute = (
        path: string,
        provider: 'github_pat' | 'gitlab_pat' | 'bitbucket_token',
        headers: { readonly sig: string; readonly event: string; readonly delivery: string },
        logTag: string,
      ) => {
        app.post(
          path,
          async (c, next) => {
            if (!isGithubHookKey(c.req.param('hookKey') ?? '')) return c.json({ code: 'NOT_FOUND' }, 404);
            const decision = githubAddressLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
            if (!decision.allowed) {
              warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
              c.header('retry-after', String(decision.retryAfterSeconds));
              return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
            }
            await next();
          },
          bodyLimit({ maxSize: MAX_GITHUB_WEBHOOK_BYTES }),
          async (c) => {
            try {
              const outcome = await acceptGithubPatHook(
                runtime,
                {
                  hookKey: c.req.param('hookKey') ?? '',
                  provider,
                  signature256: c.req.header(headers.sig),
                  eventType: c.req.header(headers.event),
                  deliveryId: c.req.header(headers.delivery),
                  body: new Uint8Array(await c.req.arrayBuffer()),
                },
                githubPatHookBudget,
                githubBilling,
              );
              if (outcome.status === 404) return c.json({ code: 'NOT_FOUND' }, 404);
              if (outcome.status === 429) {
                c.header('retry-after', String(outcome.retryAfterSeconds));
                return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: outcome.retryAfterSeconds }, 429);
              }
              if (outcome.status === 202) return c.json({ queued: outcome.queued }, 202);
              if (outcome.status === 200) return c.json({ ok: true, ignored: true }, 200);
              return c.json({ code: outcome.code }, outcome.status);
            } catch (error) {
              console.error(`[${logTag}] request failed:`, error instanceof Error ? error.name : 'error');
              return c.json({ code: 'INTERNAL' }, 500);
            }
          },
        );
      };

      mountGitHookRoute(
        GITHUB_PAT_WEBHOOK_PATH,
        'github_pat',
        { sig: GITHUB_SIGNATURE_HEADER, event: GITHUB_EVENT_HEADER, delivery: GITHUB_DELIVERY_HEADER },
        'projects-github-hook',
      );
      mountGitHookRoute(
        GITLAB_WEBHOOK_PATH,
        'gitlab_pat',
        { sig: GITLAB_TOKEN_HEADER, event: GITLAB_EVENT_HEADER, delivery: GITLAB_EVENT_UUID_HEADER },
        'projects-gitlab-hook',
      );
      mountGitHookRoute(
        BITBUCKET_WEBHOOK_PATH,
        'bitbucket_token',
        { sig: BITBUCKET_SIGNATURE_HEADER, event: BITBUCKET_EVENT_HEADER, delivery: BITBUCKET_REQUEST_UUID_HEADER },
        'projects-bitbucket-hook',
      );
    }
  }

  // BYO social listening & review webhook receiver (#9894): public per-source signed webhook.
  // Order before reading the body: hookKey syntax (404) -> per-IP rate limit (429 + Retry-After) -> required headers & replay timestamp (400/401)
  // -> bodyLimit (64 KB) -> constant-time HMAC-SHA256 verification against CredentialBroker-sealed secret -> deterministic classify -> ingest.
  if (runtime.installed('social')) {
    const listeningBroker = deps.channels?.broker ?? deps.broker;
    if (listeningBroker && listeningBroker.id !== 'none') {
      const listeningBilling = deps.billing ?? { entitlements: async () => ['full'] };
      const listeningAddressLimit =
        deps.socialListeningWebhookLimits?.address ?? new RateLimiter({ perMinute: SOCIAL_LISTENING_WEBHOOK_ADDRESS_LIMIT_PER_MINUTE });
      const listeningSourceLimit =
        deps.socialListeningWebhookLimits?.source ?? new RateLimiter({ perMinute: SOCIAL_LISTENING_WEBHOOK_SOURCE_LIMIT_PER_MINUTE });
      const listeningReplays = deps.socialListeningReplays ?? new ListeningDeliveryReplayCache();
      const listeningNow = deps.socialListeningNow ?? Date.now;

      app.post(
        SOCIAL_LISTENING_WEBHOOK_PATH,
        async (c, next) => {
          if (!isValidListeningHookKey(c.req.param('hookKey') ?? '')) {
            c.header('connection', 'close');
            return c.json({ code: 'NOT_FOUND' }, 404);
          }
          const decision = listeningAddressLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
          if (!decision.allowed) {
            warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
            c.header('retry-after', String(decision.retryAfterSeconds));
            c.header('connection', 'close');
            return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
          }
          const hdr = verifyListeningWebhookHeaders(
            {
              signature: c.req.header(SOCIAL_LISTENING_SIGNATURE_HEADER),
              timestamp: c.req.header(SOCIAL_LISTENING_TIMESTAMP_HEADER),
              delivery: c.req.header(SOCIAL_LISTENING_DELIVERY_HEADER),
            },
            listeningNow(),
          );
          if (!hdr.ok) {
            c.header('connection', 'close');
            return c.json({ code: hdr.code }, hdr.status);
          }
          await next();
        },
        bodyLimit({ maxSize: MAX_SOCIAL_LISTENING_WEBHOOK_BYTES }),
        async (c) => {
          try {
            const rawBytes = new Uint8Array(await c.req.arrayBuffer());
            let rawBody: string;
            try {
              rawBody = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes);
            } catch {
              return c.json({ code: 'WEBHOOK_MALFORMED' }, 400);
            }
            const outcome = await acceptSocialListeningWebhook(
              runtime,
              listeningBroker,
              {
                hookKey: c.req.param('hookKey') ?? '',
                signature: c.req.header(SOCIAL_LISTENING_SIGNATURE_HEADER),
                timestamp: c.req.header(SOCIAL_LISTENING_TIMESTAMP_HEADER),
                delivery: c.req.header(SOCIAL_LISTENING_DELIVERY_HEADER),
                rawBody,
                bodyBytes: rawBytes.byteLength,
              },
              listeningSourceLimit,
              listeningReplays,
              listeningBilling,
              listeningNow,
            );
            if (outcome.status === 404) return c.json({ code: 'NOT_FOUND' }, 404);
            if (outcome.status === 429) {
              c.header('retry-after', String(outcome.retryAfterSeconds));
              c.header('connection', 'close');
              return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: outcome.retryAfterSeconds }, 429);
            }
            if (outcome.status === 202) {
              return c.json(
                {
                  accepted: outcome.accepted,
                  deduplicated: outcome.deduplicated,
                  urgentAlerts: outcome.urgentAlerts,
                  replayed: outcome.replayed,
                },
                202,
              );
            }
            return c.json({ code: outcome.code }, outcome.status);
          } catch (error) {
            console.error('[social-listening-webhook] request failed:', error instanceof Error ? error.name : 'error');
            return c.json({ code: 'INTERNAL' }, 500);
          }
        },
      );
    }
  }

  // MISA AMIS's callback with the result of a save (#3903, S4 of #3854; MISA ASP posts to it too, #4103): public, checked by the HMAC of its signed `data` before anything else is read. Order before reading the body:
  // callbackLimit (per-IP 429) -> unsignedLimit (per-runtime global 503 with cooldown-throttled warn logging) -> bodyLimit -> c.req.text() -> acceptMisaAmisCallback (which refunds the global token once the signature verifies).
  // The signature proves MISA sent it, not for which organisation (one key per product the deployment holds): the organisation is found from our own stored push row, never from the
  // envelope (misa-amis-callback.ts). A verified message is always answered 200, so the answer says nothing about an org_refid; a refusal is a fixed code, and nothing of the body, the signature,
  // MISA's text or the ClientID is logged or kept. Without the ClientID the route is not registered: a POST to the path falls through to the session check of /api/* (401) and reaches nothing.
  const misaAmisCallback = deps.misaAmisCallback;
  if (misaAmisCallback && runtime.installed('finance')) {
    const callbackLimit = deps.misaAmisCallbackLimit ?? new RateLimiter({ perMinute: BANK_FEED_WEBHOOKS_PER_MINUTE });
    const getUnsignedLimit = () => deps.misaAmisCallbackUnsignedLimit ?? unsignedMisaAmisLimiterFor(runtime);
    const MISA_AMIS_SHED_LOG_COOLDOWN_MS = 60_000;
    let lastUnsignedShedLogAt = -Infinity;
    // Both limiters sit in one middleware ahead of bodyLimit: a chunked body (no Content-Length) is read up to the cap before bodyLimit passes, so a per-IP flood or global unsigned overload is shed before any body read.
    app.post(
      '/api/webhooks/misa-amis',
      async (c, next) => {
        const decision = callbackLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        if (!getUnsignedLimit().take('global').allowed) {
          const now = Date.now();
          if (now - lastUnsignedShedLogAt >= MISA_AMIS_SHED_LOG_COOLDOWN_MS) {
            lastUnsignedShedLogAt = now;
            console.warn('[misa-amis-callback] unsigned budget exhausted: CALLBACK_UNAVAILABLE');
          }
          c.header('connection', 'close');
          return c.json({ code: 'CALLBACK_UNAVAILABLE' }, 503);
        }
        await next();
      },
      bodyLimit({ maxSize: MAX_MISA_AMIS_CALLBACK_BYTES }),
      async (c) => {
        try {
          const outcome = await acceptMisaAmisCallback(
            runtime,
            'keys' in misaAmisCallback ? misaAmisCallback.keys : [{ product: 'amis' as const, clientId: misaAmisCallback.clientId }],
            await c.req.text(),
            { unsignedLimit: getUnsignedLimit(), unsignedTaken: true },
          );
          if (outcome.status === 401 || outcome.status === 400) return c.json({ code: outcome.code }, outcome.status);
          return c.json({ ok: true }, 200);
        } catch {
          // Not problem(): it logs the error's message, and a database error can quote the row it refused, which holds MISA's own text. This route logs a short code only (the runtime logs its own internal errors, which the enqueue keeps free of MISA's text: it filters before it inserts); MISA retries a 503.
          console.error('[misa-amis-callback] not recorded: CALLBACK_UNAVAILABLE');
          return c.json({ code: 'CALLBACK_UNAVAILABLE' }, 503);
        }
      },
    );
  }

  // Zalo OA's webhook of customers' messages (conversation core, #2304): the signature is checked before the body is read or kept, the
  // body is capped before it is read, and a verified message is only parked for the worker (the org comes from the stored connection).
  // The body is capped (a chunked one is cut at the cap) and the signature checked, which is one SHA-256 over at most 64 KiB. Every
  // refusal of the signature is the same 401. Zalo does not retry on an error status [S], so a verified notice is never refused for
  // rate: the per-address limit is charged only to REFUSED requests (a bad signature or a body that is no notice), so a flood of forged
  // ones from the address Zalo also posts from cannot cost a real notice, whatever TRUSTED_PROXY_HOPS says. That limit only shapes the
  // answers (a 429 in place of a 401, for an address that sends many refused requests): it does not save the work of checking, so the
  // CPU bound is the 64 KiB body cap above, one SHA-256 over at most that much per request. What a verified flood can do is bounded by
  // the backlog cap of the provider (conversation_inbound_enqueue).
  const zaloWebhook = deps.zaloWebhook;
  if (zaloWebhook) {
    const zaloLimit = deps.zaloWebhookLimit ?? new RateLimiter({ perMinute: ZALO_WEBHOOKS_PER_MINUTE });
    const zaloReplays = deps.zaloReplays ?? new ZaloReplayCache();
    app.post(ZALO_WEBHOOK_PATH, bodyLimit({ maxSize: ZALO_MAX_NOTICE_BYTES }), async (c) => {
      try {
        const outcome = await acceptZaloWebhook(runtime, zaloWebhook, { signature: c.req.header(ZALO_SIGNATURE_HEADER), body: new Uint8Array(await c.req.arrayBuffer()) }, zaloReplays);
        if (outcome.status === 200) return c.json({ ok: true }, 200);
        if (outcome.status === 401 || outcome.status === 400) {
          const decision = zaloLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
          if (!decision.allowed) {
            warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
            c.header('retry-after', String(decision.retryAfterSeconds));
            c.header('connection', 'close');
            return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
          }
        }
        return c.json({ code: outcome.code }, outcome.status);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Zoom's webhook of finished cloud recordings (meetings integrations C3, #3175), a doorbell and never data: the body is capped before it is read, the signature (x-zm-signature over
  // `v0:<timestamp>:<body>`, constant time, 5 minute window) is checked before the event is looked at, and a verified notice only asks the sweep to list the host's connections again (a definer clears
  // their last listing time). The answer is the same whether or not a connection matched. The per-address limit is charged to refused requests and to a URL validation challenge that came unsigned, so
  // a flood of forged ones only turns into 429s and costs one HMAC each. Nothing of a body is logged.
  const zoomWebhook = deps.zoomWebhook;
  if (zoomWebhook && runtime.installed('meetings')) {
    const zoomLimit = deps.zoomWebhookLimit ?? new RateLimiter({ perMinute: ZOOM_WEBHOOKS_PER_MINUTE });
    const zoomReplays = deps.zoomReplays ?? new ZoomReplayCache();
    app.post(ZOOM_WEBHOOK_PATH, bodyLimit({ maxSize: ZOOM_MAX_NOTICE_BYTES }), async (c) => {
      try {
        const outcome = await acceptZoomWebhook(
          runtime,
          zoomWebhook,
          { signature: c.req.header(ZOOM_SIGNATURE_HEADER), timestamp: c.req.header(ZOOM_TIMESTAMP_HEADER), body: new Uint8Array(await c.req.arrayBuffer()) },
          zoomReplays,
        );
        const charged = outcome.status !== 200 || outcome.unsigned === true;
        if (charged) {
          const decision = zoomLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
          if (!decision.allowed) {
            warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
            c.header('retry-after', String(decision.retryAfterSeconds));
            c.header('connection', 'close');
            return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
          }
        }
        if (outcome.status === 200) return c.json(outcome.body, 200);
        return c.json({ code: outcome.code }, outcome.status);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Messenger Pillar 2 channel-scoped Incoming Webhook ingress (#11757):
  // Enforces pre-body hookKey & token format check, per-IP and per-hookKey-hash rate limits, 32 KB body cap,
  // constant-time SHA-256 token verification (with 24h rotation grace), and Zod App Card validation.
  if (runtime.installed('messenger')) {
    const messengerWebhookIpLimit = new RateLimiter({ perMinute: MESSENGER_INCOMING_WEBHOOK_IP_LIMIT_PER_MINUTE });
    const messengerWebhookHookLimit = new RateLimiter({ perMinute: MESSENGER_INCOMING_WEBHOOK_HOOK_LIMIT_PER_MINUTE });
    const messengerBilling = deps.billing ?? { entitlements: async () => ['full'] };

    app.post(
      MESSENGER_INCOMING_WEBHOOK_PATH,
      async (c, next) => {
        const hookKey = c.req.param('hookKey') ?? '';
        const token = extractMessengerWebhookToken({
          authorization: c.req.header('authorization'),
          webhookToken: c.req.header(MESSENGER_WEBHOOK_TOKEN_HEADER),
        });
        if (!isValidMessengerHookKey(hookKey) || !token) {
          c.header('connection', 'close');
          return c.json({ code: 'UNAUTHORIZED' }, 401);
        }
        const ipDecision = messengerWebhookIpLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!ipDecision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(ipDecision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: ipDecision.retryAfterSeconds }, 429);
        }
        const hookDecision = messengerWebhookHookLimit.take(sha256HexUtf8(hookKey));
        if (!hookDecision.allowed) {
          c.header('retry-after', String(hookDecision.retryAfterSeconds));
          c.header('connection', 'close');
          return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: hookDecision.retryAfterSeconds }, 429);
        }
        await next();
      },
      bodyLimit({ maxSize: MESSENGER_INCOMING_WEBHOOK_MAX_BYTES }),
      async (c) => {
        try {
          const hookKey = c.req.param('hookKey') ?? '';
          const token = extractMessengerWebhookToken({
            authorization: c.req.header('authorization'),
            webhookToken: c.req.header(MESSENGER_WEBHOOK_TOKEN_HEADER),
          });
          if (!token) {
            return c.json({ code: 'UNAUTHORIZED' }, 401);
          }
          const rawBytes = new Uint8Array(await c.req.arrayBuffer());
          let rawBody: string;
          try {
            rawBody = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes);
          } catch {
            return c.json({ code: 'INVALID_PAYLOAD' }, 400);
          }
          const outcome = await handleMessengerIncomingWebhook(
            { runtime, billing: messengerBilling },
            {
              hookKey,
              token,
              rawBody,
              idempotencyKeyHeader: c.req.header('idempotency-key'),
            },
          );
          c.header('cache-control', 'no-store');
          return c.json(outcome.body, outcome.status);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  // Vendor-neutral optional signed webhook port for external OIDC organization lifecycle events (ADR-0068 Step 2, #8037).
  // Mounted unconditionally so route-coverage invariants verify it; returns 404 whenever EXTERNAL_ORG_SYNC_MODE=off or
  // no ExternalOrgWebhookVerifier is injected (default standalone self-host).
  const externalOrgWebhook = deps.externalOrgWebhook;
  const externalOrgWebhookWindowMs = externalOrgWebhook?.replayWindowMs ?? EXTERNAL_ORG_WEBHOOK_REPLAY_WINDOW_MS;
  const externalOrgWebhookLimit = externalOrgWebhook?.limit ?? new RateLimiter({ perMinute: EXTERNAL_ORG_WEBHOOKS_PER_MINUTE });
  const externalOrgWebhookReplays = externalOrgWebhook?.replays ?? new ExternalOrgWebhookReplayCache({ ttlMs: externalOrgWebhookWindowMs * 2 });
  const externalOrgWebhookDb = externalOrgWebhook?.db ?? deps.db;
  app.post(
    EXTERNAL_ORG_WEBHOOK_PATH,
    async (c, next) => {
      if (config.EXTERNAL_ORG_SYNC_MODE === 'off' || !externalOrgWebhook) {
        return c.json({ code: 'NOT_FOUND' }, 404);
      }
      const decision = externalOrgWebhookLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        c.header('connection', 'close');
        return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      await next();
    },
    bodyLimit({ maxSize: EXTERNAL_ORG_WEBHOOK_MAX_BYTES }),
    async (c) => {
      if (config.EXTERNAL_ORG_SYNC_MODE === 'off' || !externalOrgWebhook || !externalOrgWebhookDb) {
        return c.json({ code: 'NOT_FOUND' }, 404);
      }
      try {
        const headers: Record<string, string | undefined> = {};
        c.req.raw.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        const rawBody = new Uint8Array(await c.req.arrayBuffer());
        const outcome = await acceptExternalOrgWebhook(
          {
            verifier: externalOrgWebhook.verifier,
            workerRuntime: externalOrgWebhook.workerRuntime,
            db: externalOrgWebhookDb,
            replays: externalOrgWebhookReplays,
            replayWindowMs: externalOrgWebhookWindowMs,
            ...(externalOrgWebhook.now ? { now: externalOrgWebhook.now } : {}),
          },
          { headers, rawBody },
        );
        return c.json(outcome.body, outcome.status);
      } catch (error) {
        return problem(c, error);
      }
    },
  );

  // Vendor-neutral optional signed internal billing cache-invalidation route (#12738 Slice 1D, Section 4.5).
  // Mounted unconditionally (POST only) so route-coverage invariants verify it; returns opaque 404 whenever
  // BILLING_ENTITLEMENTS_URL is unset and no billingInvalidate config is injected (default standalone self-host).
  const billingInvalidateKeys: BillingInvalidateKeyConfig | null =
    deps.billingInvalidate?.keys ??
    (config.BILLING_ENTITLEMENTS_URL &&
    config.BILLING_ENTITLEMENTS_KEY_ID &&
    config.BILLING_ENTITLEMENTS_SECRET
      ? {
          keyId: config.BILLING_ENTITLEMENTS_KEY_ID,
          secret: config.BILLING_ENTITLEMENTS_SECRET,
          ...(config.BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID && config.BILLING_ENTITLEMENTS_PREVIOUS_SECRET
            ? {
                previousKeyId: config.BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID,
                previousSecret: config.BILLING_ENTITLEMENTS_PREVIOUS_SECRET,
              }
            : {}),
        }
      : null);
  const billingInvalidateLimit =
    deps.billingInvalidate?.limit ?? new RateLimiter({ perMinute: BILLING_INVALIDATE_PER_MINUTE });
  const billingInvalidateNow = deps.billingInvalidate?.now ?? Date.now;
  app.post(
    BILLING_INVALIDATE_PATH,
    async (c, next) => {
      c.header('cache-control', 'no-store');
      if (!billingInvalidateKeys) {
        return c.json({ code: 'NOT_FOUND' }, 404);
      }
      const decision = billingInvalidateLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        c.header('connection', 'close');
        return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      await next();
    },
    bodyLimit({ maxSize: BILLING_INVALIDATE_MAX_BYTES }),
    async (c) => {
      c.header('cache-control', 'no-store');
      if (!billingInvalidateKeys) {
        return c.json({ code: 'NOT_FOUND' }, 404);
      }
      try {
        const headers: Record<string, string | undefined> = {};
        c.req.raw.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        const rawBody = new Uint8Array(await c.req.arrayBuffer());
        const verified = verifyBillingInvalidateRequest(
          billingInvalidateKeys,
          { headers, rawBody },
          billingInvalidateNow(),
        );
        if (!verified.ok) {
          return c.json({ code: verified.code }, verified.status);
        }
        await deps.pool.query('SELECT pg_catalog.pg_notify($1, $2)', [
          BILLING_INVALIDATE_CHANNEL,
          verified.orgId,
        ]);
        deps.billingInvalidate?.onInvalidate?.(verified.orgId);
        return c.json({ ok: true, orgId: verified.orgId }, 200);
      } catch (error) {
        return problem(c, error);
      }
    },
  );

  // Telegram's webhook of customers' private-chat messages (#3132): the secret derived from the hook in the path is checked first of all, before the
  // body is read or the database asked, so an unauthenticated request costs one HMAC; the body is then capped before it is read, and a verified
  // message is only parked for the worker (the org comes from the stored connection). Every refusal is the same 401. The per-address limit is charged
  // to refused requests only, as Zalo's is, so a flood of forged ones cannot cost a real update. A verified flood (anyone may write to a public bot)
  // is held to a rate per hook, so one bot cannot fill the backlog every org shares (429, which Telegram retries later); what is left is bounded by
  // the provider's backlog cap (conversation_inbound_enqueue).
  const telegramWebhook = deps.telegramWebhook;
  if (telegramWebhook) {
    const telegramLimit = deps.telegramWebhookLimit ?? new RateLimiter({ perMinute: TELEGRAM_WEBHOOKS_PER_MINUTE });
    const telegramHookLimit = deps.telegramHookLimit ?? new RateLimiter({ perMinute: TELEGRAM_VERIFIED_PER_HOOK_PER_MINUTE });
    const telegramReplays = deps.telegramReplays ?? new TelegramReplayCache();
    const limited = (c: Context, limiter: RateLimiter, key: string): Response | null => {
      const decision = limiter.take(key);
      if (decision.allowed) return null;
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      c.header('retry-after', String(decision.retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
    };
    app.post(
      TELEGRAM_WEBHOOK_PATH,
      async (c, next) => {
        const hook = c.req.param('hook');
        if (!telegramWebhookAuthorized(telegramWebhook, { hook, secret: c.req.header(TELEGRAM_SECRET_HEADER) })) {
          return limited(c, telegramLimit, clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS))) ?? c.json({ code: TELEGRAM_UNAUTHORIZED.code }, TELEGRAM_UNAUTHORIZED.status);
        }
        const over = limited(c, telegramHookLimit, hook);
        if (over) return over;
        await next();
      },
      bodyLimit({ maxSize: TELEGRAM_MAX_NOTICE_BYTES }),
      async (c) => {
        try {
          const outcome = await acceptTelegramWebhook(runtime, telegramWebhook, { hook: c.req.param('hook'), secret: c.req.header(TELEGRAM_SECRET_HEADER), body: async () => new Uint8Array(await c.req.arrayBuffer()) }, telegramReplays);
          if (outcome.status === 200) return c.json({ ok: true }, 200);
          if (outcome.status === 401 || outcome.status === 400) {
            const refused = limited(c, telegramLimit, clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
            if (refused) return refused;
          }
          return c.json({ code: outcome.code }, outcome.status);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  const metaPrevPolicies = resolveMetaPreviousPolicies(config);
  const primaryConversationPolicy =
    !config.CHANNEL_META_APP_ID && config.CHANNEL_INSTAGRAM_APP_ID ? metaPrevPolicies.instagram : metaPrevPolicies.pages;
  const facebookWebhook = deps.facebookWebhook;
  if (facebookWebhook) {
    const facebookLimit = deps.facebookWebhookLimit ?? new RateLimiter({ perMinute: FACEBOOK_WEBHOOKS_PER_MINUTE });
    const facebookReplays = deps.facebookReplays ?? new FacebookReplayCache();
    const chargeRefusal = (c: Context): Response | null => {
      const decision = facebookLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (decision.allowed) return null;
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      c.header('retry-after', String(decision.retryAfterSeconds));
      c.header('connection', 'close');
      return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
    };
    app.get(FACEBOOK_WEBHOOK_PATH, (c) => {
      const outcome = verifyFacebookWebhookChallenge(facebookWebhook, {
        mode: c.req.query('hub.mode'),
        verifyToken: c.req.query('hub.verify_token'),
        challenge: c.req.query('hub.challenge'),
      });
      if (outcome.status === 200) return c.text(outcome.challenge, 200);
      const limited = chargeRefusal(c);
      if (limited) return limited;
      return c.json({ code: outcome.code }, outcome.status);
    });
    app.post(FACEBOOK_WEBHOOK_PATH, bodyLimit({ maxSize: FACEBOOK_MAX_NOTICE_BYTES }), async (c) => {
      try {
        const pagesCutover = mergeAppPreviousCutover(
          facebookWebhook.pagesVerifyPrevious,
          facebookWebhook.pagesVerifyPreviousUntil,
          facebookWebhook.verifyPreviousSignatures,
          facebookWebhook.verifyPreviousUntil,
          primaryConversationPolicy,
        );
        const instagramCutover = mergeAppPreviousCutover(
          facebookWebhook.instagramVerifyPrevious,
          facebookWebhook.instagramVerifyPreviousUntil,
          facebookWebhook.verifyPreviousSignatures,
          facebookWebhook.verifyPreviousUntil,
          metaPrevPolicies.instagram,
        );
        const threadsCutover = mergeAppPreviousCutover(
          facebookWebhook.threadsVerifyPrevious,
          facebookWebhook.threadsVerifyPreviousUntil,
          facebookWebhook.verifyPreviousSignatures,
          facebookWebhook.verifyPreviousUntil,
          metaPrevPolicies.threads,
        );
        const webhookConfig: FacebookWebhookConfig = {
          ...facebookWebhook,
          pagesVerifyPrevious: pagesCutover.verifyPrevious,
          pagesVerifyPreviousUntil: pagesCutover.verifyPreviousUntil,
          instagramVerifyPrevious: instagramCutover.verifyPrevious,
          instagramVerifyPreviousUntil: instagramCutover.verifyPreviousUntil,
          threadsVerifyPrevious: threadsCutover.verifyPrevious,
          threadsVerifyPreviousUntil: threadsCutover.verifyPreviousUntil,
        };
        const outcome = await acceptFacebookWebhook(runtime, webhookConfig, { signature: c.req.header(FACEBOOK_SIGNATURE_HEADER), body: new Uint8Array(await c.req.arrayBuffer()) }, facebookReplays);
        if (outcome.status === 200) return c.json({ ok: true }, 200);
        if (outcome.status === 401 || outcome.status === 400) {
          const limited = chargeRefusal(c);
          if (limited) return limited;
        }
        return c.json({ code: outcome.code }, outcome.status);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // WhatsApp Business (Cloud API) webhook of customers' messages (conversation core, #3131): the same shape as Meta's Page webhook above. GET answers the
  // verify-token handshake in constant time; POST checks X-Hub-Signature-256 over the raw bytes before anything else, caps the body before reading it, charges
  // the per-address limit only to REFUSED requests (a verified notice is never refused for rate), and only parks the signed body for the worker, which finds the
  // org from the stored connection by the phone number id. The route names no org, writes no tenant row and logs nothing of the body.
  const whatsappWebhook = deps.whatsappWebhook;
  if (whatsappWebhook) {
    const whatsappLimit = deps.whatsappWebhookLimit ?? new RateLimiter({ perMinute: WHATSAPP_WEBHOOKS_PER_MINUTE });
    const whatsappReplays = deps.whatsappReplays ?? new WhatsAppReplayCache();
    const chargeWhatsAppRefusal = (c: Context): Response | null => {
      const decision = whatsappLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (decision.allowed) return null;
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      c.header('retry-after', String(decision.retryAfterSeconds));
      c.header('connection', 'close');
      return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
    };
    app.get(WHATSAPP_WEBHOOK_PATH, (c) => {
      const outcome = verifyWhatsAppWebhookChallenge(whatsappWebhook, {
        mode: c.req.query('hub.mode'),
        verifyToken: c.req.query('hub.verify_token'),
        challenge: c.req.query('hub.challenge'),
      });
      if (outcome.status === 200) return c.text(outcome.challenge, 200);
      const limited = chargeWhatsAppRefusal(c);
      if (limited) return limited;
      return c.json({ code: outcome.code }, outcome.status);
    });
    app.post(WHATSAPP_WEBHOOK_PATH, bodyLimit({ maxSize: WHATSAPP_MAX_NOTICE_BYTES }), async (c) => {
      try {
        const whatsappCutover = mergeAppPreviousCutover(
          whatsappWebhook.verifyPreviousSignatures,
          whatsappWebhook.verifyPreviousUntil,
          undefined,
          undefined,
          metaPrevPolicies.whatsapp,
        );
        const webhookConfig: WhatsAppWebhookConfig = {
          ...whatsappWebhook,
          verifyPreviousSignatures: whatsappCutover.verifyPrevious,
          verifyPreviousUntil: whatsappCutover.verifyPreviousUntil,
        };
        const outcome = await acceptWhatsAppWebhook(runtime, webhookConfig, { signature: c.req.header(WHATSAPP_SIGNATURE_HEADER), body: new Uint8Array(await c.req.arrayBuffer()) }, whatsappReplays);
        if (outcome.status === 200) return c.json({ ok: true }, 200);
        if (outcome.status === 401 || outcome.status === 400) {
          const limited = chargeWhatsAppRefusal(c);
          if (limited) return limited;
        }
        return c.json({ code: outcome.code }, outcome.status);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Meta's data deletion callback, the one URL of the deployment's Meta apps (ads plan section 9 #2219, conversations plan CV6
  // #2305). POST is Meta's signed request, checked against every app secret held before anything else, rate limited per client
  // address, stored nowhere and only queued for the worker, which erases the Ads accounts and the conversations of the connections
  // that person granted; GET is the status page Meta shows the person, answered by the confirmation code.
  const adsInstalled = runtime.installed('ads');
  const adsDeletion = adsInstalled ? deps.adsDeletion : undefined;
  const adsWriteDeletion = adsInstalled ? deps.adsWriteDeletion : undefined;
  const conversationsDeletion = deps.conversationsDeletion;
  if (adsDeletion || adsWriteDeletion || conversationsDeletion) {
    const deletionLimit = deps.adsDeletionLimit ?? new RateLimiter({ perMinute: ADS_DELETION_PER_MINUTE });
    const take = (c: Context): Response | null => {
      const decision = deletionLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (decision.allowed) return null;
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      c.header('retry-after', String(decision.retryAfterSeconds));
      c.header('connection', 'close');
      return c.json({ code: 'RATE_LIMITED', retryAfterSeconds: decision.retryAfterSeconds }, 429);
    };
    // Rate limit before bodyLimit so a throttled chunked POST is refused before reading any body (#4092).
    app.post(
      ADS_DELETION_PATH,
      async (c, next) => {
        const limited = take(c);
        if (limited) return limited;
        await next();
      },
      bodyLimit({ maxSize: MAX_ADS_DELETION_BYTES }),
      async (c) => {
        try {
          const adsCutover = mergeAppPreviousCutover(
            adsDeletion?.verifyPreviousSignatures,
            adsDeletion?.verifyPreviousUntil,
            undefined,
            undefined,
            metaPrevPolicies.ads,
          );
          const adsWriteCutover = mergeAppPreviousCutover(
            adsWriteDeletion?.verifyPreviousSignatures,
            adsWriteDeletion?.verifyPreviousUntil,
            undefined,
            undefined,
            metaPrevPolicies.adsWrite,
          );
          const pagesCutover = mergeAppPreviousCutover(
            conversationsDeletion?.pagesVerifyPrevious,
            conversationsDeletion?.pagesVerifyPreviousUntil,
            conversationsDeletion?.verifyPreviousSignatures,
            conversationsDeletion?.verifyPreviousUntil,
            primaryConversationPolicy,
          );
          const instagramCutover = mergeAppPreviousCutover(
            conversationsDeletion?.instagramVerifyPrevious,
            conversationsDeletion?.instagramVerifyPreviousUntil,
            conversationsDeletion?.verifyPreviousSignatures,
            conversationsDeletion?.verifyPreviousUntil,
            metaPrevPolicies.instagram,
          );
          const threadsCutover = mergeAppPreviousCutover(
            conversationsDeletion?.threadsVerifyPrevious,
            conversationsDeletion?.threadsVerifyPreviousUntil,
            conversationsDeletion?.verifyPreviousSignatures,
            conversationsDeletion?.verifyPreviousUntil,
            metaPrevPolicies.threads,
          );
          const outcome = await acceptMetaDeletion(
            runtime,
            {
              ads: adsDeletion?.appSecret,
              adsPrevious: adsDeletion?.appSecretPrevious,
              adsVerifyPrevious: adsCutover.verifyPrevious,
              adsVerifyPreviousUntil: adsCutover.verifyPreviousUntil,
              adsWrite: adsWriteDeletion?.appSecret,
              adsWritePrevious: adsWriteDeletion?.appSecretPrevious,
              adsWriteVerifyPrevious: adsWriteCutover.verifyPrevious,
              adsWriteVerifyPreviousUntil: adsWriteCutover.verifyPreviousUntil,
              conversations: conversationsDeletion?.appSecret,
              conversationsPrevious: conversationsDeletion?.appSecretPrevious,
              conversationsVerifyPrevious: pagesCutover.verifyPrevious,
              conversationsVerifyPreviousUntil: pagesCutover.verifyPreviousUntil,
              instagram: conversationsDeletion?.instagramAppSecret,
              instagramPrevious: conversationsDeletion?.instagramAppSecretPrevious,
              instagramVerifyPrevious: instagramCutover.verifyPrevious,
              instagramVerifyPreviousUntil: instagramCutover.verifyPreviousUntil,
              threads: conversationsDeletion?.threadsAppSecret,
              threadsPrevious: conversationsDeletion?.threadsAppSecretPrevious,
              threadsVerifyPrevious: threadsCutover.verifyPrevious,
              threadsVerifyPreviousUntil: threadsCutover.verifyPreviousUntil,
            },
            await c.req.text(),
          );
          if (outcome.status !== 200) return c.json({ code: outcome.code }, outcome.status);
          // What Meta asks for: where the person can see the request's status, and the code that names it.
          return c.json({ url: `${config.PUBLIC_URL}${ADS_DELETION_PATH}?code=${outcome.code}`, confirmation_code: outcome.code });
        } catch (error) {
          return problem(c, error);
        }
      },
    );
    app.get(ADS_DELETION_PATH, async (c) => {
      const limited = take(c);
      if (limited) return limited;
      try {
        const status = await metaDeletionStatus(runtime, c.req.query('code') ?? '');
        c.header('cache-control', 'no-store');
        c.header('x-robots-tag', 'noindex');
        return c.html(renderMetaDeletionStatus(status), status ? 200 : 404);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  if (config.INBOUND_DOMAIN && config.INBOUND_SECRET) {
    const domain = config.INBOUND_DOMAIN;
    // The previous value too while a rotation is under way (#1214): the mail worker and the kernel switch apart.
    const secrets = config.INBOUND_SECRET_PREVIOUS ? [config.INBOUND_SECRET, config.INBOUND_SECRET_PREVIOUS] : [config.INBOUND_SECRET];
    // Check shared secret before bodyLimit so an unauthenticated chunked POST is refused before reading any body (#4092).
    app.post(
      '/api/inbound/email',
      async (c, next) => {
        if (!secretMatches(c.req.header('authorization'), secrets)) {
          c.header('connection', 'close');
          return c.json({ code: 'UNAUTHENTICATED' }, 401);
        }
        await next();
      },
      bodyLimit({ maxSize: MAX_EMAIL_BYTES }),
      async (c) => {
        try {
          const raw = new Uint8Array(await c.req.arrayBuffer());
          // Stored and queued only; the worker parses it and files the attachments (External-tenant gate T5).
          const result = await acceptInboundEmail({ runtime, store, domain }, raw, readRecipientHeader(c));
          return c.json(result, 202);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  // The public booking page (#1318), with the crm module: no account. GET reads an event type's free slots; POST either
  // asks for a slot (a body with the visitor's details, answered 202 with a request token), follows a request (a body
  // with only that token, which stays out of the URL and so out of access logs), or reads, cancels or moves a booking
  // with the manage token of its mails (#1319). Each address has budgets, and each
  // event type one for requests whatever the address; the request definer caps requests per type per hour too.
  if (runtime.installed('crm')) {
    const limits = deps.bookingLimits ?? {
      views: new RateLimiter({ perMinute: BOOKING_VIEWS_PER_MINUTE }),
      requests: new RateLimiter({ perMinute: BOOKING_REQUESTS_PER_MINUTE }),
      perType: new RateLimiter({ perMinute: 20 }),
      polls: new RateLimiter({ perMinute: BOOKING_POLLS_PER_MINUTE }),
    };
    const refused = (c: Context, retryAfterSeconds: number) => {
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      c.header('retry-after', String(retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds }, 429);
    };
    const budget = (c: Context, bucket: RateLimiter, key = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS))) => {
      const decision = bucket.take(key);
      return decision.allowed ? null : refused(c, decision.retryAfterSeconds);
    };
    const notFound = (c: Context) => c.json({ code: 'BOOKING_PAGE_NOT_FOUND', message: 'Không tìm thấy trang đặt lịch này' }, 404);
    const turnstile = deps.turnstile !== undefined ? deps.turnstile : config.TURNSTILE_SECRET ? createTurnstileVerifier(config.TURNSTILE_SECRET) : null;
    app.get('/api/booking/:org/:type', async (c) => {
      const limited = budget(c, limits.views);
      if (limited) return limited;
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      try {
        const page = await bookingView(runtime, c.req.param('org'), c.req.param('type'), { from: c.req.query('from'), to: c.req.query('to') });
        return page ? c.json(page) : notFound(c);
      } catch (error) {
        return problem(c, error);
      }
    });
    app.post('/api/booking/:org/:type', bodyLimit({ maxSize: 4096 }), async (c) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      const body: unknown = await c.req.json().catch(() => null);
      const org = c.req.param('org');
      const type = c.req.param('type');
      try {
        // A manage link (#1319): its token alone reads the booking; with an action it asks for a cancel or a move.
        if (body && typeof body === 'object' && 'manage' in body) {
          if (Object.keys(body).length === 1) {
            const limited = budget(c, limits.polls);
            if (limited) return limited;
            const view = await bookingManageView(runtime, org, type, body);
            return view ? c.json(view) : c.json({ code: 'BOOKING_LINK_NOT_FOUND', message: 'Liên kết này không còn dùng được' }, 404);
          }
          const limited = budget(c, limits.requests);
          if (limited) return limited;
          const ask = await bookingManageAsk(runtime, org, type, body);
          return ask ? c.json(ask, 202) : c.json({ code: 'BOOKING_LINK_NOT_FOUND', message: 'Liên kết này không còn dùng được' }, 404);
        }
        // Group session registration status & self-cancel (#12628, Wave H2).
        if (body && typeof body === 'object' && 'sessionToken' in body) {
          if ('action' in body) {
            const limited = budget(c, limits.requests);
            if (limited) return limited;
            const cancelled = await groupSessionPublicCancel(runtime, org, type, body);
            return cancelled
              ? c.json(cancelled)
              : c.json({ code: 'GROUP_SESSION_REGISTRATION_NOT_FOUND', message: 'Không tìm thấy lượt đăng ký buổi học này' }, 404);
          }
          const limited = budget(c, limits.polls);
          if (limited) return limited;
          const status = await groupSessionPublicStatus(runtime, org, type, body);
          return status
            ? c.json(status)
            : c.json({ code: 'GROUP_SESSION_REGISTRATION_NOT_FOUND', message: 'Không tìm thấy lượt đăng ký buổi học này' }, 404);
        }
        // Group session public registration (#12628, Wave H2): shares the same per-IP/per-type abuse caps and Turnstile check.
        if (body && typeof body === 'object' && 'sessionId' in body) {
          const limited = budget(c, limits.requests) ?? budget(c, limits.perType, `${org}/${type}`);
          if (limited) return limited;
          let regBody: unknown = body;
          if ('turnstile' in body) {
            const { turnstile: _token, ...rest } = body as Record<string, unknown>;
            regBody = rest;
          }
          if (turnstile) {
            const token = (body as { turnstile?: unknown }).turnstile;
            if (typeof token !== 'string' || !(await turnstile(token, clientIp(c, config.TRUSTED_PROXY_HOPS)))) {
              return c.json({ code: 'BOOKING_CHECK_FAILED', message: 'Chưa xác minh được bạn không phải máy, hãy thử lại' }, 403);
            }
          }
          const registered = await groupSessionPublicRegister(runtime, org, type, regBody);
          return registered ? c.json(registered, 201) : notFound(c);
        }
        // Following a request: the token alone.
        if (body && typeof body === 'object' && Object.keys(body).length === 1 && 'token' in body) {
          const limited = budget(c, limits.polls);
          if (limited) return limited;
          const status = await bookingStatus(runtime, org, type, body);
          return status ? c.json(status) : c.json({ code: 'BOOKING_REQUEST_NOT_FOUND', message: 'Không tìm thấy yêu cầu đặt lịch này' }, 404);
        }
        const limited = budget(c, limits.requests) ?? budget(c, limits.perType, `${org}/${type}`);
        if (limited) return limited;
        // With Turnstile keys set (#1353), a request carries the widget's token, checked with Cloudflare before
        // anything is recorded; the token is not part of the request itself.
        let requestBody = body;
        if (body && typeof body === 'object' && 'turnstile' in body) {
          const { turnstile: _token, ...rest } = body as Record<string, unknown>;
          requestBody = rest;
        }
        if (turnstile) {
          const token = body && typeof body === 'object' ? (body as { turnstile?: unknown }).turnstile : undefined;
          if (typeof token !== 'string' || !(await turnstile(token, clientIp(c, config.TRUSTED_PROXY_HOPS)))) {
            return c.json({ code: 'BOOKING_CHECK_FAILED', message: 'Chưa xác minh được bạn không phải máy, hãy thử lại' }, 403);
          }
        }
        const bookingFallbackUtm = extractUtmFromUrl(c.req.url, c.req.header('referer'));
        const request = await bookingRequest(runtime, org, type, requestBody, {
          broker: dealBookingBroker,
          fallbackUtm: bookingFallbackUtm,
        });
        return request ? c.json(request, 202) : notFound(c);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Calendar feeds for Google Calendar or Outlook, which can only fetch a URL: the token is in the path. The posting
  // calendar (#862), with the social module, and a member's bookings (#1382), with the crm module, share the route; a
  // token is looked up as one, then the other (each a 43-character random token, so neither can name the other's
  // feed). Nothing in the kernel logs request paths (and the deploy's Caddyfile keeps no access log), and a failed
  // lookup logs the database error, never the request. An unknown, malformed or revoked token is a plain 404.
  const socialFeeds = runtime.installed('social');
  const bookingFeeds = runtime.installed('crm');
  const todoFeeds = runtime.installed('notes');
  const projectFeeds = runtime.installed('projects');
  if (socialFeeds || bookingFeeds || todoFeeds || projectFeeds) {
    const calendarFeedLimit = deps.calendarFeedLimit ?? new RateLimiter({ perMinute: CALENDAR_FEED_HITS_PER_MINUTE });
    app.get('/cal/:file', async (c) => {
      const decision = calendarFeedLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
      try {
        const file = c.req.param('file');
        const token = file.endsWith('.ics') ? file.slice(0, -4) : null;
        const now = new Date();
        let ics: string | null = null;
        let isProjectFeed = false;
        if (token && socialFeeds) {
          const feed = await calendarFeed(runtime, token);
          if (feed) ics = renderIcs(feed, appUrl(config), now, config.BRAND_NAME);
        }
        if (token && ics === null && bookingFeeds) {
          const feed = await bookingFeed(runtime, token);
          if (feed) ics = renderBookingFeedIcs(feed, appUrl(config), now, config.BRAND_NAME);
        }
        if (token && ics === null && todoFeeds) {
          const feed = await notesTodoFeed(runtime, token);
          if (feed) ics = renderTodoFeedIcs(feed, appUrl(config), now, config.BRAND_NAME);
        }
        if (token && ics === null && projectFeeds) {
          const feed = await projectCalendarFeed(runtime, token);
          if (feed) {
            ics = renderProjectCalendarFeedIcs(feed, appUrl(config), now, config.BRAND_NAME);
            isProjectFeed = true;
          }
        }
        if (ics === null) return c.text('Không tìm thấy lịch này', 404, headers);
        return c.body(ics, 200, {
          ...headers,
          ...(isProjectFeed ? { 'cache-control': 'private, no-store' } : {}),
          'content-type': 'text/calendar; charset=utf-8',
        });
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // A sent quote's page (#2694, crm module): the same edge as the report page, with its own budget per client. The link's token is the only credential; it comes in the
  // body, never the URL, and a bad, revoked or expired one gets the one refusal.
  if (runtime.installed('crm')) {
    const quoteLimit = deps.quoteLimit ?? new RateLimiter({ perMinute: QUOTE_VIEWS_PER_MINUTE });
    app.post('/api/quote/view', bodyLimit({ maxSize: 1024 }), async (c) => {
      const decision = quoteLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        // Behind a proxy that is not trusted, every client shares one budget: say so, as the other public pages do.
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      try {
        const view = await quoteView(runtime, await c.req.json().catch(() => null));
        return view ? c.json(view) : c.json({ code: 'QUOTE_LINK_INVALID', message: 'Liên kết báo giá không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    // The logo of that quote's letterhead (#2814), for the page to show: the token in the body again, the one refusal for a bad link or a quote with no logo, never cached.
    const quoteLogoLimit = deps.quoteLogoLimit ?? new RateLimiter({ perMinute: QUOTE_VIEWS_PER_MINUTE });
    // Each client has a budget, but the route needs no account, so the reads in flight are also capped for the whole process: a slow store cannot pile up buffers across clients.
    const quoteLogoReads = deps.quoteLogoReads ?? new ConcurrencyLimiter({ total: QUOTE_LOGO_READS_MAX, perKey: QUOTE_LOGO_READS_MAX });
    app.post('/api/quote/logo', bodyLimit({ maxSize: 1024 }), async (c) => {
      const decision = quoteLogoLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      const release = quoteLogoReads.tryAcquire('quote-logo');
      if (!release) {
        c.header('retry-after', '2');
        return c.json({ code: 'QUOTE_LOGO_BUSY', message: 'Máy chủ đang bận, hãy thử lại sau vài giây' }, 503);
      }
      try {
        const image = await quoteLogo(runtime, store, await c.req.json().catch(() => null));
        if (!image) return c.json({ code: 'QUOTE_LINK_INVALID', message: 'Liên kết báo giá không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        return new Response(body(image.bytes), {
          headers: { 'content-type': image.contentType, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" },
        });
      } catch (error) {
        return problem(c, error);
      } finally {
        release();
      }
    });
    // Public sales order tracking & VietQR payment page (#12303, Wave E1):
    // fragment token in POST JSON body (never URL), strict per-IP budget, uniform opaque 404, no-store/no-referrer/noindex.
    const orderLimit = deps.orderLimit ?? new RateLimiter({ perMinute: ORDER_VIEWS_PER_MINUTE });
    app.post('/api/order/view', bodyLimit({ maxSize: 1024 }), async (c) => {
      const decision = orderLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-robots-tag', 'noindex, nofollow');
      try {
        const view = await orderView(runtime, await c.req.json().catch(() => null));
        return view ? c.json(view) : c.json({ code: 'ORDER_LINK_INVALID', message: 'Liên kết đơn hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    const orderLogoLimit = deps.orderLogoLimit ?? new RateLimiter({ perMinute: ORDER_VIEWS_PER_MINUTE });
    const orderLogoReads = deps.orderLogoReads ?? new ConcurrencyLimiter({ total: ORDER_LOGO_READS_MAX, perKey: ORDER_LOGO_READS_MAX });
    app.post('/api/order/logo', bodyLimit({ maxSize: 1024 }), async (c) => {
      const decision = orderLogoLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-robots-tag', 'noindex, nofollow');
      const release = orderLogoReads.tryAcquire('order-logo');
      if (!release) {
        c.header('retry-after', '2');
        return c.json({ code: 'ORDER_LOGO_BUSY', message: 'Máy chủ đang bận, hãy thử lại sau vài giây' }, 503);
      }
      try {
        const image = await orderLogo(runtime, store, await c.req.json().catch(() => null));
        if (!image) return c.json({ code: 'ORDER_LINK_INVALID', message: 'Liên kết đơn hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        return new Response(body(image.bytes), {
          headers: {
            'content-type': image.contentType,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-robots-tag': 'noindex, nofollow',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          },
        });
      } catch (error) {
        return problem(c, error);
      } finally {
        release();
      }
    });
    // Public return/exchange/warranty claim submit on the Order Tracking Page (/-/order#<token>, #12631, Wave H5):
    // fragment token in POST JSON body only, 4 KB cap, per-IP and per-token-hash rate limits, uniform opaque 404.
    const orderReturnClaimLimit =
      deps.orderReturnClaimLimit ?? new RateLimiter({ perMinute: ORDER_RETURN_CLAIM_SUBMITS_PER_MINUTE });
    const orderReturnClaimTokenLimit =
      deps.orderReturnClaimTokenLimit ?? new RateLimiter({ perMinute: ORDER_RETURN_CLAIM_SUBMITS_PER_MINUTE });
    app.post(
      '/api/order/return-claim',
      async (c, next) => {
        c.header('cache-control', 'no-store');
        c.header('referrer-policy', 'no-referrer');
        c.header('x-content-type-options', 'nosniff');
        c.header('x-robots-tag', 'noindex, nofollow');
        const decision = orderReturnClaimLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        return next();
      },
      bodyLimit({
        maxSize: 8 * 1024,
        onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Nội dung yêu cầu vượt quá giới hạn cho phép' }, 413),
      }),
      async (c) => {
        const rawBody = await c.req.json().catch(() => null);
        const rawToken =
          rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && typeof (rawBody as { token?: unknown }).token === 'string'
            ? (rawBody as { token: string }).token
            : null;
        if (rawToken) {
          const tokenDecision = orderReturnClaimTokenLimit.take(createHash('sha256').update(rawToken, 'utf8').digest('hex'));
          if (!tokenDecision.allowed) {
            c.header('retry-after', String(tokenDecision.retryAfterSeconds));
            return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: tokenDecision.retryAfterSeconds }, 429);
          }
        }
        try {
          const submitted = await orderReturnClaimSubmit(runtime, rawBody);
          return submitted
            ? c.json(submitted)
            : c.json({ code: 'ORDER_LINK_INVALID', message: 'Liên kết đơn hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
    // Public Unified Customer Self-Service Hub (/-/customer#<token>, #12389, Wave F3):
    // fragment token in POST JSON body (never URL), 1 KB cap, strict per-IP budget, uniform opaque 404, no-store/no-referrer/noindex.
    const customerPortalLimit = deps.customerPortalLimit ?? new RateLimiter({ perMinute: CUSTOMER_PORTAL_VIEWS_PER_MINUTE });
    // Public Digital Gift Card & Prepaid Store Credit Balance Viewer (/-/gift#<token>, #12629, Wave H3):
    // fragment token in POST JSON body (never URL), 1 KB cap, per-IP and per-token-hash budgets, uniform opaque 404, no-store/no-referrer/noindex.
    const giftCardLimit = deps.giftCardLimit ?? new RateLimiter({ perMinute: GIFT_CARD_VIEWS_PER_MINUTE });
    const giftCardTokenLimit = deps.giftCardTokenLimit ?? new RateLimiter({ perMinute: GIFT_CARD_TOKEN_VIEWS_PER_MINUTE });
    app.post('/api/gift-card/view', bodyLimit({ maxSize: 1024 }), async (c) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-content-type-options', 'nosniff');
      c.header('x-robots-tag', 'noindex, nofollow');
      const decision = giftCardLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      const rawBody = await c.req.json().catch(() => null);
      const token = extractGiftCardToken(rawBody);
      if (token) {
        const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 24);
        const tokenDecision = giftCardTokenLimit.take(tokenHash);
        if (!tokenDecision.allowed) {
          c.header('retry-after', String(tokenDecision.retryAfterSeconds));
          return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: tokenDecision.retryAfterSeconds }, 429);
        }
      }
      try {
        const view = await giftCardView(runtime, rawBody);
        return view
          ? c.json(view)
          : c.json({ code: 'GIFT_CARD_LINK_INVALID', message: 'Liên kết thẻ quà tặng không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    app.post('/api/customer-portal/view', bodyLimit({ maxSize: 1024 }), async (c) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-robots-tag', 'noindex, nofollow');
      const decision = customerPortalLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      try {
        const view = await customerPortalView(runtime, await c.req.json().catch(() => null));
        return view
          ? c.json(view)
          : c.json({ code: 'CUSTOMER_PORTAL_LINK_INVALID', message: 'Liên kết cổng khách hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    const customerPortalLogoLimit = deps.customerPortalLogoLimit ?? new RateLimiter({ perMinute: CUSTOMER_PORTAL_VIEWS_PER_MINUTE });
    const customerPortalLogoReads =
      deps.customerPortalLogoReads ?? new ConcurrencyLimiter({ total: CUSTOMER_PORTAL_LOGO_READS_MAX, perKey: CUSTOMER_PORTAL_LOGO_READS_MAX });
    app.post('/api/customer-portal/logo', bodyLimit({ maxSize: 1024 }), async (c) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-robots-tag', 'noindex, nofollow');
      const decision = customerPortalLogoLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      const release = customerPortalLogoReads.tryAcquire('customer-portal-logo');
      if (!release) {
        c.header('retry-after', '2');
        return c.json({ code: 'CUSTOMER_PORTAL_LOGO_BUSY', message: 'Máy chủ đang bận, hãy thử lại sau vài giây' }, 503);
      }
      try {
        const image = await customerPortalLogo(runtime, store, await c.req.json().catch(() => null));
        if (!image) {
          return c.json({ code: 'CUSTOMER_PORTAL_LINK_INVALID', message: 'Liên kết cổng khách hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        }
        return new Response(body(image.bytes), {
          headers: {
            'content-type': image.contentType,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-robots-tag': 'noindex, nofollow',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          },
        });
      } catch (error) {
        return problem(c, error);
      } finally {
        release();
      }
    });
    // Inline CSAT feedback submit directly from the Unified Customer Self-Service Hub (/-/customer#<token>, #12508, Wave G4):
    // fragment token in POST JSON body only, 4 KB cap, per-IP and per-token-hash rate limits, uniform opaque 404.
    const customerPortalFeedbackLimit =
      deps.customerPortalFeedbackLimit ?? new RateLimiter({ perMinute: CUSTOMER_PORTAL_FEEDBACK_SUBMITS_PER_MINUTE });
    const customerPortalFeedbackTokenLimit =
      deps.customerPortalFeedbackTokenLimit ?? new RateLimiter({ perMinute: CUSTOMER_PORTAL_FEEDBACK_SUBMITS_PER_MINUTE });
    app.post(
      '/api/customer-portal/feedback',
      async (c, next) => {
        c.header('cache-control', 'no-store');
        c.header('referrer-policy', 'no-referrer');
        c.header('x-content-type-options', 'nosniff');
        c.header('x-robots-tag', 'noindex, nofollow');
        const decision = customerPortalFeedbackLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        return next();
      },
      bodyLimit({
        maxSize: 4 * 1024,
        onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Nội dung yêu cầu vượt quá giới hạn cho phép' }, 413),
      }),
      async (c) => {
        const rawBody = await c.req.json().catch(() => null);
        const rawToken =
          rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && typeof (rawBody as { token?: unknown }).token === 'string'
            ? (rawBody as { token: string }).token
            : null;
        if (rawToken) {
          const tokenDecision = customerPortalFeedbackTokenLimit.take(createHash('sha256').update(rawToken, 'utf8').digest('hex'));
          if (!tokenDecision.allowed) {
            c.header('retry-after', String(tokenDecision.retryAfterSeconds));
            return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: tokenDecision.retryAfterSeconds }, 429);
          }
        }
        try {
          const submitted = await customerPortalFeedbackSubmit(runtime, rawBody);
          return submitted
            ? c.json(submitted)
            : c.json({ code: 'CUSTOMER_PORTAL_LINK_INVALID', message: 'Liên kết cổng khách hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
    // Inline return/exchange/warranty claim submit directly from the Unified Customer Self-Service Hub (/-/customer#<token>, #12631, Wave H5):
    // fragment token in POST JSON body only, 4 KB cap, per-IP and per-token-hash rate limits, uniform opaque 404.
    const customerPortalReturnClaimLimit =
      deps.customerPortalReturnClaimLimit ?? new RateLimiter({ perMinute: CUSTOMER_PORTAL_RETURN_CLAIM_SUBMITS_PER_MINUTE });
    const customerPortalReturnClaimTokenLimit =
      deps.customerPortalReturnClaimTokenLimit ?? new RateLimiter({ perMinute: CUSTOMER_PORTAL_RETURN_CLAIM_SUBMITS_PER_MINUTE });
    app.post(
      '/api/customer-portal/return-claim',
      async (c, next) => {
        c.header('cache-control', 'no-store');
        c.header('referrer-policy', 'no-referrer');
        c.header('x-content-type-options', 'nosniff');
        c.header('x-robots-tag', 'noindex, nofollow');
        const decision = customerPortalReturnClaimLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        return next();
      },
      bodyLimit({
        maxSize: 8 * 1024,
        onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Nội dung yêu cầu vượt quá giới hạn cho phép' }, 413),
      }),
      async (c) => {
        const rawBody = await c.req.json().catch(() => null);
        const rawToken =
          rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && typeof (rawBody as { token?: unknown }).token === 'string'
            ? (rawBody as { token: string }).token
            : null;
        if (rawToken) {
          const tokenDecision = customerPortalReturnClaimTokenLimit.take(createHash('sha256').update(rawToken, 'utf8').digest('hex'));
          if (!tokenDecision.allowed) {
            c.header('retry-after', String(tokenDecision.retryAfterSeconds));
            return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: tokenDecision.retryAfterSeconds }, 429);
          }
        }
        try {
          const submitted = await customerPortalReturnClaimSubmit(runtime, rawBody);
          return submitted
            ? c.json(submitted)
            : c.json({ code: 'CUSTOMER_PORTAL_LINK_INVALID', message: 'Liên kết cổng khách hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
    // Public Post-Order & Post-Booking CSAT Collector (/-/feedback#<token>, #12508, Wave G4):
    // fragment token in POST JSON body only, strict per-IP and per-token-hash rate limits, no-store/no-referrer/nosniff/noindex, uniform opaque 404.
    const feedbackViewLimit = deps.feedbackViewLimit ?? new RateLimiter({ perMinute: FEEDBACK_VIEWS_PER_MINUTE });
    app.post(
      '/api/feedback/view',
      async (c, next) => {
        c.header('cache-control', 'no-store');
        c.header('referrer-policy', 'no-referrer');
        c.header('x-content-type-options', 'nosniff');
        c.header('x-robots-tag', 'noindex, nofollow');
        const decision = feedbackViewLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        await next();
      },
      bodyLimit({ maxSize: 1024 }),
      async (c) => {
        try {
          const view = await feedbackLinkView(runtime, await c.req.json().catch(() => null));
          return view
            ? c.json(view)
            : c.json({ code: 'FEEDBACK_LINK_INVALID', message: 'Liên kết đánh giá không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
    const feedbackSubmitLimit = deps.feedbackSubmitLimit ?? new RateLimiter({ perMinute: FEEDBACK_SUBMITS_PER_MINUTE });
    const feedbackSubmitTokenLimit = deps.feedbackSubmitTokenLimit ?? new RateLimiter({ perMinute: FEEDBACK_SUBMITS_PER_MINUTE });
    app.post(
      '/api/feedback/submit',
      async (c, next) => {
        c.header('cache-control', 'no-store');
        c.header('referrer-policy', 'no-referrer');
        c.header('x-content-type-options', 'nosniff');
        c.header('x-robots-tag', 'noindex, nofollow');
        const decision = feedbackSubmitLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        return next();
      },
      bodyLimit({
        maxSize: 4 * 1024,
        onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Nội dung yêu cầu vượt quá giới hạn cho phép' }, 413),
      }),
      async (c) => {
        const rawBody = await c.req.json().catch(() => null);
        const rawToken =
          rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && typeof (rawBody as { token?: unknown }).token === 'string'
            ? (rawBody as { token: string }).token
            : null;
        if (rawToken) {
          const tokenDecision = feedbackSubmitTokenLimit.take(createHash('sha256').update(rawToken, 'utf8').digest('hex'));
          if (!tokenDecision.allowed) {
            c.header('retry-after', String(tokenDecision.retryAfterSeconds));
            return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: tokenDecision.retryAfterSeconds }, 429);
          }
        }
        try {
          const submitted = await feedbackLinkSubmit(runtime, rawBody);
          return submitted
            ? c.json(submitted)
            : c.json({ code: 'FEEDBACK_LINK_INVALID', message: 'Liên kết đánh giá không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
    // Public Customer Support Help Center portal (/-/help/:orgSlug, /-/help/:orgSlug/:articleSlug, #13306 Slice 1):
    // strict per-IP and per-target rate limits, PUBLIC_PAGE_CSP + no-store/no-referrer/nosniff/noindex headers,
    // 1 KB JSON body cap on vote, bot drop via isAutomated, and uniform opaque 404 when disabled/unentitled/missing.
    const helpCenterListLimit = deps.helpCenterListLimit ?? new RateLimiter({ perMinute: HELP_CENTER_LIST_PER_MINUTE });
    const helpCenterArticleLimit = deps.helpCenterArticleLimit ?? new RateLimiter({ perMinute: HELP_CENTER_ARTICLE_PER_MINUTE });
    const helpCenterVoteLimit = deps.helpCenterVoteLimit ?? new RateLimiter({ perMinute: HELP_CENTER_VOTE_PER_MINUTE });
    const helpCenterVoteTargetLimit = deps.helpCenterVoteTargetLimit ?? new RateLimiter({ perMinute: HELP_CENTER_VOTE_PER_TARGET_PER_MINUTE });
    const helpCenterInquiryLimit =
      deps.helpCenterInquiryLimits?.requests ?? new RateLimiter({ perMinute: HELP_CENTER_INQUIRY_REQUESTS_PER_MINUTE });
    const helpCenterInquiryPerOrg =
      deps.helpCenterInquiryLimits?.perOrg ?? new RateLimiter({ perMinute: HELP_CENTER_INQUIRY_PER_ORG_PER_MINUTE });
    const helpCenterInquiryPerIpPerOrgHour =
      deps.helpCenterInquiryLimits?.perIpPerOrgHour ??
      new WindowRateLimiter({
        limit: HELP_CENTER_INQUIRY_PER_IP_PER_ORG_PER_HOUR,
        windowMs: 3_600_000,
        now: deps.helpCenterInquiryLimits?.now,
      });
    const helpCenterInquiryChallengeSecret = deriveEdgeChallengeSecret(deps.helpCenterInquiryLimits?.challengeSecret);
    const helpCenterInquiryChallengeStore = new ChallengeStore();
    const setHelpCenterPublicHeaders = (c: Context) => {
      c.header('content-security-policy', PUBLIC_PAGE_CSP);
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-content-type-options', 'nosniff');
      c.header('x-robots-tag', 'noindex');
    };
    const helpCenterNotFound = (c: Context) =>
      c.json({ code: 'NOT_FOUND', message: 'Không tìm thấy trung tâm trợ giúp hoặc bài viết này' }, 404);
    app.get('/api/help-center/:orgSlug', async (c) => {
      setHelpCenterPublicHeaders(c);
      const decision = helpCenterListLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      try {
        const result = await helpCenterPublicList(runtime, c.req.param('orgSlug'), c.req.query('q'));
        return result ? c.json(result) : helpCenterNotFound(c);
      } catch (error) {
        return problem(c, error);
      }
    });
    app.get('/api/help-center/:orgSlug/articles/:articleSlug', async (c) => {
      setHelpCenterPublicHeaders(c);
      const decision = helpCenterArticleLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      try {
        const result = await helpCenterPublicArticle(runtime, c.req.param('orgSlug'), c.req.param('articleSlug'));
        return result ? c.json(result) : helpCenterNotFound(c);
      } catch (error) {
        return problem(c, error);
      }
    });
    app.post(
      '/api/help-center/:orgSlug/articles/:articleSlug/vote',
      async (c, next) => {
        setHelpCenterPublicHeaders(c);
        const decision = helpCenterVoteLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
        }
        const normOrg = normalizeHelpCenterSlug(c.req.param('orgSlug'), HELP_CENTER_ORG_SLUG_MAX);
        const normArticle = normalizeHelpCenterSlug(c.req.param('articleSlug'), HELP_CENTER_ARTICLE_SLUG_MAX);
        if (!normOrg || !normArticle) {
          return helpCenterNotFound(c);
        }
        const targetKey = `${normOrg}/${normArticle}`;
        const targetDecision = helpCenterVoteTargetLimit.take(targetKey);
        if (!targetDecision.allowed) {
          c.header('retry-after', String(targetDecision.retryAfterSeconds));
          return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: targetDecision.retryAfterSeconds }, 429);
        }
        return next();
      },
      bodyLimit({
        maxSize: 1024,
        onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Nội dung yêu cầu vượt quá giới hạn cho phép' }, 413),
      }),
      async (c) => {
        try {
          const rawBody = await c.req.json().catch(() => null);
          const result = await helpCenterPublicVote(
            runtime,
            c.req.param('orgSlug'),
            c.req.param('articleSlug'),
            rawBody,
            c.req.header('user-agent'),
          );
          return result ? c.json(result) : helpCenterNotFound(c);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
    app.post(
      '/api/help-center/:orgSlug/inquiry',
      async (c, next) => {
        setHelpCenterPublicHeaders(c);
        return next();
      },
      bodyLimit({
        maxSize: HELP_CENTER_INQUIRY_BODY_MAX,
        onError: (c) =>
          c.json(
            { code: 'TOO_LARGE', message: 'Nội dung gửi lên quá dài, vui lòng rút ngắn và thử lại' },
            413,
          ),
      }),
      async (c) => {
        const rawSlug = c.req.param('orgSlug');
        const normOrg = normalizeHelpCenterSlug(rawSlug, HELP_CENTER_ORG_SLUG_MAX);
        const parsedJson = await c.req.json().catch(() => null);
        const rawPayload =
          parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)
            ? (parsedJson as Record<string, unknown>)
            : null;
        const challengeToken = typeof rawPayload?.challengeToken === 'string' ? rawPayload.challengeToken : undefined;
        const challengeNonce = typeof rawPayload?.challengeNonce === 'string' ? rawPayload.challengeNonce : undefined;
        let inquiryPayload: unknown = rawPayload;
        if (rawPayload && ('challengeToken' in rawPayload || 'challengeNonce' in rawPayload)) {
          const stripped: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(rawPayload)) {
            if (k !== 'challengeToken' && k !== 'challengeNonce') stripped[k] = v;
          }
          inquiryPayload = stripped;
        }
        const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const rl = rateLimit(c, {
          ipKey,
          target: normOrg ?? '__invalid__',
          perIp: helpCenterInquiryLimit,
          perTarget: helpCenterInquiryPerOrg,
          perIpPerTarget: helpCenterInquiryPerIpPerOrgHour,
          challenge: {
            secret: helpCenterInquiryChallengeSecret,
            store: helpCenterInquiryChallengeStore,
            kind: 'pow',
            token: challengeToken,
            nonce: challengeNonce,
            difficulty: deps.helpCenterInquiryLimits?.challengeDifficulty,
            nowMs: deps.helpCenterInquiryLimits?.now?.(),
          },
          onUntrustedProxy: () => warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS),
        });
        if (!rl.allowed) {
          const message = rl.challenge
            ? 'Bạn gửi nhiều yêu cầu liên tiếp. Đang xác minh trình duyệt để tiếp tục.'
            : rl.scope === 'per_ip_target_hour'
              ? 'Bạn đã đạt giới hạn gửi yêu cầu hỗ trợ trong giờ này, vui lòng thử lại sau.'
              : 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau';
          c.header('retry-after', String(rl.retryAfterSeconds));
          return c.json(
            {
              code: rl.challenge ? 'CHALLENGE_REQUIRED' : 'RATE_LIMITED',
              message,
              retryAfterSeconds: rl.retryAfterSeconds,
              ...(rl.challenge ? { challenge: rl.challenge } : {}),
            },
            429,
          );
        }
        try {
          const result = await helpCenterPublicInquirySubmit(
            runtime,
            rawSlug,
            inquiryPayload,
            c.req.header('user-agent'),
          );
          if (!result) {
            rl.refundNotStored();
            return helpCenterNotFound(c);
          }
          if (result.droppedBot) {
            rl.refundNotStored();
          }
          return c.json({ accepted: true }, 202);
        } catch (error) {
          if (error instanceof DomainError && (error.status === 422 || error.status === 429)) {
            rl.refundNotStored();
          }
          return problem(c, error);
        }
      },
    );
    // Public quote direct customer self-accept (#9750): fragment token in POST JSON body (never URL), strict per-IP and
    // per-token-hash rate limits, 4 KB body cap, no-store/no-referrer headers, atomic quote_link_accept(...) recalculation,
    // and worker sales-order finalization inside Runtime.execute().
    const quoteAcceptLimit = deps.quoteAcceptLimit ?? new RateLimiter({ perMinute: QUOTE_ACCEPTS_PER_MINUTE });
    const quoteAcceptTokenLimit = deps.quoteAcceptTokenLimit ?? new RateLimiter({ perMinute: QUOTE_ACCEPTS_PER_MINUTE });
    const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
    app.post('/api/quote/accept', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-robots-tag', 'noindex, nofollow');
      const decision = quoteAcceptLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      const rawKey = c.req.header('idempotency-key')?.trim();
      const idempotencyKey = rawKey && IDEMPOTENCY_KEY_RE.test(rawKey) ? rawKey : undefined;
      try {
        const accepted = await quoteAcceptPublic(runtime, await c.req.json().catch(() => null), {
          tokenLimit: quoteAcceptTokenLimit,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return accepted
          ? c.json(accepted)
          : c.json({ code: 'QUOTE_LINK_INVALID', message: 'Liên kết báo giá không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        if (error instanceof QuoteAcceptError) {
          return c.json({ code: error.code, message: error.message }, error.status);
        }
        return problem(c, error);
      }
    });
    // Public quote customer decline and revision request (#11935): fragment token in POST JSON body only,
    // strict per-IP and per-token-hash rate limits, 4 KB body cap, no-store/no-referrer/nosniff/noindex headers,
    // uniform opaque 404 on invalid/expired/revoked/off-org/ineligible states, and zero-PII Dy wake via outbox.
    const quoteDeclineLimit = deps.quoteDeclineLimit ?? new RateLimiter({ perMinute: QUOTE_DECLINES_PER_MINUTE });
    const quoteDeclineTokenLimit = deps.quoteDeclineTokenLimit ?? new RateLimiter({ perMinute: QUOTE_DECLINES_PER_MINUTE });
    app.post(
      '/api/quote/decline',
      async (c, next) => {
        c.header('cache-control', 'no-store');
        c.header('referrer-policy', 'no-referrer');
        c.header('x-content-type-options', 'nosniff');
        c.header('x-robots-tag', 'noindex, nofollow');
        const decision = quoteDeclineLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json(
            { code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds },
            429,
          );
        }
        return next();
      },
      bodyLimit({
        maxSize: 4 * 1024,
        onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Nội dung yêu cầu vượt quá giới hạn cho phép' }, 413),
      }),
      async (c) => {
        const rawKey = c.req.header('idempotency-key')?.trim();
        const idempotencyKey = rawKey && IDEMPOTENCY_KEY_RE.test(rawKey) ? rawKey : undefined;
        try {
          const result = await quoteDeclinePublic(runtime, await c.req.json().catch(() => null), {
            tokenLimit: quoteDeclineTokenLimit,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
          return result
            ? c.json(result)
            : c.json({ code: 'QUOTE_LINK_INVALID', message: 'Liên kết báo giá không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  // The published minutes a link shares with a person outside the org (#4822, meetings module): the same edge as the quote page, with its own budget per client. The link's token is the only
  // credential; it comes in the body, never the URL. A bad, revoked or expired token, a switch or an app that is off and minutes that are not published all get the one refusal. The answer is
  // never cached, never sends a referrer and tells search engines to keep it out of their index.
  if (runtime.installed('meetings')) {
    const minutesLimit = deps.minutesLimit ?? new RateLimiter({ perMinute: MINUTES_VIEWS_PER_MINUTE });
    app.post('/api/minutes/view', bodyLimit({ maxSize: 1024 }), async (c) => {
      const decision = minutesLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-robots-tag', 'noindex, nofollow');
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      try {
        const view = await minutesView(runtime, await c.req.json().catch(() => null));
        return view ? c.json(view) : c.json({ code: 'MINUTES_LINK_INVALID', message: 'Liên kết biên bản không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Orgless public Finance document-request upload links (#9725, Wave 4B Step 2-1):
  // 256-bit capability token in POST body (never query string), uniform opaque 404 on invalid/expired/revoked/
  // cancelled/completed/unentitled tokens, per-IP + per-token-hash rate limits, bounded upload concurrency,
  // 10 MiB cap, magic-byte sniffing, and no-store/no-referrer/nosniff/noindex headers.
  if (runtime.installed('finance')) {
    const docReqViewLimit = deps.documentRequestLinkLimits?.views ?? new RateLimiter({ perMinute: DOCUMENT_REQUEST_VIEWS_PER_MINUTE });
    const docReqTokenViewLimit = deps.documentRequestLinkLimits?.tokenViews ?? new RateLimiter({ perMinute: DOCUMENT_REQUEST_TOKEN_VIEWS_PER_MINUTE });
    const docReqUploadLimit = deps.documentRequestLinkLimits?.uploads ?? new RateLimiter({ perMinute: DOCUMENT_REQUEST_UPLOADS_PER_MINUTE });
    const docReqTokenUploadLimit = deps.documentRequestLinkLimits?.tokenUploads ?? new RateLimiter({ perMinute: DOCUMENT_REQUEST_TOKEN_UPLOADS_PER_MINUTE });
    const docReqUploadLimiter =
      deps.documentRequestLinkLimits?.uploadLimiter ??
      new ConcurrencyLimiter({
        total: DOCUMENT_REQUEST_UPLOAD_MAX_CONCURRENT,
        perKey: DOCUMENT_REQUEST_UPLOAD_PER_IP_CONCURRENT,
      });

    const setDocReqSecurityHeaders = (c: Context) => {
      c.header('referrer-policy', 'no-referrer');
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
      c.header('x-robots-tag', 'noindex, nofollow');
    };

    const docReqOpaqueInvalid = (c: Context) =>
      c.json(
        {
          code: 'DOCUMENT_REQUEST_LINK_INVALID',
          message: 'Liên kết gửi chứng từ không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
        },
        404,
      );

    const docReqRateLimited = (c: Context, retryAfterSeconds: number) => {
      c.header('retry-after', String(retryAfterSeconds));
      return c.json(
        {
          code: 'RATE_LIMITED',
          message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
          retryAfterSeconds,
        },
        429,
      );
    };

    const docReqEdgeGuard = (ipLimit: RateLimiter, preTokenLimit?: RateLimiter): MiddlewareHandler => async (c, next) => {
      setDocReqSecurityHeaders(c);
      if (c.req.query('token') !== undefined) {
        return docReqOpaqueInvalid(c);
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        return docReqRateLimited(c, decision.retryAfterSeconds);
      }
      if (preTokenLimit) {
        const headerToken = c.req.header(DOCUMENT_REQUEST_TOKEN_HEADER)?.trim() ?? '';
        if (!DOCUMENT_REQUEST_TOKEN_PATTERN.test(headerToken)) {
          return docReqOpaqueInvalid(c);
        }
        const tokenDecision = preTokenLimit.take(sha256Hex(headerToken));
        if (!tokenDecision.allowed) {
          return docReqRateLimited(c, tokenDecision.retryAfterSeconds);
        }
      }
      await next();
    };

    const docReqBodyLimit = (maxSize: number, message: string) =>
      bodyLimit({
        maxSize,
        onError: (c) => {
          setDocReqSecurityHeaders(c);
          return c.json({ code: 'TOO_LARGE', message }, 413);
        },
      });

    const docReqUploadConcurrencyGuard: MiddlewareHandler = async (c, next) => {
      setDocReqSecurityHeaders(c);
      const ct = (c.req.header('content-type') ?? '').toLowerCase();
      if (!ct.includes('multipart/form-data')) {
        return c.json({ code: 'UNSUPPORTED_TYPE', message: 'Yêu cầu phải sử dụng multipart/form-data' }, 415);
      }
      const release = docReqUploadLimiter.tryAcquire(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!release) {
        c.header('retry-after', '2');
        return c.json({ code: 'BUSY', message: 'Hệ thống đang bận xử lý chứng từ, vui lòng thử lại sau' }, 503);
      }
      try {
        await next();
      } finally {
        release();
      }
    };

    // Parse multipart body in a dedicated frame so form/File buffers are eligible for GC before putFile/SQL (#9824).
    const parseDocReqUploadBody = async (
      c: Context,
      headerToken: string,
    ): Promise<
      | { status: 'invalid' }
      | { status: 'ok'; itemId: unknown; filename: unknown; bytes: Uint8Array | null; oversize: boolean }
    > => {
      const form = await c.req.parseBody().catch(() => null);
      if (!form) return { status: 'invalid' };
      if (form.token !== undefined) {
        if (typeof form.token !== 'string') return { status: 'invalid' };
        const formToken = form.token.trim();
        if (formToken.length > 0 && formToken !== headerToken) {
          return { status: 'invalid' };
        }
      }
      const itemId = form.itemId;
      const file = form.file;
      let filename: unknown = null;
      let bytes: Uint8Array | null = null;
      let oversize = false;
      if (file instanceof File) {
        filename = file.name;
        if (file.size > DOCUMENT_REQUEST_UPLOAD_MAX_BYTES) {
          oversize = true;
        } else {
          bytes = new Uint8Array(await file.arrayBuffer());
        }
      }
      return { status: 'ok', itemId, filename, bytes, oversize };
    };

    app.post(
      '/api/finance/document-request/view',
      docReqEdgeGuard(docReqViewLimit),
      docReqBodyLimit(2048, 'Yêu cầu vượt quá dung lượng cho phép'),
      async (c) => {
        try {
          const rawBody = await c.req.json().catch(() => null);
          const res = await documentRequestPublicView(runtime, rawBody, (hash) => docReqTokenViewLimit.take(hash));
          if (res.status === 'not_found') return docReqOpaqueInvalid(c);
          if (res.status === 'rate_limited') return docReqRateLimited(c, res.retryAfterSeconds);
          return c.json(res.view);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/finance/document-request/upload',
      docReqEdgeGuard(docReqUploadLimit, docReqTokenUploadLimit),
      docReqUploadConcurrencyGuard,
      docReqBodyLimit(DOCUMENT_REQUEST_UPLOAD_MAX_BYTES + 256 * 1024, 'Tệp chứng từ vượt quá giới hạn 10 MB'),
      async (c) => {
        try {
          const headerToken = c.req.header(DOCUMENT_REQUEST_TOKEN_HEADER)?.trim() ?? '';
          if (!DOCUMENT_REQUEST_TOKEN_PATTERN.test(headerToken)) {
            return docReqOpaqueInvalid(c);
          }
          const parsed = await parseDocReqUploadBody(c, headerToken);
          if (parsed.status === 'invalid') return docReqOpaqueInvalid(c);
          const res = await documentRequestPublicUpload(
            runtime,
            store,
            {
              token: headerToken,
              itemId: parsed.itemId,
              filename: parsed.filename,
              bytes: parsed.bytes,
              oversize: parsed.oversize,
            },
            // Token bucket was already charged in docReqEdgeGuard before concurrency/body parsing.
            () => ({ allowed: true, retryAfterSeconds: 0 }),
          );
          if (res.status === 'not_found') return docReqOpaqueInvalid(c);
          if (res.status === 'rate_limited') return docReqRateLimited(c, res.retryAfterSeconds);
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Orgless public Finance online balance-confirmation links (#9888, Wave 5B-1):
    // 256-bit capability token in POST body (/view) or mandatory x-balance-confirm-token header (/respond),
    // uniform opaque 404 on invalid/expired/revoked/cancelled/unentitled tokens, per-IP + per-token-hash
    // rate limits, bounded respond concurrency, 2 KiB / 8 KiB caps, and no-store/no-referrer/nosniff/noindex headers.
    const balConfirmViewLimit = deps.balanceConfirmLinkLimits?.views ?? new RateLimiter({ perMinute: BALANCE_CONFIRM_VIEWS_PER_MINUTE });
    const balConfirmTokenViewLimit = deps.balanceConfirmLinkLimits?.tokenViews ?? new RateLimiter({ perMinute: BALANCE_CONFIRM_TOKEN_VIEWS_PER_MINUTE });
    const balConfirmRespondLimit = deps.balanceConfirmLinkLimits?.responds ?? new RateLimiter({ perMinute: BALANCE_CONFIRM_RESPONDS_PER_MINUTE });
    const balConfirmTokenRespondLimit = deps.balanceConfirmLinkLimits?.tokenResponds ?? new RateLimiter({ perMinute: BALANCE_CONFIRM_TOKEN_RESPONDS_PER_MINUTE });
    const balConfirmRespondLimiter =
      deps.balanceConfirmLinkLimits?.respondLimiter ??
      new ConcurrencyLimiter({
        total: BALANCE_CONFIRM_RESPOND_MAX_CONCURRENT,
        perKey: BALANCE_CONFIRM_RESPOND_PER_IP_CONCURRENT,
      });

    const balConfirmOpaqueInvalid = (c: Context) =>
      c.json(
        {
          code: 'BALANCE_CONFIRMATION_LINK_INVALID',
          message: 'Liên kết đối chiếu công nợ không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
        },
        404,
      );

    const balConfirmEdgeGuard = (ipLimit: RateLimiter, preTokenLimit?: RateLimiter): MiddlewareHandler => async (c, next) => {
      setDocReqSecurityHeaders(c);
      if (c.req.query('token') !== undefined) {
        return balConfirmOpaqueInvalid(c);
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        return docReqRateLimited(c, decision.retryAfterSeconds);
      }
      if (preTokenLimit) {
        const headerToken = c.req.header(BALANCE_CONFIRM_TOKEN_HEADER)?.trim() ?? '';
        if (!BALANCE_CONFIRMATION_TOKEN_PATTERN.test(headerToken)) {
          return balConfirmOpaqueInvalid(c);
        }
        const tokenDecision = preTokenLimit.take(sha256Hex(headerToken));
        if (!tokenDecision.allowed) {
          return docReqRateLimited(c, tokenDecision.retryAfterSeconds);
        }
      }
      await next();
    };

    const balConfirmRespondConcurrencyGuard: MiddlewareHandler = async (c, next) => {
      setDocReqSecurityHeaders(c);
      const release = balConfirmRespondLimiter.tryAcquire(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!release) {
        c.header('retry-after', '2');
        return c.json({ code: 'BUSY', message: 'Hệ thống đang bận xử lý phản hồi, vui lòng thử lại sau' }, 503);
      }
      try {
        await next();
      } finally {
        release();
      }
    };

    app.post(
      '/api/finance/balance-confirm/view',
      balConfirmEdgeGuard(balConfirmViewLimit),
      docReqBodyLimit(2048, 'Yêu cầu vượt quá dung lượng cho phép'),
      async (c) => {
        try {
          const rawBody = await c.req.json().catch(() => null);
          const res = await balanceConfirmationPublicView(runtime, rawBody, (hash) => balConfirmTokenViewLimit.take(hash));
          if (res.status === 'not_found') return balConfirmOpaqueInvalid(c);
          if (res.status === 'rate_limited') return docReqRateLimited(c, res.retryAfterSeconds);
          return c.json(res.view);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/finance/balance-confirm/respond',
      balConfirmEdgeGuard(balConfirmRespondLimit, balConfirmTokenRespondLimit),
      balConfirmRespondConcurrencyGuard,
      docReqBodyLimit(8192, 'Nội dung phản hồi vượt quá giới hạn 8 KB'),
      async (c) => {
        try {
          const headerToken = c.req.header(BALANCE_CONFIRM_TOKEN_HEADER)?.trim() ?? '';
          if (!BALANCE_CONFIRMATION_TOKEN_PATTERN.test(headerToken)) {
            return balConfirmOpaqueInvalid(c);
          }
          const rawBody = await c.req.json().catch(() => null);
          const res = await balanceConfirmationPublicRespond(
            runtime,
            headerToken,
            rawBody,
            // Token bucket was already charged in balConfirmEdgeGuard before concurrency/body parsing.
            () => ({ allowed: true, retryAfterSeconds: 0 }),
          );
          if (res.status === 'not_found') return balConfirmOpaqueInvalid(c);
          if (res.status === 'rate_limited') return docReqRateLimited(c, res.retryAfterSeconds);
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  // Orgless public eSign link endpoints (#3324, docs/plan/esign.md): credentials stay out of query strings,
  // every answer sets Referrer-Policy: no-referrer and Cache-Control: no-store, disabled/expired/waiting states
  // return one opaque 404, and rate/concurrency caps apply without any CAPTCHA gate (#203).
  if (runtime.installed('sign')) {
    const signBilling: SignBilling = deps.billing ?? { entitlements: async () => ['full'] };
    const signViewLimit = deps.signLimits?.views ?? new RateLimiter({ perMinute: SIGN_VIEWS_PER_MINUTE });
    const signTokenViewLimit = deps.signLimits?.tokenViews ?? new RateLimiter({ perMinute: SIGN_TOKEN_VIEWS_PER_MINUTE });
    const signPdfLimit = deps.signLimits?.pdfs ?? new RateLimiter({ perMinute: SIGN_PDFS_PER_MINUTE });
    const signTokenPdfLimit = deps.signLimits?.tokenPdfs ?? new RateLimiter({ perMinute: SIGN_TOKEN_PDFS_PER_MINUTE });
    // Cap combined in-process buffered PDF memory at SIGN_PDF_READS_MAX (8 slots * 25 MiB = 200 MiB) while
    // limiting public PDF/QR routes to half (4 slots, max 2 per IP / IPv6 /64) so anonymous slow readers
    // never starve the remaining 4 slots reserved for authenticated /api/v1/sign/* downloads (#4682).
    const publicPdfSlots = Math.max(2, Math.floor(SIGN_PDF_READS_MAX / 2));
    const V1_FAIR_SHARE_PER_ORG = 2;
    const V1_CROSS_TENANT_HEADROOM = 2;
    let processPdfInUse = 0;
    const v1PdfByOrg = new Map<string, number>();
    const reservedOtherV1Headroom = (): number => {
      let maxOrg = 0;
      let totalV1 = 0;
      for (const n of v1PdfByOrg.values()) {
        totalV1 += n;
        if (n > maxOrg) maxOrg = n;
      }
      if (maxOrg <= V1_FAIR_SHARE_PER_ORG) return 0;
      const otherOrgsV1 = totalV1 - maxOrg;
      return Math.max(0, V1_CROSS_TENANT_HEADROOM - otherOrgsV1);
    };
    const signProcessPdfPool = new ConcurrencyLimiter({ total: SIGN_PDF_READS_MAX, perKey: SIGN_PDF_READS_MAX });
    const signPdfReads = deps.signLimits?.pdfReads ?? new ConcurrencyLimiter({ total: publicPdfSlots, perKey: publicPdfSlots });
    const signPublicPdfPool = new ConcurrencyLimiter({ total: publicPdfSlots, perKey: publicPdfSlots });
    const signPublicPdfPerIp = new ConcurrencyLimiter({ total: publicPdfSlots, perKey: 2 });
    const usePublicSignPdfPool = !deps.signLimits?.pdfReads;
    const useApiV1PdfPool = !deps.signApiV1Limits?.pdfReads;
    const tryAcquirePublicSignPdfSlot = (
      c: Context,
      routeKey: 'sign-pdf' | 'sign-deposit-qr',
    ): (() => void) | null => {
      const releaseLimiter = signPdfReads.tryAcquire(routeKey);
      if (!releaseLimiter) return null;
      if (!usePublicSignPdfPool) return releaseLimiter;
      const releaseIp = signPublicPdfPerIp.tryAcquire(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!releaseIp) {
        releaseLimiter();
        return null;
      }
      const releasePublicPool = signPublicPdfPool.tryAcquire('public-pdf-pool');
      if (!releasePublicPool) {
        releaseIp();
        releaseLimiter();
        return null;
      }
      const reservedHeadroom = reservedOtherV1Headroom();
      if (reservedHeadroom > 0 && processPdfInUse >= SIGN_PDF_READS_MAX - reservedHeadroom) {
        releasePublicPool();
        releaseIp();
        releaseLimiter();
        return null;
      }
      const releaseProcessPool = signProcessPdfPool.tryAcquire('pdf-pool');
      if (!releaseProcessPool) {
        releasePublicPool();
        releaseIp();
        releaseLimiter();
        return null;
      }
      processPdfInUse += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        processPdfInUse -= 1;
        releaseProcessPool();
        releasePublicPool();
        releaseIp();
        releaseLimiter();
      };
    };
    const signOtpReqLimit = deps.signLimits?.otpRequest ?? new RateLimiter({ perMinute: SIGN_OTP_REQUESTS_PER_MINUTE });
    const signTokenOtpReqLimit = deps.signLimits?.tokenOtpRequest ?? new RateLimiter({ perMinute: SIGN_TOKEN_OTP_REQUESTS_PER_MINUTE });
    const signOtpVerifyLimit = deps.signLimits?.otpVerify ?? new RateLimiter({ perMinute: SIGN_OTP_VERIFIES_PER_MINUTE });
    const signTokenOtpVerifyLimit = deps.signLimits?.tokenOtpVerify ?? new RateLimiter({ perMinute: SIGN_TOKEN_OTP_VERIFIES_PER_MINUTE });
    const signPasscodeVerifyLimit = new RateLimiter({ perMinute: SIGN_PASSCODE_VERIFIES_PER_MINUTE });
    const signTokenPasscodeVerifyLimit = new RateLimiter({ perMinute: SIGN_TOKEN_PASSCODE_VERIFIES_PER_MINUTE });
    const signSubmitLimit = deps.signLimits?.submit ?? new RateLimiter({ perMinute: SIGN_SUBMITS_PER_MINUTE });
    const signTokenSubmitLimit = deps.signLimits?.tokenSubmit ?? new RateLimiter({ perMinute: SIGN_TOKEN_SUBMITS_PER_MINUTE });
    const signDelegateLimit = deps.signLimits?.delegate ?? new RateLimiter({ perMinute: SIGN_DELEGATES_PER_MINUTE });
    const signTokenDelegateLimit = deps.signLimits?.tokenDelegate ?? new RateLimiter({ perMinute: SIGN_TOKEN_DELEGATES_PER_MINUTE });
    const signCommentLimit = deps.signLimits?.comment ?? new RateLimiter({ perMinute: SIGN_COMMENTS_PER_MINUTE });
    const signTokenCommentLimit = deps.signLimits?.tokenComment ?? new RateLimiter({ perMinute: SIGN_TOKEN_COMMENTS_PER_MINUTE });
    const signEngagementLimit = deps.signLimits?.engagement ?? new RateLimiter({ perMinute: SIGN_ENGAGEMENT_PER_MINUTE });
    const signTokenEngagementLimit = deps.signLimits?.tokenEngagement ?? new RateLimiter({ perMinute: SIGN_TOKEN_ENGAGEMENT_PER_MINUTE });
    const signChangeRequestLimit = deps.signLimits?.changeRequest ?? new RateLimiter({ perMinute: SIGN_CHANGE_REQUESTS_PER_MINUTE });
    const signTokenChangeRequestLimit = deps.signLimits?.tokenChangeRequest ?? new RateLimiter({ perMinute: SIGN_TOKEN_CHANGE_REQUESTS_PER_MINUTE });
    const signAttachmentLimit = deps.signLimits?.attachment ?? new RateLimiter({ perMinute: SIGN_ATTACHMENTS_PER_MINUTE });
    const signTokenAttachmentLimit = deps.signLimits?.tokenAttachment ?? new RateLimiter({ perMinute: SIGN_TOKEN_ATTACHMENTS_PER_MINUTE });
    const signAttachmentUploads = deps.signLimits?.attachmentUploads ?? new ConcurrencyLimiter({ total: SIGN_ATTACHMENT_UPLOADS_MAX, perKey: SIGN_ATTACHMENT_UPLOADS_MAX });
    const signDepositQrLimit = deps.signLimits?.depositQr ?? new RateLimiter({ perMinute: SIGN_DEPOSIT_QR_PER_MINUTE });
    const signTokenDepositQrLimit = deps.signLimits?.tokenDepositQr ?? new RateLimiter({ perMinute: SIGN_TOKEN_DEPOSIT_QR_PER_MINUTE });
    const signDepositNoticeLimit = deps.signLimits?.depositNotice ?? new RateLimiter({ perMinute: SIGN_DEPOSIT_NOTICE_PER_MINUTE });
    const signTokenDepositNoticeLimit = deps.signLimits?.tokenDepositNotice ?? new RateLimiter({ perMinute: SIGN_TOKEN_DEPOSIT_NOTICE_PER_MINUTE });
    const signDepositNoticeUploads = deps.signLimits?.depositNoticeUploads ?? new ConcurrencyLimiter({ total: SIGN_DEPOSIT_NOTICE_UPLOADS_MAX, perKey: SIGN_DEPOSIT_NOTICE_UPLOADS_MAX });
    const signVerifyLimit = deps.signLimits?.verify ?? new RateLimiter({ perMinute: SIGN_VERIFY_PER_MINUTE });

    const setSignSecurityHeaders = (c: Context) => {
      c.header('referrer-policy', 'no-referrer');
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
    };

    const signBodyLimit = (maxSize: number) =>
      bodyLimit({
        maxSize,
        onError: (c) => {
          setSignSecurityHeaders(c);
          return c.text('Payload Too Large', 413);
        },
      });

    const signEdgeGuard = (ipLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      setSignSecurityHeaders(c);
      if (c.req.query('token') !== undefined) {
        return c.json({ code: 'SIGN_QUERY_TOKEN_FORBIDDEN', message: 'Signing tokens must be submitted in the request body' }, 400);
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      await next();
    };

    const signRateLimited = (c: Context, retryAfterSeconds: number) => {
      c.header('retry-after', String(retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds }, 429);
    };

    const signOpaqueNotFound = (c: Context) => c.json({ code: 'NOT_FOUND', message: 'Not found' }, 404);
    const signMeta = (c: Context) => ({ ip: clientIp(c, config.TRUSTED_PROXY_HOPS), userAgent: c.req.header('user-agent') ?? null });

    app.post('/api/sign/view', signEdgeGuard(signViewLimit), signBodyLimit(2048), async (c) => {
      try {
        const res = await runSignView(runtime, signBilling, await c.req.json().catch(() => null), signMeta(c), (hash) => signTokenViewLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        return c.json(res.view);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/pdf', signEdgeGuard(signPdfLimit), signBodyLimit(2048), async (c) => {
      try {
        const lookup = await resolvePublicPdf(runtime, signBilling, await c.req.json().catch(() => null), (hash) => signTokenPdfLimit.take(hash));
        if (lookup.status === 'not_found') return signOpaqueNotFound(c);
        if (lookup.status === 'rate_limited') return signRateLimited(c, lookup.retryAfterSeconds);
        if (lookup.status === 'passcode_required') {
          return c.json({ code: 'PASSCODE_REQUIRED', message: 'Passcode verification is required before viewing document' }, 403);
        }
        if (lookup.status === 'otp_required') {
          return c.json({ code: 'OTP_REQUIRED', message: 'Email OTP verification is required before viewing document' }, 403);
        }
        if (lookup.status === 'preparing') {
          return c.json({ code: 'SIGN_DOCUMENT_PREPARING', message: 'Document is still preparing; retry shortly' }, 409);
        }
        if (lookup.status === 'prepare_failed') {
          return c.json({ code: 'SIGN_INSPECT_FAILED', message: 'Document preparation failed' }, 409);
        }
        const release = tryAcquirePublicSignPdfSlot(c, 'sign-pdf');
        if (!release) {
          c.header('retry-after', '2');
          return c.json({ code: 'SIGN_PDF_BUSY', message: 'Máy chủ đang bận, hãy thử lại sau vài giây' }, 503);
        }
        let passedToStream = false;
        try {
          const bytes = await readPublicPdfBytes(store, lookup.source);
          const stream = releaseOnResponseClose(bytes, release, c, PUBLIC_PDF_STREAM_LEASE_MS);
          passedToStream = true;
          return new Response(stream, {
            headers: {
              'content-type': 'application/pdf',
              'content-length': String(bytes.byteLength),
              'content-disposition': 'inline; filename="document.pdf"',
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-content-type-options': 'nosniff',
              'content-security-policy': "default-src 'none'; sandbox",
            },
          });
        } finally {
          if (!passedToStream) release();
        }
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/otp/request', signEdgeGuard(signOtpReqLimit), signBodyLimit(2048), async (c) => {
      try {
        const res = await runSignOtpRequest(runtime, signBilling, await c.req.json().catch(() => null), (hash) => signTokenOtpReqLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/otp/verify', signEdgeGuard(signOtpVerifyLimit), signBodyLimit(2048), async (c) => {
      try {
        const res = await runSignOtpVerify(runtime, signBilling, await c.req.json().catch(() => null), signMeta(c), (hash) => signTokenOtpVerifyLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        if (res.result.ok) return c.json(res.result, 200);
        if (res.result.locked) return c.json(res.result, 423);
        return c.json(res.result, 401);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/passcode-verify', signEdgeGuard(signPasscodeVerifyLimit), signBodyLimit(2048), async (c) => {
      try {
        const res = await runSignPasscodeVerify(
          runtime,
          signBilling,
          await c.req.json().catch(() => null),
          signMeta(c),
          (hash) => signTokenPasscodeVerifyLimit.take(hash),
        );
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        if (res.result.verified) return c.json(res.result, 200);
        if (res.result.locked) return c.json(res.result, 423);
        return c.json(res.result, 401);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/submit', signEdgeGuard(signSubmitLimit), signBodyLimit(4 * 1024 * 1024), async (c) => {
      try {
        const res = await runSignSubmit(runtime, signBilling, await c.req.json().catch(() => null), signMeta(c), (hash) => signTokenSubmitLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'already_used') return c.json({ code: 'SIGN_ALREADY_SUBMITTED', message: 'This signing link has already been used' }, 409);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/decline', signEdgeGuard(signSubmitLimit), signBodyLimit(8 * 1024), async (c) => {
      try {
        const res = await runSignDecline(runtime, signBilling, await c.req.json().catch(() => null), signMeta(c), (hash) => signTokenSubmitLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'already_used') return c.json({ code: 'SIGN_ALREADY_SUBMITTED', message: 'This signing link has already been used' }, 409);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/delegate', signEdgeGuard(signDelegateLimit), signBodyLimit(4096), async (c) => {
      try {
        const res = await runSignDelegate(runtime, signBilling, await c.req.json().catch(() => null), signMeta(c), (hash) => signTokenDelegateLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'already_used') return c.json({ code: 'SIGN_ALREADY_SUBMITTED', message: 'This signing link has already been used' }, 409);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/comment', signEdgeGuard(signCommentLimit), signBodyLimit(16 * 1024), async (c) => {
      try {
        const res = await runSignComment(runtime, signBilling, await c.req.json().catch(() => null), signMeta(c), (hash) => signTokenCommentLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'already_used') return c.json({ code: 'SIGN_ALREADY_SUBMITTED', message: 'This signing link has already been used' }, 409);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/public/sign/engagement', signEdgeGuard(signEngagementLimit), signBodyLimit(2048), async (c) => {
      try {
        const res = await runSignPageEngagement(
          runtime,
          signBilling,
          await c.req.json().catch(() => null),
          (hash) => signTokenEngagementLimit.take(hash),
        );
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        return c.body(null, 204);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/public/sign/change-request', signEdgeGuard(signChangeRequestLimit), signBodyLimit(8 * 1024), async (c) => {
      try {
        const res = await runSignChangeRequest(
          runtime,
          signBilling,
          await c.req.json().catch(() => null),
          (hash) => signTokenChangeRequestLimit.take(hash),
        );
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'limit_reached') {
          return c.json(
            {
              code: 'SIGN_CHANGE_REQUEST_LIMIT_REACHED',
              message: 'Maximum open change requests reached for this signer',
            },
            429,
          );
        }
        if (res.status === 'validation_error') {
          return c.json({ code: 'VALIDATION', message: res.message }, 422);
        }
        return c.json(res.result, 201);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/attachment', signEdgeGuard(signAttachmentLimit), signBodyLimit(SIGN_ATTACHMENT_MAX_BYTES + 4 * 1024 * 1024), async (c) => {
      const release = signAttachmentUploads.tryAcquire('sign-attachment');
      if (!release) {
        c.header('retry-after', '2');
        return c.json({ code: 'SIGN_ATTACHMENT_BUSY', message: 'Máy chủ đang xử lý nhiều tệp đính kèm, hãy thử lại sau vài giây' }, 503);
      }
      try {
        const ct = (c.req.header('content-type') ?? '').toLowerCase();
        let token: unknown = null;
        let fieldId: unknown = null;
        let filename: unknown = null;
        let bytes: Uint8Array | null = null;
        let oversize = false;
        let invalidEncoding = false;
        if (ct.includes('multipart/form-data')) {
          const form = await c.req.parseBody().catch(() => null);
          if (!form) return signOpaqueNotFound(c);
          token = form.token;
          fieldId = form.fieldId;
          const file = form.file;
          if (file instanceof File) {
            filename = file.name;
            if (file.size > SIGN_ATTACHMENT_MAX_BYTES) {
              oversize = true;
            } else {
              bytes = new Uint8Array(await file.arrayBuffer());
            }
          }
        } else {
          const json = await c.req.json().catch(() => null);
          if (!json || typeof json !== 'object') return signOpaqueNotFound(c);
          const payload = json as Record<string, unknown>;
          token = payload.token;
          fieldId = payload.fieldId;
          filename = payload.filename;
          if (typeof payload.contentBase64 === 'string') {
            const cleanBase64 = payload.contentBase64.replace(/\s+/g, '');
            const maxBase64Chars = Math.ceil((SIGN_ATTACHMENT_MAX_BYTES * 4) / 3) + 16;
            if (cleanBase64.length > maxBase64Chars) {
              oversize = true;
            } else if (cleanBase64.length > 0) {
              if (cleanBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanBase64)) {
                invalidEncoding = true;
              } else {
                bytes = new Uint8Array(Buffer.from(cleanBase64, 'base64'));
              }
            }
          }
        }
        const res = await runSignAttachmentUpload(
          runtime,
          store,
          signBilling,
          { token, fieldId, filename, bytes, oversize, invalidEncoding },
          signMeta(c),
          (hash) => signTokenAttachmentLimit.take(hash),
        );
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'already_used') return c.json({ code: 'SIGN_ALREADY_SUBMITTED', message: 'This signing link has already been used' }, 409);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      } finally {
        release();
      }
    });

    app.post('/api/sign/verify', signEdgeGuard(signVerifyLimit), signBodyLimit(2048), async (c) => {
      try {
        const verified = await runSignVerify(runtime, signBilling, await c.req.json().catch(() => null));
        return verified ? c.json(verified) : signOpaqueNotFound(c);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/deposit-qr', signEdgeGuard(signDepositQrLimit), signBodyLimit(2048), async (c) => {
      try {
        const lookup = await resolvePublicDepositQr(
          runtime,
          signBilling,
          await c.req.json().catch(() => null),
          (hash) => signTokenDepositQrLimit.take(hash),
        );
        if (lookup.status === 'not_found') return signOpaqueNotFound(c);
        if (lookup.status === 'rate_limited') return signRateLimited(c, lookup.retryAfterSeconds);
        if (lookup.status === 'passcode_required') {
          return c.json({ code: 'PASSCODE_REQUIRED', message: 'Passcode verification is required before viewing deposit QR' }, 403);
        }
        if (lookup.status === 'otp_required') {
          return c.json({ code: 'OTP_REQUIRED', message: 'Email OTP verification is required before viewing deposit QR' }, 403);
        }
        const release = tryAcquirePublicSignPdfSlot(c, 'sign-deposit-qr');
        if (!release) {
          c.header('retry-after', '2');
          return c.json({ code: 'SIGN_PDF_BUSY', message: 'Máy chủ đang bận, hãy thử lại sau vài giây' }, 503);
        }
        let passedToStream = false;
        try {
          const bytes = await readPublicDepositQrBytes(store, lookup.source);
          if (!bytes) return signOpaqueNotFound(c);
          const stream = releaseOnResponseClose(bytes, release, c, PUBLIC_PDF_STREAM_LEASE_MS);
          passedToStream = true;
          return new Response(stream, {
            headers: {
              'content-type': 'image/png',
              'content-length': String(bytes.byteLength),
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-content-type-options': 'nosniff',
              'content-security-policy': "default-src 'none'; sandbox",
            },
          });
        } finally {
          if (!passedToStream) release();
        }
      } catch (error) {
        return problem(c, error);
      }
    });

    const signDepositNoticeSlot: MiddlewareHandler = async (c, next) => {
      const release = signDepositNoticeUploads.tryAcquire('sign-deposit-notice');
      if (!release) {
        c.header('retry-after', '2');
        return c.json({ code: 'SIGN_ATTACHMENT_BUSY', message: 'Máy chủ đang xử lý nhiều yêu cầu, hãy thử lại sau vài giây' }, 503);
      }
      try {
        await next();
      } finally {
        release();
      }
    };

    app.post('/api/sign/deposit-notice', signEdgeGuard(signDepositNoticeLimit), signDepositNoticeSlot, signBodyLimit(SIGN_DEPOSIT_PROOF_MAX_BYTES + 1024 * 1024), async (c) => {
      try {
        const ct = (c.req.header('content-type') ?? '').toLowerCase();
        let token: unknown = null;
        let note: unknown = null;
        let filename: unknown = null;
        let bytes: Uint8Array | null = null;
        let oversize = false;
        let invalidEncoding = false;
        let emptyFile = false;
        if (ct.includes('multipart/form-data')) {
          const form = await c.req.parseBody().catch(() => null);
          if (!form) return signOpaqueNotFound(c);
          token = form.token;
          note = form.note ?? null;
          const file = form.file;
          if (file instanceof File) {
            filename = file.name;
            if (file.size === 0) {
              emptyFile = true;
            } else if (file.size > SIGN_DEPOSIT_PROOF_MAX_BYTES) {
              oversize = true;
            } else {
              bytes = new Uint8Array(await file.arrayBuffer());
            }
          } else if (file !== undefined && file !== null && file !== '') {
            invalidEncoding = true;
          }
        } else {
          const json = await c.req.json().catch(() => null);
          if (!json || typeof json !== 'object') return signOpaqueNotFound(c);
          const payload = json as Record<string, unknown>;
          token = payload.token;
          note = payload.note ?? null;
          filename = payload.filename;
          if (typeof payload.contentBase64 === 'string') {
            const cleanBase64 = payload.contentBase64.replace(/\s+/g, '');
            const maxBase64Chars = Math.ceil((SIGN_DEPOSIT_PROOF_MAX_BYTES * 4) / 3) + 16;
            if (cleanBase64.length === 0) {
              emptyFile = true;
            } else if (cleanBase64.length > maxBase64Chars) {
              oversize = true;
            } else if (cleanBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanBase64)) {
              invalidEncoding = true;
            } else {
              bytes = new Uint8Array(Buffer.from(cleanBase64, 'base64'));
            }
          } else if (payload.contentBase64 !== undefined && payload.contentBase64 !== null) {
            invalidEncoding = true;
          }
        }
        const res = await runSignDepositNotice(
          runtime,
          store,
          signBilling,
          { token, note, filename, bytes, oversize, invalidEncoding, emptyFile },
          signMeta(c),
          (hash) => signTokenDepositNoticeLimit.take(hash),
        );
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    const signDirectViewLimit = deps.signDirectLimits?.views ?? new RateLimiter({ perMinute: SIGN_DIRECT_VIEWS_PER_MINUTE });
    const signDirectTokenViewLimit = deps.signDirectLimits?.tokenViews ?? new RateLimiter({ perMinute: SIGN_DIRECT_TOKEN_VIEWS_PER_MINUTE });
    const signDirectPdfLimit = deps.signDirectLimits?.pdfs ?? new RateLimiter({ perMinute: SIGN_DIRECT_PDFS_PER_MINUTE });
    const signDirectTokenPdfLimit = deps.signDirectLimits?.tokenPdfs ?? new RateLimiter({ perMinute: SIGN_DIRECT_TOKEN_PDFS_PER_MINUTE });
    const signDirectOtpReqLimit = deps.signDirectLimits?.otpRequest ?? new RateLimiter({ perMinute: SIGN_DIRECT_OTP_REQUESTS_PER_MINUTE });
    const signDirectTokenOtpReqLimit = deps.signDirectLimits?.tokenOtpRequest ?? new RateLimiter({ perMinute: SIGN_DIRECT_TOKEN_OTP_REQUESTS_PER_MINUTE });
    const signDirectEmailOtpReqLimit = deps.signDirectLimits?.emailOtpRequest ?? new RateLimiter({ perMinute: SIGN_DIRECT_EMAIL_OTP_REQUESTS_PER_MINUTE });
    const signDirectOtpVerifyLimit = deps.signDirectLimits?.otpVerify ?? new RateLimiter({ perMinute: SIGN_DIRECT_OTP_VERIFIES_PER_MINUTE });
    const signDirectTokenOtpVerifyLimit = deps.signDirectLimits?.tokenOtpVerify ?? new RateLimiter({ perMinute: SIGN_DIRECT_TOKEN_OTP_VERIFIES_PER_MINUTE });
    const signDirectStartLimit = deps.signDirectLimits?.start ?? new RateLimiter({ perMinute: SIGN_DIRECT_STARTS_PER_MINUTE });
    const signDirectTokenStartLimit = deps.signDirectLimits?.tokenStart ?? new RateLimiter({ perMinute: SIGN_DIRECT_TOKEN_STARTS_PER_MINUTE });

    app.post('/api/sign/direct/view', signEdgeGuard(signDirectViewLimit), signBodyLimit(2048), async (c) => {
      try {
        const res = await runSignDirectView(runtime, signBilling, await c.req.json().catch(() => null), (hash) => signDirectTokenViewLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        return c.json(res.view);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/direct/pdf', signEdgeGuard(signDirectPdfLimit), signBodyLimit(2048), async (c) => {
      try {
        const lookup = await resolvePublicDirectPdf(runtime, signBilling, await c.req.json().catch(() => null), (hash) => signDirectTokenPdfLimit.take(hash));
        if (lookup.status === 'not_found') return signOpaqueNotFound(c);
        if (lookup.status === 'rate_limited') return signRateLimited(c, lookup.retryAfterSeconds);
        if (lookup.status === 'passcode_required') {
          return c.json({ code: 'PASSCODE_REQUIRED', message: 'Passcode verification is required before viewing document' }, 403);
        }
        if (lookup.status === 'otp_required') {
          return c.json({ code: 'OTP_REQUIRED', message: 'Email OTP verification is required before viewing document' }, 403);
        }
        if (lookup.status === 'preparing') {
          return c.json({ code: 'SIGN_DOCUMENT_PREPARING', message: 'Document is still preparing; retry shortly' }, 409);
        }
        if (lookup.status === 'prepare_failed') {
          return c.json({ code: 'SIGN_INSPECT_FAILED', message: 'Document preparation failed' }, 409);
        }
        const release = tryAcquirePublicSignPdfSlot(c, 'sign-pdf');
        if (!release) {
          c.header('retry-after', '2');
          return c.json({ code: 'SIGN_PDF_BUSY', message: 'Máy chủ đang bận, hãy thử lại sau vài giây' }, 503);
        }
        let passedToStream = false;
        try {
          const bytes = await readPublicPdfBytes(store, lookup.source);
          const stream = releaseOnResponseClose(bytes, release, c, PUBLIC_PDF_STREAM_LEASE_MS);
          passedToStream = true;
          return new Response(stream, {
            headers: {
              'content-type': 'application/pdf',
              'content-length': String(bytes.byteLength),
              'content-disposition': 'inline; filename="document.pdf"',
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-content-type-options': 'nosniff',
              'content-security-policy': "default-src 'none'; sandbox",
            },
          });
        } finally {
          if (!passedToStream) release();
        }
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/direct/otp/request', signEdgeGuard(signDirectOtpReqLimit), signBodyLimit(2048), async (c) => {
      try {
        const res = await runSignDirectOtpRequest(
          runtime,
          signBilling,
          await c.req.json().catch(() => null),
          (hash) => signDirectTokenOtpReqLimit.take(hash),
          (bucket) => signDirectEmailOtpReqLimit.take(bucket),
        );
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/direct/otp/verify', signEdgeGuard(signDirectOtpVerifyLimit), signBodyLimit(2048), async (c) => {
      try {
        const res = await runSignDirectOtpVerify(runtime, signBilling, await c.req.json().catch(() => null), (hash) => signDirectTokenOtpVerifyLimit.take(hash));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        if (res.result.ok) return c.json(res.result, 200);
        if (res.result.locked) return c.json(res.result, 423);
        return c.json(res.result, 401);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/direct/start', signEdgeGuard(signDirectStartLimit), signBodyLimit(64 * 1024), async (c) => {
      try {
        const res = await runSignDirectStart(
          runtime,
          signBilling,
          await c.req.json().catch(() => null),
          signMeta(c),
          (hash) => signDirectTokenStartLimit.take(hash),
          deps.store,
        );
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    const signPublicHubListLimit = deps.signPublicHubLimits?.lists ?? new RateLimiter({ perMinute: SIGN_PUBLIC_HUB_LISTS_PER_MINUTE });
    const signPublicHubActionLimit = deps.signPublicHubLimits?.actions ?? new RateLimiter({ perMinute: SIGN_PUBLIC_HUB_ACTIONS_PER_MINUTE });
    const signPublicHubTemplateLimit = deps.signPublicHubLimits?.templateActions ?? new RateLimiter({ perMinute: SIGN_PUBLIC_HUB_TEMPLATE_ACTIONS_PER_MINUTE });
    const signPublicHubEmailOtpLimit = deps.signPublicHubLimits?.emailOtpRequest ?? new RateLimiter({ perMinute: SIGN_PUBLIC_HUB_EMAIL_OTP_REQUESTS_PER_MINUTE });

    app.get('/api/sign/public-hub/:orgSlug', signEdgeGuard(signPublicHubListLimit), async (c) => {
      try {
        const res = await runSignPublicHubList(runtime, signBilling, c.req.param('orgSlug'));
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        return c.json(res.hub);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/sign/public-hub/:orgSlug', signEdgeGuard(signPublicHubActionLimit), signBodyLimit(64 * 1024), async (c) => {
      try {
        const orgSlug = c.req.param('orgSlug');
        const rawBody = await c.req.json().catch(() => null);
        if (rawBody && typeof rawBody === 'object' && (rawBody as Record<string, unknown>).action === 'pdf') {
          const lookup = await resolvePublicHubPdf(runtime, signBilling, orgSlug, rawBody, (bucket) => signPublicHubTemplateLimit.take(bucket), signMeta(c));
          if (lookup.status === 'not_found') return signOpaqueNotFound(c);
          if (lookup.status === 'rate_limited') return signRateLimited(c, lookup.retryAfterSeconds);
          if (lookup.status === 'passcode_required') {
            return c.json({ code: 'PASSCODE_REQUIRED', message: 'Passcode verification is required before viewing document' }, 403);
          }
          if (lookup.status === 'otp_required') {
            return c.json({ code: 'OTP_REQUIRED', message: 'Email OTP verification is required before viewing document' }, 403);
          }
          if (lookup.status === 'preparing') {
            return c.json({ code: 'SIGN_DOCUMENT_PREPARING', message: 'Document is still preparing; retry shortly' }, 409);
          }
          if (lookup.status === 'prepare_failed') {
            return c.json({ code: 'SIGN_INSPECT_FAILED', message: 'Document preparation failed' }, 409);
          }
          const release = tryAcquirePublicSignPdfSlot(c, 'sign-pdf');
          if (!release) {
            c.header('retry-after', '2');
            return c.json({ code: 'SIGN_PDF_BUSY', message: 'Máy chủ đang bận, hãy thử lại sau vài giây' }, 503);
          }
          let passedToStream = false;
          try {
            const bytes = await readPublicPdfBytes(store, lookup.source);
            const stream = releaseOnResponseClose(bytes, release, c, PUBLIC_PDF_STREAM_LEASE_MS);
            passedToStream = true;
            return new Response(stream, {
              headers: {
                'content-type': 'application/pdf',
                'content-length': String(bytes.byteLength),
                'content-disposition': 'inline; filename="document.pdf"',
                'cache-control': 'no-store',
                'referrer-policy': 'no-referrer',
                'x-content-type-options': 'nosniff',
                'content-security-policy': "default-src 'none'; sandbox",
              },
            });
          } finally {
            if (!passedToStream) release();
          }
        }

        const res = await runSignPublicHubAction(runtime, signBilling, orgSlug, rawBody, signMeta(c), {
          limitTemplate: (bucket) => signPublicHubTemplateLimit.take(bucket),
          limitEmail: (bucket) => signPublicHubEmailOtpLimit.take(bucket),
        });
        if (res.status === 'not_found') return signOpaqueNotFound(c);
        if (res.status === 'rate_limited') return signRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        if (res.status === 'otp_verify_result') {
          if (res.result.ok) return c.json(res.result, 200);
          if (res.result.locked) return c.json(res.result, 423);
          return c.json(res.result, 401);
        }
        return c.json(res.data);
      } catch (error) {
        return problem(c, error);
      }
    });

    // Scoped external REST API (/api/v1/sign/*, #4441, eSign Slice 5c):
    // Bearer ludy_sk_... API key hashed via SHA-256, org_app_on + entitlement opaque 404,
    // sign:read vs sign:draft scope checks, per-IP + per-key rate limits, Cache-Control: no-store,
    // strict exclusion of hr_contract and meeting_minutes envelopes, and draft-only template creation.
    const signApiV1IpLimit = deps.signApiV1Limits?.ip ?? new RateLimiter({ perMinute: SIGN_API_V1_IP_PER_MINUTE });
    const signApiV1KeyReadLimit = deps.signApiV1Limits?.keyRead ?? new RateLimiter({ perMinute: SIGN_API_V1_KEY_READ_PER_MINUTE });
    const signApiV1KeyDraftLimit = deps.signApiV1Limits?.keyDraft ?? new RateLimiter({ perMinute: SIGN_API_V1_KEY_DRAFT_PER_MINUTE });
    const signApiV1KeySendLimit = deps.signApiV1Limits?.keySend ?? new RateLimiter({ perMinute: SIGN_API_V1_KEY_SEND_PER_MINUTE });
    const signApiV1PdfReads = deps.signApiV1Limits?.pdfReads ?? new ConcurrencyLimiter({ total: SIGN_PDF_READS_MAX });
    const tryAcquireApiV1SignPdfSlot = (orgId: string): (() => void) | null => {
      const releaseLimiter = signApiV1PdfReads.tryAcquire(orgId);
      if (!releaseLimiter) return null;
      if (!useApiV1PdfPool) return releaseLimiter;
      const orgInUse = v1PdfByOrg.get(orgId) ?? 0;
      let otherOrgsV1ForOrg = 0;
      for (const [otherOrgId, n] of v1PdfByOrg.entries()) {
        if (otherOrgId !== orgId) otherOrgsV1ForOrg += n;
      }
      const neededHeadroom = Math.max(0, V1_CROSS_TENANT_HEADROOM - otherOrgsV1ForOrg);
      if (
        orgInUse >= V1_FAIR_SHARE_PER_ORG &&
        neededHeadroom > 0 &&
        processPdfInUse >= SIGN_PDF_READS_MAX - neededHeadroom
      ) {
        releaseLimiter();
        return null;
      }
      const releaseProcessPool = signProcessPdfPool.tryAcquire('pdf-pool');
      if (!releaseProcessPool) {
        releaseLimiter();
        return null;
      }
      processPdfInUse += 1;
      v1PdfByOrg.set(orgId, orgInUse + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        processPdfInUse -= 1;
        const remaining = (v1PdfByOrg.get(orgId) ?? 1) - 1;
        if (remaining > 0) v1PdfByOrg.set(orgId, remaining);
        else v1PdfByOrg.delete(orgId);
        releaseProcessPool();
        releaseLimiter();
      };
    };

    const signApiV1Guard: MiddlewareHandler = async (c, next) => {
      setSignSecurityHeaders(c);
      if (
        c.req.query('token') !== undefined ||
        c.req.query('api_key') !== undefined ||
        c.req.query('apiKey') !== undefined ||
        c.req.query('access_token') !== undefined ||
        c.req.query('key') !== undefined
      ) {
        return c.json({ code: 'SIGN_QUERY_TOKEN_FORBIDDEN', message: 'API keys must be sent in the Authorization: Bearer header' }, 400);
      }
      const decision = signApiV1IpLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Too many requests, please retry later', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      await next();
    };

    const replySignApiV1NonOk = (c: Context, res: Exclude<SignApiV1Outcome<unknown>, { status: 'ok' }>) => {
      if (res.status === 'unauthorized') {
        c.header('www-authenticate', 'Bearer');
        return c.json({ code: 'UNAUTHENTICATED', message: 'Invalid or expired API key' }, 401);
      }
      if (res.status === 'not_found') return signOpaqueNotFound(c);
      if (res.status === 'forbidden') {
        return c.json(
          {
            code: res.code ?? 'FORBIDDEN',
            message: res.message ?? `API key requires scope ${res.requiredScope}`,
          },
          403,
        );
      }
      c.header('retry-after', String(res.retryAfterSeconds));
      return c.json(
        { code: 'RATE_LIMITED', message: 'Too many requests, please retry later', retryAfterSeconds: res.retryAfterSeconds },
        429,
      );
    };

    app.get('/api/v1/sign/envelopes', signApiV1Guard, async (c) => {
      try {
        const res = await runSignApiV1EnvelopesList(
          runtime,
          signBilling,
          c.req.header('authorization'),
          { status: c.req.query('status'), limit: c.req.query('limit') },
          (hash) => signApiV1KeyReadLimit.take(hash),
          (hash) => signApiV1KeyReadLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySignApiV1NonOk(c, res);
        return c.json(res.data);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/sign/envelopes/:id', signApiV1Guard, async (c) => {
      try {
        const res = await runSignApiV1EnvelopeGet(
          runtime,
          signBilling,
          c.req.header('authorization'),
          c.req.param('id'),
          (hash) => signApiV1KeyReadLimit.take(hash),
          (hash) => signApiV1KeyReadLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySignApiV1NonOk(c, res);
        return c.json(res.data);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/sign/envelopes/:id/sealed', signApiV1Guard, async (c) => {
      try {
        const lookup = await resolveSignApiV1FileSource(
          runtime,
          signBilling,
          c.req.header('authorization'),
          c.req.param('id'),
          'sealed',
          (hash) => signApiV1KeyReadLimit.take(hash),
          (hash) => signApiV1KeyReadLimit.peek(hash),
        );
        if (lookup.status !== 'ok') return replySignApiV1NonOk(c, lookup);
        const release = tryAcquireApiV1SignPdfSlot(lookup.data.orgId);
        if (!release) {
          c.header('retry-after', '2');
          return c.json({ code: 'SIGN_PDF_BUSY', message: 'Server is busy, please retry shortly' }, 503);
        }
        let passedToStream = false;
        try {
          const bytes = await readSignApiV1ArtifactBytes(store, lookup.data);
          // Hono turns HEAD into GET with null response body without pulling/canceling stream, so only wrap GET (#4682).
          const stream = c.req.method === 'HEAD' ? null : releaseOnResponseClose(bytes, release, c);
          if (stream) passedToStream = true;
          return new Response(stream, {
            headers: {
              'content-type': 'application/pdf',
              'content-length': String(bytes.byteLength),
              'content-disposition': `attachment; filename="sealed-${lookup.data.envelopeId}.pdf"`,
              'x-content-sha256': lookup.data.sha256,
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-content-type-options': 'nosniff',
              'content-security-policy': "default-src 'none'; sandbox",
            },
          });
        } finally {
          if (!passedToStream) release();
        }
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/sign/envelopes/:id/certificate', signApiV1Guard, async (c) => {
      try {
        const lookup = await resolveSignApiV1FileSource(
          runtime,
          signBilling,
          c.req.header('authorization'),
          c.req.param('id'),
          'certificate',
          (hash) => signApiV1KeyReadLimit.take(hash),
          (hash) => signApiV1KeyReadLimit.peek(hash),
        );
        if (lookup.status !== 'ok') return replySignApiV1NonOk(c, lookup);
        const release = tryAcquireApiV1SignPdfSlot(lookup.data.orgId);
        if (!release) {
          c.header('retry-after', '2');
          return c.json({ code: 'SIGN_PDF_BUSY', message: 'Server is busy, please retry shortly' }, 503);
        }
        let passedToStream = false;
        try {
          const bytes = await readSignApiV1ArtifactBytes(store, lookup.data);
          const stream = c.req.method === 'HEAD' ? null : releaseOnResponseClose(bytes, release, c);
          if (stream) passedToStream = true;
          return new Response(stream, {
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'content-length': String(bytes.byteLength),
              'content-disposition': `attachment; filename="certificate-${lookup.data.envelopeId}.json"`,
              'x-content-sha256': lookup.data.sha256,
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-content-type-options': 'nosniff',
              'content-security-policy': "default-src 'none'; sandbox",
            },
          });
        } finally {
          if (!passedToStream) release();
        }
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/sign/templates', signApiV1Guard, async (c) => {
      try {
        const res = await runSignApiV1TemplatesList(
          runtime,
          signBilling,
          c.req.header('authorization'),
          { limit: c.req.query('limit') },
          (hash) => signApiV1KeyReadLimit.take(hash),
          (hash) => signApiV1KeyReadLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySignApiV1NonOk(c, res);
        return c.json(res.data);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/v1/sign/envelopes/from-template', signApiV1Guard, signBodyLimit(32 * 1024), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await runSignApiV1FromTemplate(
          runtime,
          signBilling,
          c.req.header('authorization'),
          rawBody,
          appUrl(config),
          signMeta(c),
          (hash) => signApiV1KeyDraftLimit.take(hash),
          (hash) => signApiV1KeyDraftLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySignApiV1NonOk(c, res);
        return c.json(res.data, 201);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/v1/sign/envelopes/:id/send', signApiV1Guard, signBodyLimit(8 * 1024), async (c) => {
      try {
        const res = await runSignApiV1EnvelopeSend(
          runtime,
          signBilling,
          c.req.header('authorization'),
          c.req.param('id'),
          appUrl(config),
          signMeta(c),
          (hash) => signApiV1KeySendLimit.take(hash),
          (hash) => signApiV1KeySendLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySignApiV1NonOk(c, res);
        return c.json(res.data, 200);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Shared upload caps and concurrency limiters reused by both /api/files and /api/v1/social/media (#409, #432, #13453).
  const socialVideoMaxBytes = Math.min(config.SOCIAL_VIDEO_MAX_BYTES, MAX_SOCIAL_VIDEO_BYTES);
  const large = deps.largeUploads ?? new ConcurrencyLimiter({ total: 2, perKey: 1 });
  const webChatDownloads = new ConcurrencyLimiter({ total: 16, perKey: 4 });
  const directUploads = deps.directUploads ?? new ConcurrencyLimiter({ total: 2 * config.UPLOAD_COMPLETE_CONCURRENCY });
  const mediaStallMs = deps.mediaStallMs ?? BODY_STALL_TIMEOUT_MS;

  // Scoped external Social REST API (/api/v1/social/*, #13453):
  // Mirrors /api/v1/sign/* (#4441): Bearer ludy_sk_... key hashed via SHA-256 against the social API key SQL helpers,
  // org_app_on('social') + billing entitlement opaque 404, scope separation (social:read / social:media /
  // social:draft / social:publish), optional allowed_channel_set_ids scoping, strict 403 refusal on
  // four-eyes/client-approval channels for direct schedule/immediate, per-IP + per-key rate limits,
  // Cache-Control: no-store, idempotent post creation, and streaming video uploads up to SOCIAL_VIDEO_MAX_BYTES.
  const socialApiV1Billing: SignBilling = deps.billing ?? { entitlements: async () => ['full'] };
  if (runtime.installed('social')) {
    const socialApiV1IpLimit = deps.socialApiV1Limits?.ip ?? new RateLimiter({ perMinute: SOCIAL_API_V1_IP_PER_MINUTE });
    const socialApiV1KeyReadLimit = deps.socialApiV1Limits?.keyRead ?? new RateLimiter({ perMinute: SOCIAL_API_V1_KEY_READ_PER_MINUTE });
    const socialApiV1KeyMediaLimit = deps.socialApiV1Limits?.keyMedia ?? new RateLimiter({ perMinute: SOCIAL_API_V1_KEY_MEDIA_PER_MINUTE });
    const socialApiV1KeyWriteLimit = deps.socialApiV1Limits?.keyWrite ?? new RateLimiter({ perMinute: SOCIAL_API_V1_KEY_WRITE_PER_MINUTE });
    const socialApiV1UploadLimitBytes = String(config.ORG_LIMIT_UPLOAD_MB_PER_DAY * 1024 * 1024);
    const socialApiV1MultipartCap = Math.min(socialVideoMaxBytes, MULTIPART_SOCIAL_VIDEO_MAX_BYTES);
    const socialApiV1BufferedMediaBodyLimit = bodyLimit({ maxSize: UPLOAD_BODY_LIMIT });
    const socialApiV1PostBodyLimit = bodyLimit({ maxSize: 256 * 1024 });
    const RAW_SOCIAL_API_VIDEO_CT = /^video\/(?:mp4|quicktime)(?:;|$)/i;
    const RAW_SOCIAL_API_IMAGE_CT = /^image\/(?:jpeg|png)(?:;|$)/i;
    const RAW_SOCIAL_API_OCTET_CT = /^application\/octet-stream(?:;|$)/i;
    const MULTIPART_CT = /^multipart\/form-data(?:;|$)/i;

    const setSocialApiV1SecurityHeaders = (c: Context) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-content-type-options', 'nosniff');
    };

    const socialApiV1Guard: MiddlewareHandler = async (c, next) => {
      setSocialApiV1SecurityHeaders(c);
      if (
        c.req.query('token') !== undefined ||
        c.req.query('api_key') !== undefined ||
        c.req.query('apiKey') !== undefined ||
        c.req.query('access_token') !== undefined ||
        c.req.query('key') !== undefined
      ) {
        return c.json(
          { code: 'SOCIAL_QUERY_TOKEN_FORBIDDEN', message: 'API keys must be sent in the Authorization: Bearer header' },
          400,
        );
      }
      const decision = socialApiV1IpLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          { code: 'RATE_LIMITED', message: 'Too many requests, please retry later', retryAfterSeconds: decision.retryAfterSeconds },
          429,
        );
      }
      await next();
    };

    const replySocialApiV1NonOk = (c: Context, res: Exclude<SocialApiV1Outcome<unknown>, { status: 'ok' }>) => {
      if (res.status === 'unauthorized') {
        c.header('www-authenticate', 'Bearer');
        return c.json({ code: 'UNAUTHENTICATED', message: 'Invalid or expired API key' }, 401);
      }
      if (res.status === 'not_found') {
        return c.json({ code: 'NOT_FOUND', message: 'Not found' }, 404);
      }
      if (res.status === 'forbidden') {
        return c.json(
          {
            code: res.code ?? 'FORBIDDEN',
            message: res.message ?? `API key requires scope ${res.requiredScope ?? 'social:read'}`,
          },
          403,
        );
      }
      c.header('retry-after', String(res.retryAfterSeconds));
      return c.json(
        { code: 'RATE_LIMITED', message: 'Too many requests, please retry later', retryAfterSeconds: res.retryAfterSeconds },
        429,
      );
    };

    const isSocialApiV1VideoStream = (c: Context): boolean => {
      const ct = c.req.header('content-type') ?? '';
      if (RAW_SOCIAL_API_VIDEO_CT.test(ct)) return true;
      if (!RAW_SOCIAL_API_OCTET_CT.test(ct)) return false;
      const len = c.req.header('transfer-encoding') === undefined ? Number(c.req.header('content-length')) : Number.NaN;
      return !Number.isFinite(len) || len > MAX_UPLOAD_BYTES;
    };

    const socialApiV1MediaPreAuth = new WeakMap<Context, SocialApiV1AuthContext>();

    // Mirror /api/files (#432): authenticate the Bearer key, check social:media scope + per-key rate limit,
    // and acquire the concurrency slot BEFORE Hono's bodyLimit reads any chunked request body into RAM.
    const socialApiV1MediaPreAuthSlot: MiddlewareHandler = async (c, next) => {
      try {
        const authRes = await authenticateSocialApiV1Media(
          runtime,
          socialApiV1Billing,
          c.req.header('authorization'),
          (hash) => socialApiV1KeyMediaLimit.take(hash),
          (hash) => socialApiV1KeyMediaLimit.peek(hash),
        );
        if (authRes.status !== 'ok') return replySocialApiV1NonOk(c, authRes);

        const videoStream = isSocialApiV1VideoStream(c);
        const contentLen = c.req.header('transfer-encoding') === undefined ? Number(c.req.header('content-length')) : Number.NaN;
        const slotPool = videoStream || !Number.isFinite(contentLen) || contentLen > MAX_UPLOAD_BYTES + 1024 * 1024 ? large : directUploads;
        const release = slotPool.tryAcquire(`social-api:${authRes.data.keyId}`);
        if (!release) {
          c.header('retry-after', String(UPLOAD_BUSY_RETRY_SECONDS));
          return problem(c, new DomainError('UPLOAD_BUSY', 503, 'Server is busy processing uploads; please retry shortly'));
        }
        socialApiV1MediaPreAuth.set(c, authRes.data);
        try {
          await next();
        } finally {
          release();
        }
      } catch (error) {
        return problem(c, error);
      }
    };

    const socialApiV1MediaBodyLimit: MiddlewareHandler = (c, next) =>
      isSocialApiV1VideoStream(c) ? next() : socialApiV1BufferedMediaBodyLimit(c, next);

    app.get('/api/v1/social/channels', socialApiV1Guard, async (c) => {
      try {
        const res = await runSocialApiV1ChannelsList(
          runtime,
          socialApiV1Billing,
          c.req.header('authorization'),
          (hash) => socialApiV1KeyReadLimit.take(hash),
          (hash) => socialApiV1KeyReadLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySocialApiV1NonOk(c, res);
        return c.json(res.data);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/social/channel-sets', socialApiV1Guard, async (c) => {
      try {
        const res = await runSocialApiV1ChannelSetsList(
          runtime,
          socialApiV1Billing,
          c.req.header('authorization'),
          (hash) => socialApiV1KeyReadLimit.take(hash),
          (hash) => socialApiV1KeyReadLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySocialApiV1NonOk(c, res);
        return c.json(res.data);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/v1/social/media', socialApiV1Guard, socialApiV1MediaPreAuthSlot, socialApiV1MediaBodyLimit, async (c) => {
      try {
        const preAuth = socialApiV1MediaPreAuth.get(c);
        const ct = c.req.header('content-type') ?? '';
        const rawFilename = c.req.query('filename');
        const fallbackFilename =
          typeof rawFilename === 'string' && rawFilename.trim()
            ? rawFilename.trim().slice(0, 255)
            : RAW_SOCIAL_API_VIDEO_CT.test(ct)
              ? 'video.mp4'
              : 'media';

        const videoStream = isSocialApiV1VideoStream(c);
        let bodySource: SocialApiV1MediaBodySource;
        if (videoStream) {
          const hasTransferEncoding = c.req.header('transfer-encoding') !== undefined;
          const rawLength = c.req.header('content-length');
          const declaredLength = !hasTransferEncoding && rawLength && /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : null;
          const rawBody = c.req.raw.body;
          bodySource = {
            kind: 'video_stream',
            filename: fallbackFilename,
            declaredLength,
            hasTransferEncoding,
            source: rawBody ? streamPieces(rawBody as ReadableStream<Uint8Array>, mediaStallMs) : null,
          };
        } else if (MULTIPART_CT.test(ct)) {
          bodySource = {
            kind: 'buffer',
            readBuffer: async () => {
              const body = await c.req.parseBody();
              const file = body.file;
              if (!(file instanceof File)) {
                throw new DomainError('NO_FILE', 400, 'Multipart request must include a file field');
              }
              if (file.size > socialApiV1MultipartCap) {
                throw new DomainError('TOO_LARGE', 413, `${file.name} exceeds ${sizeText(socialApiV1MultipartCap)}`);
              }
              return { filename: file.name || fallbackFilename, bytes: new Uint8Array(await file.arrayBuffer()) };
            },
          };
        } else if (RAW_SOCIAL_API_IMAGE_CT.test(ct) || RAW_SOCIAL_API_OCTET_CT.test(ct)) {
          bodySource = {
            kind: 'buffer',
            readBuffer: async () => ({
              filename: fallbackFilename,
              bytes: new Uint8Array(await c.req.arrayBuffer()),
            }),
          };
        } else {
          bodySource = {
            kind: 'buffer',
            readBuffer: async () => {
              throw new DomainError(
                'UNSUPPORTED_TYPE',
                415,
                'Upload using multipart/form-data or raw video/mp4, video/quicktime, image/jpeg, or image/png',
              );
            },
          };
        }

        const res = await runSocialApiV1MediaUpload(runtime, socialApiV1Billing, store, c.req.header('authorization'), bodySource, {
          socialVideoMaxBytes,
          uploadLimitBytes: socialApiV1UploadLimitBytes,
          billingSnapshot: deps.billingSnapshot,
          preAuth,
          limitKey: (hash) => socialApiV1KeyMediaLimit.take(hash),
          peekLimitKey: (hash) => socialApiV1KeyMediaLimit.peek(hash),
        });
        if (res.status !== 'ok') return replySocialApiV1NonOk(c, res);
        return c.json(res.data, res.data.duplicate ? 200 : 201);
      } catch (error) {
        if (error instanceof DomainError && error.code === 'UPLOAD_BUSY') {
          c.header('retry-after', String(UPLOAD_BUSY_RETRY_SECONDS));
        }
        return problem(c, error);
      }
    });

    app.post('/api/v1/social/posts', socialApiV1Guard, socialApiV1PostBodyLimit, async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await runSocialApiV1PostCreate(
          runtime,
          socialApiV1Billing,
          c.req.header('authorization'),
          c.req.header('idempotency-key'),
          rawBody,
          (hash) => socialApiV1KeyWriteLimit.take(hash),
          (hash) => socialApiV1KeyWriteLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySocialApiV1NonOk(c, res);
        return c.json(res.data, res.replayed ? 200 : 201);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/social/posts/:id', socialApiV1Guard, async (c) => {
      try {
        const res = await runSocialApiV1PostGet(
          runtime,
          socialApiV1Billing,
          c.req.header('authorization'),
          c.req.param('id'),
          (hash) => socialApiV1KeyReadLimit.take(hash),
          (hash) => socialApiV1KeyReadLimit.peek(hash),
        );
        if (res.status !== 'ok') return replySocialApiV1NonOk(c, res);
        return c.json(res.data);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Scoped external transactional Email REST API (/api/v1/email/*, #10368):
  // Bearer ludy_ak_... unified org API key hashed via SHA-256 against ludy_kernel.api_key_authenticate,
  // org_app_on('email') + billing entitlement opaque 404, email:send / email:read scope checks,
  // per-IP (120/min) + per-key (60/min) rate limits, 64 KB body limit, Cache-Control: no-store,
  // Idempotency-Key deduplication, deterministic transactional content linting, and O(1) daily cap.
  const emailApiV1Billing: SignBilling = deps.billing ?? { entitlements: async () => ['full'] };
  if (runtime.installed('email')) {
    const emailApiV1IpLimit = deps.emailApiV1Limits?.ip ?? new RateLimiter({ perMinute: EMAIL_API_V1_IP_PER_MINUTE });
    const emailApiV1KeyLimit = deps.emailApiV1Limits?.key ?? new RateLimiter({ perMinute: EMAIL_API_V1_KEY_PER_MINUTE });

    const emailApiV1IpDecision = new WeakMap<Request, RateLimitDecision>();

    const setEmailApiV1RateLimitHeaders = (c: Context, decision: RateLimitDecision) => {
      if (decision.limit !== undefined) c.header('x-ratelimit-limit', String(decision.limit));
      if (decision.remaining !== undefined) c.header('x-ratelimit-remaining', String(decision.remaining));
      if (decision.resetEpochSeconds !== undefined) c.header('x-ratelimit-reset', String(decision.resetEpochSeconds));
    };

    const applyEmailApiV1KeyLimit = (c: Context, decision: RateLimitDecision): RateLimitDecision => {
      const ipDecision = emailApiV1IpDecision.get(c.req.raw);
      const ipRemaining = ipDecision?.remaining ?? Number.POSITIVE_INFINITY;
      if (!decision.allowed || (decision.remaining !== undefined && decision.remaining <= ipRemaining)) {
        setEmailApiV1RateLimitHeaders(c, decision);
      }
      return decision;
    };

    const takeEmailApiV1KeyLimit = (c: Context) => (hash: string) =>
      applyEmailApiV1KeyLimit(c, emailApiV1KeyLimit.take(hash));

    const peekEmailApiV1KeyLimit = (c: Context) => (hash: string) => {
      const decision = emailApiV1KeyLimit.peek(hash);
      if (!decision.allowed) setEmailApiV1RateLimitHeaders(c, decision);
      return decision;
    };

    const setEmailApiV1SecurityHeaders = (c: Context) => {
      c.header('referrer-policy', 'no-referrer');
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
    };

    const emailApiV1BodyLimit = (maxSize: number) =>
      bodyLimit({
        maxSize,
        onError: (c) => {
          setEmailApiV1SecurityHeaders(c);
          return c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds maximum allowed size' }, 413);
        },
      });

    const emailApiV1Guard: MiddlewareHandler = async (c, next) => {
      setEmailApiV1SecurityHeaders(c);
      if (
        c.req.query('token') !== undefined ||
        c.req.query('api_key') !== undefined ||
        c.req.query('apiKey') !== undefined ||
        c.req.query('access_token') !== undefined ||
        c.req.query('key') !== undefined
      ) {
        return c.json(
          { code: 'EMAIL_QUERY_TOKEN_FORBIDDEN', message: 'API keys must be sent in the Authorization: Bearer header' },
          400,
        );
      }
      const decision = emailApiV1IpLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      setEmailApiV1RateLimitHeaders(c, decision);
      emailApiV1IpDecision.set(c.req.raw, decision);
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          { code: 'RATE_LIMITED', message: 'Too many requests, please retry later', retryAfterSeconds: decision.retryAfterSeconds },
          429,
        );
      }
      await next();
    };

    const replyEmailApiV1NonOk = (c: Context, res: Exclude<EmailApiV1Outcome<unknown>, { status: 'ok' }>) => {
      if (res.status === 'unauthorized') {
        c.header('www-authenticate', 'Bearer');
        return c.json({ code: 'UNAUTHENTICATED', message: 'Invalid or expired API key' }, 401);
      }
      if (res.status === 'not_found') {
        return c.json({ code: 'NOT_FOUND', message: 'Not found' }, 404);
      }
      if (res.status === 'forbidden') {
        return c.json(
          {
            code: res.code ?? 'FORBIDDEN',
            message: res.message ?? `API key requires scope ${res.requiredScope}`,
          },
          403,
        );
      }
      c.header('retry-after', String(res.retryAfterSeconds));
      return c.json(
        {
          code: res.code ?? 'RATE_LIMITED',
          message: res.message ?? 'Too many requests, please retry later',
          retryAfterSeconds: res.retryAfterSeconds,
        },
        429,
      );
    };

    app.post('/api/v1/email/send', emailApiV1Guard, emailApiV1BodyLimit(EMAIL_API_V1_MAX_BODY_BYTES), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await runEmailApiV1Send(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          c.req.header('idempotency-key'),
          rawBody,
          {
            publicUrl: config.PUBLIC_URL,
            mailProvider: config.MAIL_PROVIDER,
            smtpFrom: config.SMTP_FROM,
          },
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        if (res.replayed) c.header('idempotency-replayed', 'true');
        return c.json(res.data, 202);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post(
      '/api/v1/email/send-batch',
      emailApiV1Guard,
      emailApiV1BodyLimit(EMAIL_API_V1_BATCH_MAX_BODY_BYTES),
      async (c) => {
        try {
          const rawBody = await c.req.json().catch(() => null);
          const res = await runEmailApiV1SendBatch(
            runtime,
            emailApiV1Billing,
            c.req.header('authorization'),
            c.req.header('idempotency-key'),
            rawBody,
            {
              publicUrl: config.PUBLIC_URL,
              mailProvider: config.MAIL_PROVIDER,
              smtpFrom: config.SMTP_FROM,
            },
            takeEmailApiV1KeyLimit(c),
            peekEmailApiV1KeyLimit(c),
          );
          if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
          if (res.replayed) c.header('idempotency-replayed', 'true');
          return c.json(res.data, 202);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.get('/api/v1/email/messages/:id', emailApiV1Guard, async (c) => {
      try {
        const res = await runEmailApiV1MessageGet(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          c.req.param('id'),
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        return c.json(res.data, 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post(
      '/api/v1/email/messages/:id/cancel',
      emailApiV1Guard,
      emailApiV1BodyLimit(EMAIL_API_V1_CANCEL_MAX_BODY_BYTES),
      async (c) => {
        try {
          const res = await runEmailApiV1MessageCancel(
            runtime,
            emailApiV1Billing,
            c.req.header('authorization'),
            c.req.param('id'),
            takeEmailApiV1KeyLimit(c),
            peekEmailApiV1KeyLimit(c),
          );
          if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
          return c.json(res.data, 200);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.get('/api/v1/email/suppressions', emailApiV1Guard, async (c) => {
      try {
        const res = await runEmailApiV1SuppressionsList(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          {
            scope: c.req.query('scope'),
            reason: c.req.query('reason'),
            limit: c.req.query('limit'),
            offset: c.req.query('offset'),
          },
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        return c.json(res.data, 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/email/templates', emailApiV1Guard, async (c) => {
      try {
        const res = await runEmailApiV1TemplatesList(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          {
            slug: c.req.query('slug'),
            locale: c.req.query('locale'),
            limit: c.req.query('limit'),
            offset: c.req.query('offset'),
          },
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        return c.json(res.data, 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/email/templates/:id', emailApiV1Guard, async (c) => {
      try {
        const res = await runEmailApiV1TemplateGet(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          c.req.param('id'),
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        return c.json(res.data, 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/v1/email/domains', emailApiV1Guard, async (c) => {
      try {
        const res = await runEmailApiV1DomainsList(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          {
            publicUrl: config.PUBLIC_URL,
            mailProvider: config.MAIL_PROVIDER,
            smtpFrom: config.SMTP_FROM,
          },
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        return c.json(res.data, 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/v1/email/contacts/upsert', emailApiV1Guard, emailApiV1BodyLimit(EMAIL_API_V1_MAX_BODY_BYTES), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await runEmailApiV1ContactUpsert(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          c.req.header('idempotency-key'),
          rawBody,
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        if (res.replayed) c.header('idempotency-replayed', 'true');
        return c.json(res.data, res.data.created ? 201 : 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/v1/email/subscriptions', emailApiV1Guard, emailApiV1BodyLimit(EMAIL_API_V1_MAX_BODY_BYTES), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await runEmailApiV1SubscriptionRecord(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          c.req.header('idempotency-key'),
          rawBody,
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        if (res.replayed) c.header('idempotency-replayed', 'true');
        return c.json(res.data, res.data.confirmationQueued ? 202 : 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/v1/email/audiences/:id/members', emailApiV1Guard, emailApiV1BodyLimit(EMAIL_API_V1_MAX_BODY_BYTES), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await runEmailApiV1AudienceMembersMutate(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          c.req.param('id'),
          'add',
          rawBody,
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        return c.json(res.data, 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.delete('/api/v1/email/audiences/:id/members', emailApiV1Guard, emailApiV1BodyLimit(EMAIL_API_V1_MAX_BODY_BYTES), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await runEmailApiV1AudienceMembersMutate(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          c.req.param('id'),
          'remove',
          rawBody,
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        return c.json(res.data, 200);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/v1/email/sequences/:id/enroll', emailApiV1Guard, emailApiV1BodyLimit(EMAIL_API_V1_MAX_BODY_BYTES), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await runEmailApiV1SequenceEnroll(
          runtime,
          emailApiV1Billing,
          c.req.header('authorization'),
          c.req.header('idempotency-key'),
          c.req.param('id'),
          rawBody,
          takeEmailApiV1KeyLimit(c),
          peekEmailApiV1KeyLimit(c),
        );
        if (res.status !== 'ok') return replyEmailApiV1NonOk(c, res);
        if (res.replayed) c.header('idempotency-replayed', 'true');
        return c.json(res.data, res.data.alreadyEnrolled ? 200 : 201);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Orgless public Projects Roadmap routes (#4399, ADR-0057, ADR-0053, #203):
  // free browsing with no login, 6-digit email OTP verification without CAPTCHA (#203), HMAC voter claim,
  // opaque 404 across missing/disabled/unentitled orgs and boards, and no-store/no-referrer headers.
  const roadmapBilling: SignBilling = deps.billing ?? { entitlements: async () => ['full'] };
  if (runtime.installed('projects')) {
    const roadmapBroker = deps.broker ?? createCredentialBroker(config);
    const roadmapClaimKey = deriveRoadmapClaimKey(roadmapBroker, config.AUTH_JWT_SECRET);
    const roadmapViewLimit = deps.roadmapLimits?.views ?? new RateLimiter({ perMinute: ROADMAP_PUBLIC_VIEWS_PER_MINUTE });
    const roadmapOtpReqLimit = deps.roadmapLimits?.otpRequest ?? new RateLimiter({ perMinute: ROADMAP_PUBLIC_OTP_REQUESTS_PER_MINUTE });
    const roadmapOtpEmailLimit = deps.roadmapLimits?.emailOtpRequest ?? new RateLimiter({ perMinute: ROADMAP_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE });
    const roadmapOtpVerifyLimit = deps.roadmapLimits?.otpVerify ?? new RateLimiter({ perMinute: ROADMAP_PUBLIC_OTP_VERIFIES_PER_MINUTE });
    const roadmapIdeaLimit = deps.roadmapLimits?.ideas ?? new RateLimiter({ perMinute: ROADMAP_PUBLIC_IDEAS_PER_MINUTE });
    const roadmapVoteLimit = deps.roadmapLimits?.votes ?? new RateLimiter({ perMinute: ROADMAP_PUBLIC_VOTES_PER_MINUTE });

    const setRoadmapSecurityHeaders = (c: Context) => {
      c.header('referrer-policy', 'no-referrer');
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
      c.header('x-robots-tag', 'noindex, nofollow');
    };

    const roadmapBodyLimit = (maxSize: number) =>
      bodyLimit({
        maxSize,
        onError: (c) => {
          setRoadmapSecurityHeaders(c);
          return c.text('Payload Too Large', 413);
        },
      });

    const roadmapEdgeGuard = (ipLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      setRoadmapSecurityHeaders(c);
      if (c.req.query('token') !== undefined || c.req.query('voterToken') !== undefined || c.req.query('unsubscribe') !== undefined) {
        return c.json({ code: 'ROADMAP_QUERY_TOKEN_FORBIDDEN', message: 'Credentials must not be passed in URL query parameters' }, 400);
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      await next();
    };

    const roadmapOpaqueNotFound = (c: Context) => c.json({ code: 'NOT_FOUND', message: 'Not found' }, 404);
    const roadmapRateLimited = (c: Context, retryAfterSeconds: number) => {
      c.header('retry-after', String(retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds }, 429);
    };

    const resolveRoadmapCaller = async (
      c: Context,
      orgSlug: string,
      boardSlug: string,
    ): Promise<{ claimSha256: string | null; voterEmail: string | null; actorUserId: string | null }> => {
      const voterToken = c.req.header(ROADMAP_VOTER_HEADER);
      const claim = verifyRoadmapVoterClaim(voterToken, roadmapClaimKey, orgSlug, boardSlug);
      if (claim) {
        return { claimSha256: claim.claimSha256, voterEmail: null, actorUserId: null };
      }
      const authHeader = c.req.header('authorization');
      if (authHeader && /^Bearer\s+/i.test(authHeader)) {
        try {
          const user = await authenticate(authHeader);
          if (!user.extension && user.email) {
            return { claimSha256: null, voterEmail: user.email, actorUserId: user.userId };
          }
        } catch {
          // Invalid/expired bearer stays anonymous on public roadmap routes.
        }
      }
      return { claimSha256: null, voterEmail: null, actorUserId: null };
    };

    app.get('/api/projects/public-roadmap/:orgSlug/:boardSlug', roadmapEdgeGuard(roadmapViewLimit), async (c) => {
      try {
        const orgSlug = c.req.param('orgSlug');
        const boardSlug = c.req.param('boardSlug');
        if (boardSlug === ROADMAP_DEFAULT_BOARD_SENTINEL) {
          const defaultBoard = await resolveDefaultPublicRoadmapBoard(runtime, roadmapBilling, orgSlug);
          if (!defaultBoard) return roadmapOpaqueNotFound(c);
          const caller = await resolveRoadmapCaller(c, orgSlug, defaultBoard.boardSlug);
          const res = await runPublicRoadmapView(runtime, roadmapBilling, orgSlug, defaultBoard.boardSlug, caller);
          if (res.status === 'not_found') return roadmapOpaqueNotFound(c);
          return c.json(res.view);
        }
        const caller = await resolveRoadmapCaller(c, orgSlug, boardSlug);
        const res = await runPublicRoadmapView(runtime, roadmapBilling, orgSlug, boardSlug, caller);
        if (res.status === 'not_found') return roadmapOpaqueNotFound(c);
        return c.json(res.view);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/public-roadmap/:orgSlug/:boardSlug/otp/request', roadmapEdgeGuard(roadmapOtpReqLimit), roadmapBodyLimit(2048), async (c) => {
      try {
        const orgSlug = c.req.param('orgSlug');
        const boardSlug = c.req.param('boardSlug');
        const res = await runPublicRoadmapOtpRequest(
          runtime,
          roadmapBilling,
          orgSlug,
          boardSlug,
          await c.req.json().catch(() => null),
          clientIp(c, config.TRUSTED_PROXY_HOPS),
          (bucket) => roadmapOtpEmailLimit.take(bucket),
        );
        if (res.status === 'not_found') return roadmapOpaqueNotFound(c);
        if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/public-roadmap/:orgSlug/:boardSlug/otp/verify', roadmapEdgeGuard(roadmapOtpVerifyLimit), roadmapBodyLimit(2048), async (c) => {
      try {
        const orgSlug = c.req.param('orgSlug');
        const boardSlug = c.req.param('boardSlug');
        const res = await runPublicRoadmapOtpVerify(
          runtime,
          roadmapBilling,
          roadmapClaimKey,
          orgSlug,
          boardSlug,
          await c.req.json().catch(() => null),
        );
        if (res.status === 'not_found') return roadmapOpaqueNotFound(c);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        if (res.result.ok) return c.json(res.result, 200);
        if (res.result.locked) return c.json(res.result, 423);
        return c.json(res.result, 401);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/public-roadmap/:orgSlug/:boardSlug/ideas', roadmapEdgeGuard(roadmapIdeaLimit), roadmapBodyLimit(16_384), async (c) => {
      try {
        const orgSlug = c.req.param('orgSlug');
        const boardSlug = c.req.param('boardSlug');
        const caller = await resolveRoadmapCaller(c, orgSlug, boardSlug);
        const res = await runPublicRoadmapSubmitIdea(
          runtime,
          roadmapBilling,
          orgSlug,
          boardSlug,
          await c.req.json().catch(() => null),
          caller,
        );
        if (res.status === 'not_found') return roadmapOpaqueNotFound(c);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result, 201);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/public-roadmap/:orgSlug/:boardSlug/votes', roadmapEdgeGuard(roadmapVoteLimit), roadmapBodyLimit(2048), async (c) => {
      try {
        const orgSlug = c.req.param('orgSlug');
        const boardSlug = c.req.param('boardSlug');
        const caller = await resolveRoadmapCaller(c, orgSlug, boardSlug);
        const res = await runPublicRoadmapVote(
          runtime,
          roadmapBilling,
          roadmapBroker,
          orgSlug,
          boardSlug,
          await c.req.json().catch(() => null),
          caller,
        );
        if (res.status === 'not_found') return roadmapOpaqueNotFound(c);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    // Orgless public Projects Client Portal routes (#5893 Slice 1, #5894 Slice 2, ADR-0062, ADR-0053):
    // 43-char capability token in POST JSON body only, SHA-256 lookup, uniform 404, optional email OTP
    // HttpOnly signed session cookie, opt-in tainted feedback, per-IP/email rate limits,
    // 2 KB / 8 KB body caps, and all 5 no-store/no-referrer/nosniff/noindex/frame-ancestors 'none' headers.
    const portalSessionKey = derivePortalSessionKey(roadmapBroker, config.AUTH_JWT_SECRET);
    const portalViewLimit = deps.portalLimits?.views ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_VIEWS_PER_MINUTE });
    const portalOtpReqLimit = deps.portalLimits?.otpRequest ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_OTP_REQUESTS_PER_MINUTE });
    const portalOtpEmailLimit = deps.portalLimits?.emailOtpRequest ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE });
    const portalOtpVerifyLimit = deps.portalLimits?.otpVerify ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_OTP_VERIFIES_PER_MINUTE });
    const portalOtpVerifyEmailLimit =
      deps.portalLimits?.emailOtpVerify ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE });
    const portalFeedbackLimit = deps.portalLimits?.feedback ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_FEEDBACK_PER_MINUTE });
    const portalDeliverableLimit =
      deps.portalLimits?.deliverableDownload ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_DELIVERABLE_DOWNLOADS_PER_MINUTE });
    const portalDeliverableSlots =
      deps.portalLimits?.deliverableSlots ?? new ConcurrencyLimiter({ total: 8, perKey: 2 });
    const portalDocReqUploadLimit =
      deps.portalLimits?.docRequestUploads ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_DOC_REQUEST_UPLOADS_PER_MINUTE });
    const portalDocReqTokenUploadLimit =
      deps.portalLimits?.docRequestTokenUploads ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_DOC_REQUEST_TOKEN_UPLOADS_PER_MINUTE });
    const portalDocReqUploadSlots =
      deps.portalLimits?.docRequestUploadSlots ??
      new ConcurrencyLimiter({
        total: PORTAL_PUBLIC_DOC_REQUEST_UPLOAD_MAX_CONCURRENT,
        perKey: PORTAL_PUBLIC_DOC_REQUEST_UPLOAD_PER_IP_CONCURRENT,
      });
    const portalChangeOrderDecideLimit =
      deps.portalLimits?.changeOrderDecides ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_CHANGE_ORDER_DECIDES_PER_MINUTE });
    const portalChangeOrderTokenDecideLimit =
      deps.portalLimits?.changeOrderTokenDecides ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_CHANGE_ORDER_TOKEN_DECIDES_PER_MINUTE });
    const portalRfiSubmittalDecideLimit =
      deps.portalLimits?.rfiSubmittalDecides ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_RFI_SUBMITTAL_DECIDES_PER_MINUTE });
    const portalRfiSubmittalTokenDecideLimit =
      deps.portalLimits?.rfiSubmittalTokenDecides ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_RFI_SUBMITTAL_TOKEN_DECIDES_PER_MINUTE });
    const portalCsatSubmitLimit =
      deps.portalLimits?.csatSubmit ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_CSAT_SUBMITS_PER_MINUTE });
    const portalCsatTokenSubmitLimit =
      deps.portalLimits?.csatTokenSubmit ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_CSAT_TOKEN_SUBMITS_PER_MINUTE });
    const portalDefectSubmitLimit =
      deps.portalLimits?.defectSubmit ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_DEFECT_SUBMITS_PER_MINUTE });
    const portalDefectTokenSubmitLimit =
      deps.portalLimits?.defectTokenSubmit ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_DEFECT_TOKEN_SUBMITS_PER_MINUTE });
    const portalDefectPhotoUploadLimit =
      deps.portalLimits?.defectPhotoUploads ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_DEFECT_PHOTO_UPLOADS_PER_MINUTE });
    const portalDefectPhotoTokenUploadLimit =
      deps.portalLimits?.defectPhotoTokenUploads ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_DEFECT_PHOTO_TOKEN_UPLOADS_PER_MINUTE });
    const portalDefectPhotoUploadSlots =
      deps.portalLimits?.defectPhotoUploadSlots ??
      new ConcurrencyLimiter({
        total: PORTAL_PUBLIC_DEFECT_PHOTO_UPLOAD_MAX_CONCURRENT,
        perKey: PORTAL_PUBLIC_DEFECT_PHOTO_UPLOAD_PER_IP_CONCURRENT,
      });
    const portalProofFileLimit =
      deps.portalLimits?.proofFiles ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_PROOF_FILES_PER_MINUTE });
    const portalProofTokenFileLimit =
      deps.portalLimits?.proofTokenFiles ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_PROOF_TOKEN_FILES_PER_MINUTE });
    const portalProofFileSlots =
      deps.portalLimits?.proofFileSlots ??
      new ConcurrencyLimiter({
        total: PORTAL_PUBLIC_PROOF_FILE_MAX_CONCURRENT,
        perKey: PORTAL_PUBLIC_PROOF_FILE_PER_IP_CONCURRENT,
      });
    const portalProofPinLimit =
      deps.portalLimits?.proofPins ?? new RateLimiter({ perMinute: PORTAL_PUBLIC_PROOF_PINS_PER_MINUTE });
    const portalProofTokenPinLimit =
      deps.portalLimits?.proofTokenPins ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_PROOF_TOKEN_PINS_PER_MINUTE });
    const portalProofDecideLimit =
      deps.portalLimits?.proofDecides ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_PROOF_DECIDES_PER_MINUTE });
    const portalProofTokenDecideLimit =
      deps.portalLimits?.proofTokenDecides ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_PROOF_TOKEN_DECIDES_PER_MINUTE });
    const portalSiteLogPhotoLimit =
      deps.portalLimits?.siteLogPhotos ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_SITE_LOG_PHOTOS_PER_MINUTE });
    const portalSiteLogTokenPhotoLimit =
      deps.portalLimits?.siteLogTokenPhotos ??
      new RateLimiter({ perMinute: PORTAL_PUBLIC_SITE_LOG_TOKEN_PHOTOS_PER_MINUTE });
    const portalSiteLogPhotoSlots =
      deps.portalLimits?.siteLogPhotoSlots ??
      new ConcurrencyLimiter({
        total: PORTAL_PUBLIC_SITE_LOG_PHOTO_MAX_CONCURRENT,
        perKey: PORTAL_PUBLIC_SITE_LOG_PHOTO_PER_IP_CONCURRENT,
      });
    const intakeViewLimit =
      deps.portalLimits?.intakeViews ?? new RateLimiter({ perMinute: PROJECT_INTAKE_VIEWS_PER_MINUTE });
    const intakeSubmitLimit =
      deps.portalLimits?.intakeSubmits ?? new RateLimiter({ perMinute: PROJECT_INTAKE_SUBMITS_PER_MINUTE });
    const intakeFormSubmitLimit =
      deps.portalLimits?.intakeFormSubmits ?? new RateLimiter({ perMinute: PROJECT_INTAKE_FORM_SUBMITS_PER_MINUTE });
    const workOrderViewLimit =
      deps.portalLimits?.workOrderViews ?? new RateLimiter({ perMinute: WORK_ORDER_PUBLIC_VIEWS_PER_MINUTE });
    const workOrderTokenViewLimit =
      deps.portalLimits?.workOrderTokenViews ??
      new RateLimiter({ perMinute: WORK_ORDER_PUBLIC_TOKEN_VIEWS_PER_MINUTE });
    const workOrderSubmitLimit =
      deps.portalLimits?.workOrderSubmits ?? new RateLimiter({ perMinute: WORK_ORDER_PUBLIC_SUBMITS_PER_MINUTE });
    const workOrderTokenSubmitLimit =
      deps.portalLimits?.workOrderTokenSubmits ??
      new RateLimiter({ perMinute: WORK_ORDER_PUBLIC_TOKEN_SUBMITS_PER_MINUTE });
    const workOrderUploadLimit =
      deps.portalLimits?.workOrderUploads ?? new RateLimiter({ perMinute: WORK_ORDER_PUBLIC_UPLOADS_PER_MINUTE });
    const workOrderTokenUploadLimit =
      deps.portalLimits?.workOrderTokenUploads ??
      new RateLimiter({ perMinute: WORK_ORDER_PUBLIC_TOKEN_UPLOADS_PER_MINUTE });
    const workOrderUploadSlots =
      deps.portalLimits?.workOrderUploadSlots ??
      new ConcurrencyLimiter({
        total: WORK_ORDER_PUBLIC_UPLOAD_MAX_CONCURRENT,
        perKey: WORK_ORDER_PUBLIC_UPLOAD_PER_IP_CONCURRENT,
      });
    const workOrderAttachmentDeleteLimit =
      deps.portalLimits?.workOrderAttachmentDeletes ??
      new RateLimiter({ perMinute: WORK_ORDER_PUBLIC_ATTACHMENT_DELETES_PER_MINUTE });
    const workOrderTokenAttachmentDeleteLimit =
      deps.portalLimits?.workOrderTokenAttachmentDeletes ??
      new RateLimiter({ perMinute: WORK_ORDER_PUBLIC_TOKEN_ATTACHMENT_DELETES_PER_MINUTE });

    const setPortalSecurityHeaders = (c: Context) => {
      setRoadmapSecurityHeaders(c);
      c.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    };

    const portalHttpsPublicUrl = (() => {
      try {
        return new URL(config.PUBLIC_URL).protocol === 'https:';
      } catch {
        return config.PUBLIC_URL.trim().toLowerCase().startsWith('https://');
      }
    })();

    const isPortalHttpsRequest = (c: Context): boolean => {
      if (portalHttpsPublicUrl) return true;
      try {
        return new URL(c.req.url).protocol === 'https:';
      } catch {
        return false;
      }
    };

    const portalBodyLimit = (maxSize: number) =>
      bodyLimit({
        maxSize,
        onError: (c) => {
          setPortalSecurityHeaders(c);
          return c.text('Payload Too Large', 413);
        },
      });

    const portalEdgeGuard = (ipLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      setPortalSecurityHeaders(c);
      if (c.req.query('token') !== undefined) {
        return c.json({ code: 'PORTAL_QUERY_TOKEN_FORBIDDEN', message: 'Credentials must not be passed in URL query parameters' }, 400);
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
            retryAfterSeconds: decision.retryAfterSeconds,
          },
          429,
        );
      }
      await next();
    };

    const portalOpaqueInvalid = (c: Context) =>
      c.json(
        {
          code: 'PORTAL_LINK_INVALID',
          message: 'Liên kết cổng khách hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
        },
        404,
      );

    app.post('/api/projects/portal/view', portalEdgeGuard(portalViewLimit), portalBodyLimit(2048), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const verifiedSession = verifyPortalSessionForBody(
          rawBody,
          c.req.header(PORTAL_SESSION_HEADER),
          c.req.header('cookie'),
          portalSessionKey,
        );
        const view = await portalView(runtime, rawBody, verifiedSession?.emailHash ?? null);
        if (verifiedSession && (!view || view.requiresEmailOtp)) {
          c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
        }
        return view ? c.json(view) : portalOpaqueInvalid(c);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/portal/otp/request', portalEdgeGuard(portalOtpReqLimit), portalBodyLimit(2048), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await portalOtpRequest(
          runtime,
          rawBody,
          clientIp(c, config.TRUSTED_PROXY_HOPS),
          (bucket) => portalOtpEmailLimit.take(bucket),
        );
        if (res.status === 'not_found') return portalOpaqueInvalid(c);
        if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/portal/otp/verify', portalEdgeGuard(portalOtpVerifyLimit), portalBodyLimit(2048), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await portalOtpVerify(
          runtime,
          rawBody,
          clientIp(c, config.TRUSTED_PROXY_HOPS),
          portalSessionKey,
          (bucket) => portalOtpVerifyEmailLimit.take(bucket),
        );
        if (res.status === 'not_found') return portalOpaqueInvalid(c);
        if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        if (res.status === 'ok') {
          c.header(
            'set-cookie',
            formatPortalSessionSetCookie(res.cookie.value, res.cookie.maxAgeSeconds, isPortalHttpsRequest(c)),
          );
          return c.json(res.result, 200);
        }
        return c.json({ verified: false, reason: 'invalid' }, 401);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/portal/feedback', portalEdgeGuard(portalFeedbackLimit), portalBodyLimit(8192), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await portalFeedbackSubmit(
          runtime,
          rawBody,
          c.req.header('cookie'),
          portalSessionKey,
          c.req.header(PORTAL_SESSION_HEADER),
        );
        if (res.status === 'not_found') return portalOpaqueInvalid(c);
        if (res.status === 'otp_required') {
          c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
          return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
        }
        if (res.status === 'forbidden') return c.json({ code: 'PORTAL_FEEDBACK_DISABLED', message: res.message }, 403);
        if (res.status === 'task_not_found') return c.json({ code: 'PORTAL_TASK_NOT_FOUND', message: res.message }, 404);
        if (res.status === 'feedback_limit') return c.json({ code: 'PORTAL_FEEDBACK_LIMIT', message: res.message }, 429);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result, 201);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/portal/deliverable/download', portalEdgeGuard(portalDeliverableLimit), portalBodyLimit(2048), async (c) => {
      const slotKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const release = portalDeliverableSlots.tryAcquire(slotKey);
      if (!release) {
        c.header('retry-after', '5');
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Hệ thống đang xử lý quá nhiều lượt tải cùng lúc, vui lòng thử lại sau',
            retryAfterSeconds: 5,
          },
          429,
        );
      }
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await portalDeliverableDownload(
          runtime,
          store,
          rawBody,
          c.req.header('cookie'),
          portalSessionKey,
          c.req.header(PORTAL_SESSION_HEADER),
        );
        if (res.status === 'not_found') return portalOpaqueInvalid(c);
        if (res.status === 'otp_required') {
          c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
          return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
        }
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return new Response(new Uint8Array(res.bytes), {
          status: 200,
          headers: {
            'content-type': res.contentType,
            'content-length': String(res.bytes.byteLength),
            'content-disposition': formatAttachmentContentDisposition(res.filename, 'attachment'),
            'content-security-policy': PROJECT_ATTACHMENT_CSP,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-robots-tag': 'noindex, nofollow',
          },
        });
      } catch (error) {
        return problem(c, error);
      } finally {
        release();
      }
    });

    // Public Client Portal document request tainted upload (#10250 Wave 32B Slice 1):
    // token in x-portal-token header or multipart form field (never URL query), per-IP + per-token
    // rate limits and concurrency cap BEFORE bodyLimit, magic-byte MIME allowlist, 10 MiB cap.
    const portalDocReqPreBodyTokenGuard: MiddlewareHandler = async (c, next) => {
      const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
      if (headerToken.length > 0 && PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken)) {
        const decision = portalDocReqTokenUploadLimit.take(sha256Hex(headerToken));
        if (!decision.allowed) {
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json(
            {
              code: 'RATE_LIMITED',
              message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
              retryAfterSeconds: decision.retryAfterSeconds,
            },
            429,
          );
        }
      }
      await next();
    };

    const portalDocReqUploadConcurrencyGuard: MiddlewareHandler = async (c, next) => {
      const slotKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const release = portalDocReqUploadSlots.tryAcquire(slotKey);
      if (!release) {
        c.header('retry-after', '5');
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Hệ thống đang xử lý quá nhiều tệp tải lên cùng lúc, vui lòng thử lại sau',
            retryAfterSeconds: 5,
          },
          429,
        );
      }
      try {
        await next();
      } finally {
        release();
      }
    };

    const parsePortalDocReqUploadBody = async (
      c: Context,
      headerToken: string,
    ): Promise<
      | { status: 'invalid' }
      | {
          status: 'ok';
          token: string;
          requestId: unknown;
          uploaderName: unknown;
          filename: unknown;
          declaredType: string | null;
          bytes: Uint8Array | null;
          oversize: boolean;
          tooManyFiles: boolean;
        }
    > => {
      const form = await c.req.parseBody({ all: true }).catch(() => null);
      if (!form) return { status: 'invalid' };
      let formToken = '';
      if (form.token !== undefined) {
        if (typeof form.token !== 'string') return { status: 'invalid' };
        formToken = form.token.trim();
      }
      if (headerToken.length > 0 && formToken.length > 0 && headerToken !== formToken) {
        return { status: 'invalid' };
      }
      const token = headerToken.length > 0 ? headerToken : formToken;
      if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
        return { status: 'invalid' };
      }
      if (Array.isArray(form.requestId) || Array.isArray(form.uploaderName)) {
        return { status: 'invalid' };
      }
      const requestId = form.requestId;
      const uploaderName = form.uploaderName;
      const file = form.file;
      const tooManyFiles = Array.isArray(file);
      let filename: unknown = null;
      let declaredType: string | null = null;
      let bytes: Uint8Array | null = null;
      let oversize = false;
      if (!tooManyFiles && file instanceof File) {
        filename = file.name;
        declaredType = file.type || null;
        if (file.size > PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES) {
          oversize = true;
        } else {
          bytes = new Uint8Array(await file.arrayBuffer());
        }
      }
      return {
        status: 'ok',
        token,
        requestId,
        uploaderName,
        filename,
        declaredType,
        bytes,
        oversize,
        tooManyFiles,
      };
    };

    app.post(
      '/api/projects/portal/document-request/upload',
      portalEdgeGuard(portalDocReqUploadLimit),
      portalDocReqPreBodyTokenGuard,
      portalDocReqUploadConcurrencyGuard,
      portalBodyLimit(PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES + 256 * 1024),
      async (c) => {
        try {
          const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
          const headerTokenAlreadyCharged =
            headerToken.length > 0 && PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken);
          const parsed = await parsePortalDocReqUploadBody(c, headerToken);
          if (parsed.status === 'invalid') return portalOpaqueInvalid(c);
          const res = await portalDocumentRequestUpload(
            runtime,
            store,
            {
              token: parsed.token,
              requestId: parsed.requestId,
              uploaderName: parsed.uploaderName,
              filename: parsed.filename,
              declaredType: parsed.declaredType,
              bytes: parsed.bytes,
              oversize: parsed.oversize,
              tooManyFiles: parsed.tooManyFiles,
            },
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
            headerTokenAlreadyCharged
              ? undefined
              : (tokenHash) => portalDocReqTokenUploadLimit.take(tokenHash),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Public Client Portal scope change order decision (#10401, Wave 33B Slice 1):
    // 256-bit capability token strictly in x-portal-token header (never URL query), per-IP +
    // per-token-hash rate limits BEFORE bodyLimit(8192), optional OTP session, writes tainted = true
    // only via portalChangeOrderDecide, never mutates project budget/schedule.
    const portalChangeOrderPreBodyTokenGuard: MiddlewareHandler = async (c, next) => {
      const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
      if (!PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken)) {
        return portalOpaqueInvalid(c);
      }
      const decision = portalChangeOrderTokenDecideLimit.take(sha256Hex(headerToken));
      if (!decision.allowed) {
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
            retryAfterSeconds: decision.retryAfterSeconds,
          },
          429,
        );
      }
      await next();
    };

    app.post(
      '/api/projects/portal/change-order/decide',
      portalEdgeGuard(portalChangeOrderDecideLimit),
      portalChangeOrderPreBodyTokenGuard,
      portalBodyLimit(8192),
      async (c) => {
        try {
          const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
          const rawBody = await c.req.json().catch(() => null);
          const res = await portalChangeOrderDecide(
            runtime,
            headerToken,
            rawBody,
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          return c.json(res.result, 200);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Public Client Portal RFI & Submittal sign-off decision (#13145, Wave 45B Slice 1):
    // 256-bit capability token strictly in x-portal-token header (never URL query), per-IP +
    // per-token-hash rate limits BEFORE bodyLimit(16384), optional OTP session, tainted = true only.
    const portalRfiSubmittalPreBodyTokenGuard: MiddlewareHandler = async (c, next) => {
      const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
      if (!PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken)) {
        return portalOpaqueInvalid(c);
      }
      const decision = portalRfiSubmittalTokenDecideLimit.take(sha256Hex(headerToken));
      if (!decision.allowed) {
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
            retryAfterSeconds: decision.retryAfterSeconds,
          },
          429,
        );
      }
      await next();
    };

    app.post(
      '/api/projects/portal/rfi-submittal/decide',
      portalEdgeGuard(portalRfiSubmittalDecideLimit),
      portalRfiSubmittalPreBodyTokenGuard,
      portalBodyLimit(16384),
      async (c) => {
        try {
          const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
          const rawBody = await c.req.json().catch(() => null);
          const res = await portalRfiSubmittalDecide(
            runtime,
            headerToken,
            rawBody,
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'forbidden') return c.json({ code: res.code, message: res.message }, 403);
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'validation_error') return c.json({ code: res.code, message: res.message }, 422);
          return c.json(res.result, 200);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Public Client Portal Handover / Milestone CSAT submission (#10803, Wave 35A Slice 1):
    // 256-bit capability token strictly in x-portal-token header (never URL query), per-IP +
    // per-token-hash rate limits BEFORE bodyLimit(4096), optional OTP session, tainted = true only.
    const portalCsatPreBodyTokenGuard: MiddlewareHandler = async (c, next) => {
      const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
      if (!PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken)) {
        return portalOpaqueInvalid(c);
      }
      const decision = portalCsatTokenSubmitLimit.take(sha256Hex(headerToken));
      if (!decision.allowed) {
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
            retryAfterSeconds: decision.retryAfterSeconds,
          },
          429,
        );
      }
      await next();
    };

    app.post(
      '/api/projects/portal/csat',
      portalEdgeGuard(portalCsatSubmitLimit),
      portalCsatPreBodyTokenGuard,
      portalBodyLimit(4096),
      async (c) => {
        try {
          const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
          const rawBody = await c.req.json().catch(() => null);
          const res = await portalCsatSubmit(
            runtime,
            headerToken,
            rawBody,
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'forbidden') return c.json({ code: res.code, message: res.message }, 403);
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'limit_reached') return c.json({ code: res.code, message: res.message }, 422);
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Public Client Portal post-handover warranty defect intake (#11829, Wave 37C Slice 1):
    // 256-bit capability token strictly in x-portal-token header (never URL query), per-IP +
    // per-token-hash rate limits BEFORE bodyLimit(8192), optional OTP session, tainted = true only.
    const portalDefectPreBodyTokenGuard: MiddlewareHandler = async (c, next) => {
      const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
      if (!PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken)) {
        return portalOpaqueInvalid(c);
      }
      const decision = portalDefectTokenSubmitLimit.take(sha256Hex(headerToken));
      if (!decision.allowed) {
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
            retryAfterSeconds: decision.retryAfterSeconds,
          },
          429,
        );
      }
      await next();
    };

    app.post(
      '/api/projects/portal/defect',
      portalEdgeGuard(portalDefectSubmitLimit),
      portalDefectPreBodyTokenGuard,
      portalBodyLimit(32768),
      async (c) => {
        try {
          const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
          const rawBody = await c.req.json().catch(() => null);
          const res = await portalDefectSubmit(
            runtime,
            headerToken,
            rawBody,
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'forbidden') return c.json({ code: res.code, message: res.message }, 403);
          if (res.status === 'warranty_not_found') return c.json({ code: res.code, message: res.message }, 404);
          if (res.status === 'limit_reached') return c.json({ code: res.code, message: res.message }, 422);
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Public Client Portal warranty defect photo upload (#11829, Wave 37C Slice 1):
    // token in x-portal-token header or multipart form field (never URL query), per-IP + per-token
    // rate limits and concurrency cap BEFORE bodyLimit, 4-MIME image/PDF magic-byte allowlist, 10 MiB cap.
    const portalDefectPhotoPreBodyTokenGuard: MiddlewareHandler = async (c, next) => {
      const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
      if (headerToken.length > 0) {
        if (!PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken)) {
          return portalOpaqueInvalid(c);
        }
        const decision = portalDefectPhotoTokenUploadLimit.take(sha256Hex(headerToken));
        if (!decision.allowed) {
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json(
            {
              code: 'RATE_LIMITED',
              message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
              retryAfterSeconds: decision.retryAfterSeconds,
            },
            429,
          );
        }
      }
      await next();
    };

    const portalDefectPhotoUploadConcurrencyGuard: MiddlewareHandler = async (c, next) => {
      const slotKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const release = portalDefectPhotoUploadSlots.tryAcquire(slotKey);
      if (!release) {
        c.header('retry-after', '5');
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Hệ thống đang xử lý quá nhiều tệp tải lên cùng lúc, vui lòng thử lại sau',
            retryAfterSeconds: 5,
          },
          429,
        );
      }
      try {
        await next();
      } finally {
        release();
      }
    };

    const parsePortalDefectPhotoUploadBody = async (
      c: Context,
      headerToken: string,
    ): Promise<
      | { status: 'invalid' }
      | {
          status: 'ok';
          token: string;
          snagId: unknown;
          filename: unknown;
          declaredType: string | null;
          bytes: Uint8Array | null;
          oversize: boolean;
          tooManyFiles: boolean;
        }
    > => {
      const form = await c.req.parseBody({ all: true }).catch(() => null);
      if (!form) return { status: 'invalid' };
      let formToken = '';
      if (form.token !== undefined) {
        if (typeof form.token !== 'string') return { status: 'invalid' };
        formToken = form.token.trim();
      }
      if (headerToken.length > 0 && formToken.length > 0 && headerToken !== formToken) {
        return { status: 'invalid' };
      }
      const token = headerToken.length > 0 ? headerToken : formToken;
      if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
        return { status: 'invalid' };
      }
      if (Array.isArray(form.snagId)) {
        return { status: 'invalid' };
      }
      const snagId = form.snagId;
      const file = form.file;
      const tooManyFiles = Array.isArray(file);
      let filename: unknown = null;
      let declaredType: string | null = null;
      let bytes: Uint8Array | null = null;
      let oversize = false;
      if (!tooManyFiles && file instanceof File) {
        filename = file.name;
        declaredType = file.type || null;
        if (file.size > PROJECT_SNAG_PHOTO_MAX_BYTES) {
          oversize = true;
        } else {
          bytes = new Uint8Array(await file.arrayBuffer());
        }
      }
      return {
        status: 'ok',
        token,
        snagId,
        filename,
        declaredType,
        bytes,
        oversize,
        tooManyFiles,
      };
    };

    app.post(
      '/api/projects/portal/defect/photo',
      portalEdgeGuard(portalDefectPhotoUploadLimit),
      portalDefectPhotoPreBodyTokenGuard,
      portalDefectPhotoUploadConcurrencyGuard,
      portalBodyLimit(PROJECT_SNAG_PHOTO_MAX_BYTES + 256 * 1024),
      async (c) => {
        try {
          const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
          const headerTokenAlreadyCharged =
            headerToken.length > 0 && PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken);
          const parsed = await parsePortalDefectPhotoUploadBody(c, headerToken);
          if (parsed.status === 'invalid') return portalOpaqueInvalid(c);
          const res = await portalDefectPhotoUpload(
            runtime,
            store,
            {
              token: parsed.token,
              snagId: parsed.snagId,
              filename: parsed.filename,
              declaredType: parsed.declaredType,
              bytes: parsed.bytes,
              oversize: parsed.oversize,
              tooManyFiles: parsed.tooManyFiles,
            },
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
            headerTokenAlreadyCharged
              ? undefined
              : (tokenHash) => portalDefectPhotoTokenUploadLimit.take(tokenHash),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'forbidden') return c.json({ code: res.code, message: res.message }, 403);
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Public Client Portal visual deliverable proofing routes (#12078, Wave 38A Slice 1):
    // POST-only, token in x-portal-token header or JSON body (never URL query), per-IP + per-token
    // rate limits, uniform 404 when disabled/revoked/unentitled/not-portal-visible, zero CAPTCHA.
    const makePortalProofPreBodyTokenGuard = (tokenLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
      if (headerToken.length > 0) {
        if (!PROJECT_PORTAL_TOKEN_PATTERN.test(headerToken)) {
          return portalOpaqueInvalid(c);
        }
        const decision = tokenLimit.take(sha256Hex(headerToken));
        if (!decision.allowed) {
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json(
            {
              code: 'RATE_LIMITED',
              message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
              retryAfterSeconds: decision.retryAfterSeconds,
            },
            429,
          );
        }
      }
      await next();
    };

    const resolvePortalProofToken = (
      c: Context,
      rawBody: unknown,
      tokenLimit: RateLimiter,
    ): { status: 'ok'; token: string } | { status: 'invalid' } | { status: 'rate_limited'; retryAfterSeconds: number } => {
      const headerToken = c.req.header(PORTAL_TOKEN_HEADER)?.trim() ?? '';
      if (headerToken.length > 0) {
        return { status: 'ok', token: headerToken };
      }
      if (rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        const bodyToken = (rawBody as Record<string, unknown>).token;
        if (typeof bodyToken === 'string' && PROJECT_PORTAL_TOKEN_PATTERN.test(bodyToken)) {
          const decision = tokenLimit.take(sha256Hex(bodyToken));
          if (!decision.allowed) {
            return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
          }
          return { status: 'ok', token: bodyToken };
        }
      }
      return { status: 'invalid' };
    };

    app.post(
      '/api/projects/portal/proof/file',
      portalEdgeGuard(portalProofFileLimit),
      makePortalProofPreBodyTokenGuard(portalProofTokenFileLimit),
      portalBodyLimit(2048),
      async (c) => {
        const slotKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const release = portalProofFileSlots.tryAcquire(slotKey);
        if (!release) {
          c.header('retry-after', '5');
          return c.json(
            {
              code: 'RATE_LIMITED',
              message: 'Hệ thống đang xử lý quá nhiều lượt tải cùng lúc, vui lòng thử lại sau',
              retryAfterSeconds: 5,
            },
            429,
          );
        }
        try {
          const rawBody = await c.req.json().catch(() => null);
          const resolved = resolvePortalProofToken(c, rawBody, portalProofTokenFileLimit);
          if (resolved.status === 'invalid') return portalOpaqueInvalid(c);
          if (resolved.status === 'rate_limited') return roadmapRateLimited(c, resolved.retryAfterSeconds);
          const res = await portalProofFile(
            runtime,
            store,
            resolved.token,
            rawBody,
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          return new Response(new Uint8Array(res.bytes), {
            status: 200,
            headers: {
              'content-type': res.contentType,
              'content-length': String(res.bytes.byteLength),
              'content-disposition': formatAttachmentContentDisposition(res.filename, 'attachment'),
              'content-security-policy': PROJECT_ATTACHMENT_CSP,
              'x-content-type-options': 'nosniff',
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-robots-tag': 'noindex, nofollow',
            },
          });
        } catch (error) {
          return problem(c, error);
        } finally {
          release();
        }
      },
    );

    app.post(
      '/api/projects/portal/site-log/photo',
      portalEdgeGuard(portalSiteLogPhotoLimit),
      makePortalProofPreBodyTokenGuard(portalSiteLogTokenPhotoLimit),
      portalBodyLimit(2048),
      async (c) => {
        const slotKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const release = portalSiteLogPhotoSlots.tryAcquire(slotKey);
        if (!release) {
          c.header('retry-after', '5');
          return c.json(
            {
              code: 'RATE_LIMITED',
              message: 'Hệ thống đang xử lý quá nhiều lượt tải cùng lúc, vui lòng thử lại sau',
              retryAfterSeconds: 5,
            },
            429,
          );
        }
        let handedOff = false;
        try {
          const rawBody = await c.req.json().catch(() => null);
          const resolved = resolvePortalProofToken(c, rawBody, portalSiteLogTokenPhotoLimit);
          if (resolved.status === 'invalid') return portalOpaqueInvalid(c);
          if (resolved.status === 'rate_limited') return roadmapRateLimited(c, resolved.retryAfterSeconds);
          const res = await portalSiteLogPhoto(
            runtime,
            store,
            resolved.token,
            rawBody,
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          const payload = new Uint8Array(res.bytes);
          const stream = heldStream(
            (async function* () {
              yield payload;
            })(),
            release,
          );
          handedOff = true;
          return new Response(stream, {
            status: 200,
            headers: {
              'content-type': res.contentType,
              'content-length': String(payload.byteLength),
              'content-disposition': formatAttachmentContentDisposition(res.filename, 'attachment'),
              'content-security-policy': PROJECT_ATTACHMENT_CSP,
              'x-content-type-options': 'nosniff',
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-robots-tag': 'noindex, nofollow',
            },
          });
        } catch (error) {
          return problem(c, error);
        } finally {
          if (!handedOff) release();
        }
      },
    );

    app.post(
      '/api/projects/portal/proof/pin',
      portalEdgeGuard(portalProofPinLimit),
      makePortalProofPreBodyTokenGuard(portalProofTokenPinLimit),
      portalBodyLimit(16384),
      async (c) => {
        try {
          const rawBody = await c.req.json().catch(() => null);
          const resolved = resolvePortalProofToken(c, rawBody, portalProofTokenPinLimit);
          if (resolved.status === 'invalid') return portalOpaqueInvalid(c);
          if (resolved.status === 'rate_limited') return roadmapRateLimited(c, resolved.retryAfterSeconds);
          const res = await portalProofPinCreate(
            runtime,
            resolved.token,
            rawBody,
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'forbidden') return c.json({ code: res.code, message: res.message }, 403);
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'limit_reached') return c.json({ code: res.code, message: res.message }, 422);
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/projects/portal/proof/decide',
      portalEdgeGuard(portalProofDecideLimit),
      makePortalProofPreBodyTokenGuard(portalProofTokenDecideLimit),
      portalBodyLimit(16384),
      async (c) => {
        try {
          const rawBody = await c.req.json().catch(() => null);
          const resolved = resolvePortalProofToken(c, rawBody, portalProofTokenDecideLimit);
          if (resolved.status === 'invalid') return portalOpaqueInvalid(c);
          if (resolved.status === 'rate_limited') return roadmapRateLimited(c, resolved.retryAfterSeconds);
          const res = await portalProofDecide(
            runtime,
            resolved.token,
            rawBody,
            c.req.header('cookie'),
            portalSessionKey,
            c.req.header(PORTAL_SESSION_HEADER),
          );
          if (res.status === 'not_found') return portalOpaqueInvalid(c);
          if (res.status === 'otp_required') {
            c.header('set-cookie', formatClearPortalSessionCookie(isPortalHttpsRequest(c)));
            return c.json({ code: 'PORTAL_OTP_REQUIRED', message: res.message }, 401);
          }
          if (res.status === 'forbidden') return c.json({ code: res.code, message: res.message }, 403);
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
          return c.json(res.result, 200);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    const intakeOpaqueInvalid = (c: Context) =>
      c.json(
        {
          code: 'INTAKE_FORM_INVALID',
          message: 'Liên kết biểu mẫu không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
        },
        404,
      );

    app.post('/api/projects/intake/view', portalEdgeGuard(intakeViewLimit), portalBodyLimit(2048), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const view = await projectIntakeView(runtime, rawBody);
        return view ? c.json(view) : intakeOpaqueInvalid(c);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/projects/intake/submit', portalEdgeGuard(intakeSubmitLimit), portalBodyLimit(16384), async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await projectIntakeSubmit(
          runtime,
          rawBody,
          clientIp(c, config.TRUSTED_PROXY_HOPS),
          (bucket) => intakeFormSubmitLimit.take(bucket),
        );
        if (res.status === 'not_found') return intakeOpaqueInvalid(c);
        if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result, 201);
      } catch (error) {
        return problem(c, error);
      }
    });

    // External Subcontractor / Freelancer Work Orders zero-login magic-link routes (#11031, Wave 36A Slice 1):
    // 256-bit capability token in x-work-order-token header or body (never URL query), per-IP + pre-body
    // per-token-hash rate limits, bounded upload concurrency, magic-byte MIME allowlist, and tainted = true writes.
    const workOrderOpaqueInvalid = (c: Context) =>
      c.json(
        {
          code: 'WORK_ORDER_LINK_INVALID',
          message: 'Liên kết lệnh giao việc không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
        },
        404,
      );

    const workOrderPreBodyTokenGuard = (tokenLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      const headerToken = c.req.header(WORK_ORDER_TOKEN_HEADER)?.trim() ?? '';
      if (headerToken.length > 0 && PROJECT_WORK_ORDER_TOKEN_PATTERN.test(headerToken)) {
        const decision = tokenLimit.take(sha256Hex(headerToken));
        if (!decision.allowed) {
          c.header('retry-after', String(decision.retryAfterSeconds));
          return c.json(
            {
              code: 'RATE_LIMITED',
              message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
              retryAfterSeconds: decision.retryAfterSeconds,
            },
            429,
          );
        }
      }
      await next();
    };

    const workOrderUploadConcurrencyGuard: MiddlewareHandler = async (c, next) => {
      const slotKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const release = workOrderUploadSlots.tryAcquire(slotKey);
      if (!release) {
        c.header('retry-after', '5');
        return c.json(
          {
            code: 'RATE_LIMITED',
            message: 'Hệ thống đang xử lý quá nhiều tệp tải lên cùng lúc, vui lòng thử lại sau',
            retryAfterSeconds: 5,
          },
          429,
        );
      }
      try {
        await next();
      } finally {
        release();
      }
    };

    app.post(
      '/api/projects/work-order/view',
      portalEdgeGuard(workOrderViewLimit),
      workOrderPreBodyTokenGuard(workOrderTokenViewLimit),
      portalBodyLimit(2048),
      async (c) => {
        try {
          const headerToken = c.req.header(WORK_ORDER_TOKEN_HEADER)?.trim() ?? '';
          const headerTokenAlreadyCharged =
            headerToken.length > 0 && PROJECT_WORK_ORDER_TOKEN_PATTERN.test(headerToken);
          const rawBody = await c.req.json().catch(() => null);
          const res = await workOrderPublicView(
            runtime,
            rawBody,
            headerToken || undefined,
            headerTokenAlreadyCharged ? undefined : (tokenHash) => workOrderTokenViewLimit.take(tokenHash),
          );
          if (res.status === 'not_found') return workOrderOpaqueInvalid(c);
          if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
          return c.json(res.view);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/projects/work-order/attachment',
      portalEdgeGuard(workOrderUploadLimit),
      workOrderPreBodyTokenGuard(workOrderTokenUploadLimit),
      workOrderUploadConcurrencyGuard,
      portalBodyLimit(PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES + 256 * 1024),
      async (c) => {
        try {
          const headerToken = c.req.header(WORK_ORDER_TOKEN_HEADER)?.trim() ?? '';
          const headerTokenAlreadyCharged =
            headerToken.length > 0 && PROJECT_WORK_ORDER_TOKEN_PATTERN.test(headerToken);
          const form = await c.req.parseBody({ all: true }).catch(() => null);
          if (!form) return workOrderOpaqueInvalid(c);
          let formToken = '';
          if (form.token !== undefined) {
            if (typeof form.token !== 'string') return workOrderOpaqueInvalid(c);
            formToken = form.token.trim();
          }
          if (headerToken.length > 0 && formToken.length > 0 && headerToken !== formToken) {
            return workOrderOpaqueInvalid(c);
          }
          const token = headerToken.length > 0 ? headerToken : formToken;
          if (!PROJECT_WORK_ORDER_TOKEN_PATTERN.test(token)) {
            return workOrderOpaqueInvalid(c);
          }
          const file = form.file;
          const tooManyFiles = Array.isArray(file);
          let filename: unknown = null;
          let bytes: Uint8Array | null = null;
          let oversize = false;
          if (!tooManyFiles && file instanceof File) {
            filename = file.name;
            if (file.size > PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES) {
              oversize = true;
            } else {
              bytes = new Uint8Array(await file.arrayBuffer());
            }
          }
          const res = await workOrderPublicAttachmentUpload(
            runtime,
            store,
            {
              token,
              filename,
              bytes,
              oversize,
              tooManyFiles,
            },
            clientIp(c, config.TRUSTED_PROXY_HOPS),
            headerTokenAlreadyCharged ? undefined : (tokenHash) => workOrderTokenUploadLimit.take(tokenHash),
          );
          if (res.status === 'not_found') return workOrderOpaqueInvalid(c);
          if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'validation_error') return c.json({ code: res.code, message: res.message }, 422);
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/projects/work-order/submit',
      portalEdgeGuard(workOrderSubmitLimit),
      workOrderPreBodyTokenGuard(workOrderTokenSubmitLimit),
      portalBodyLimit(65536),
      async (c) => {
        try {
          const headerToken = c.req.header(WORK_ORDER_TOKEN_HEADER)?.trim() ?? '';
          const headerTokenAlreadyCharged =
            headerToken.length > 0 && PROJECT_WORK_ORDER_TOKEN_PATTERN.test(headerToken);
          const rawBody = await c.req.json().catch(() => null);
          const res = await workOrderPublicSubmit(
            runtime,
            rawBody,
            headerToken || undefined,
            clientIp(c, config.TRUSTED_PROXY_HOPS),
            headerTokenAlreadyCharged ? undefined : (tokenHash) => workOrderTokenSubmitLimit.take(tokenHash),
          );
          if (res.status === 'not_found') return workOrderOpaqueInvalid(c);
          if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          if (res.status === 'validation_error') return c.json({ code: res.code, message: res.message }, 422);
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.delete(
      '/api/projects/work-order/attachments/:id',
      portalEdgeGuard(workOrderAttachmentDeleteLimit),
      workOrderPreBodyTokenGuard(workOrderTokenAttachmentDeleteLimit),
      portalBodyLimit(2048),
      async (c) => {
        try {
          const headerToken = c.req.header(WORK_ORDER_TOKEN_HEADER)?.trim() ?? '';
          const headerTokenAlreadyCharged =
            headerToken.length > 0 && PROJECT_WORK_ORDER_TOKEN_PATTERN.test(headerToken);
          const attachmentId = c.req.param('id')?.trim() ?? '';
          const res = await workOrderPublicAttachmentDelete(
            runtime,
            store,
            { token: headerToken, attachmentId },
            headerTokenAlreadyCharged
              ? undefined
              : (tokenHash) => workOrderTokenAttachmentDeleteLimit.take(tokenHash),
          );
          if (res.status === 'not_found') return workOrderOpaqueInvalid(c);
          if (res.status === 'attachment_not_found') {
            return c.json({ code: res.code, message: res.message }, 404);
          }
          if (res.status === 'rate_limited') return roadmapRateLimited(c, res.retryAfterSeconds);
          if (res.status === 'conflict') return c.json({ code: res.code, message: res.message }, 409);
          return c.json(res.result, 200);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  // Orgless public read-only Notes share-to-web routes (#8344, Wave 17A Slice 2, ADR-0053, ADR-0062):
  // 43-char 256-bit capability token in POST JSON body only, SHA-256 lookup, uniform 404, optional 6-digit email OTP
  // HttpOnly signed session cookie, per-IP/email rate limits, 2 KB body cap, and no-store/no-referrer/noindex/nosniff/frame-ancestors 'none'.
  if (runtime.installed('notes')) {
    const noteShareSessionKey = deriveNoteShareSessionKey(deps.broker, config.AUTH_JWT_SECRET);
    const noteShareViewLimit = deps.noteShareLimits?.views ?? new RateLimiter({ perMinute: NOTE_SHARE_PUBLIC_VIEWS_PER_MINUTE });
    const noteShareOtpReqLimit =
      deps.noteShareLimits?.otpRequest ?? new RateLimiter({ perMinute: NOTE_SHARE_PUBLIC_OTP_REQUESTS_PER_MINUTE });
    const noteShareOtpEmailLimit =
      deps.noteShareLimits?.emailOtpRequest ?? new RateLimiter({ perMinute: NOTE_SHARE_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE });
    const noteShareOtpVerifyLimit =
      deps.noteShareLimits?.otpVerify ?? new RateLimiter({ perMinute: NOTE_SHARE_PUBLIC_OTP_VERIFIES_PER_MINUTE });
    const noteShareOtpVerifyEmailLimit =
      deps.noteShareLimits?.emailOtpVerify ?? new RateLimiter({ perMinute: NOTE_SHARE_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE });

    const setNoteShareSecurityHeaders = (c: Context) => {
      c.header('referrer-policy', 'no-referrer');
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
      c.header('x-robots-tag', 'noindex, nofollow');
      c.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    };

    const noteShareHttpsPublicUrl = (() => {
      try {
        return new URL(config.PUBLIC_URL).protocol === 'https:';
      } catch {
        return config.PUBLIC_URL.trim().toLowerCase().startsWith('https://');
      }
    })();

    const isNoteShareHttpsRequest = (c: Context): boolean => {
      if (noteShareHttpsPublicUrl) return true;
      try {
        return new URL(c.req.url).protocol === 'https:';
      } catch {
        return false;
      }
    };

    const noteShareBodyLimit = bodyLimit({
      maxSize: 2048,
      onError: (c) => {
        setNoteShareSecurityHeaders(c);
        return c.text('Payload Too Large', 413);
      },
    });

    const noteShareRateLimited = (c: Context, retryAfterSeconds: number) => {
      c.header('retry-after', String(retryAfterSeconds));
      return c.json(
        {
          code: 'RATE_LIMITED',
          message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau',
          retryAfterSeconds,
        },
        429,
      );
    };

    const noteShareEdgeGuard = (ipLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      setNoteShareSecurityHeaders(c);
      if (c.req.query('token') !== undefined) {
        return c.json({ code: 'NOTE_SHARE_QUERY_TOKEN_FORBIDDEN', message: 'Credentials must not be passed in URL query parameters' }, 400);
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        return noteShareRateLimited(c, decision.retryAfterSeconds);
      }
      await next();
    };

    const noteShareOpaqueInvalid = (c: Context) =>
      c.json(
        {
          code: 'NOTE_SHARE_LINK_INVALID',
          message: 'Liên kết ghi chú không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
        },
        404,
      );

    app.post('/api/notes/share/view', noteShareEdgeGuard(noteShareViewLimit), noteShareBodyLimit, async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const verifiedSession = verifyNoteShareSessionForBody(
          rawBody,
          c.req.header(NOTE_SHARE_SESSION_HEADER),
          c.req.header('cookie'),
          noteShareSessionKey,
        );
        const view = await noteShareView(runtime, rawBody, verifiedSession?.emailHash ?? null);
        if (verifiedSession && (!view || view.requiresEmailOtp)) {
          c.header('set-cookie', formatClearNoteShareSessionCookie(isNoteShareHttpsRequest(c)));
        }
        return view ? c.json(view) : noteShareOpaqueInvalid(c);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/notes/share/otp/request', noteShareEdgeGuard(noteShareOtpReqLimit), noteShareBodyLimit, async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await noteShareOtpRequest(
          runtime,
          rawBody,
          clientIp(c, config.TRUSTED_PROXY_HOPS),
          (bucket) => noteShareOtpEmailLimit.take(bucket),
        );
        if (res.status === 'not_found') return noteShareOpaqueInvalid(c);
        if (res.status === 'rate_limited') return noteShareRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/notes/share/otp/verify', noteShareEdgeGuard(noteShareOtpVerifyLimit), noteShareBodyLimit, async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const res = await noteShareOtpVerify(
          runtime,
          rawBody,
          clientIp(c, config.TRUSTED_PROXY_HOPS),
          noteShareSessionKey,
          (bucket) => noteShareOtpVerifyEmailLimit.take(bucket),
        );
        if (res.status === 'not_found') return noteShareOpaqueInvalid(c);
        if (res.status === 'rate_limited') return noteShareRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        if (res.status === 'ok') {
          c.header(
            'set-cookie',
            formatNoteShareSessionSetCookie(res.cookie.value, res.cookie.maxAgeSeconds, isNoteShareHttpsRequest(c)),
          );
          return c.json(res.result, 200);
        }
        return c.json({ verified: false, reason: 'invalid' }, 401);
      } catch (error) {
        return problem(c, error);
      }
    });

    // Orgless public read-only Multi-Page Wiki Notebook share routes (#10619, Wave 34D Slice 1, ADR-0053, ADR-0062):
    // 43-char 256-bit capability token in x-ludy-wiki-token header or POST JSON body (never ?token= query param),
    // isolated HKDF session key (ws1.) + HttpOnly cookie scoped to Path=/api/notes/wiki, uniform 404, per-IP/token/email limits.
    const wikiShareSessionKey = deriveWikiShareSessionKey(deps.broker, config.AUTH_JWT_SECRET);
    const wikiShareViewLimit = deps.wikiShareLimits?.views ?? new RateLimiter({ perMinute: WIKI_SHARE_PUBLIC_VIEWS_PER_MINUTE });
    const wikiShareTokenViewLimit =
      deps.wikiShareLimits?.tokenViews ?? new RateLimiter({ perMinute: WIKI_SHARE_PUBLIC_TOKEN_VIEWS_PER_MINUTE });
    const wikiShareOtpReqLimit =
      deps.wikiShareLimits?.otpRequest ?? new RateLimiter({ perMinute: WIKI_SHARE_PUBLIC_OTP_REQUESTS_PER_MINUTE });
    const wikiShareTokenOtpReqLimit =
      deps.wikiShareLimits?.tokenOtpRequest ?? new RateLimiter({ perMinute: WIKI_SHARE_PUBLIC_OTP_REQUESTS_PER_MINUTE * 4 });
    const wikiShareOtpEmailLimit =
      deps.wikiShareLimits?.emailOtpRequest ?? new RateLimiter({ perMinute: WIKI_SHARE_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE });
    const wikiShareOtpVerifyLimit =
      deps.wikiShareLimits?.otpVerify ?? new RateLimiter({ perMinute: WIKI_SHARE_PUBLIC_OTP_VERIFIES_PER_MINUTE });
    const wikiShareTokenOtpVerifyLimit =
      deps.wikiShareLimits?.tokenOtpVerify ?? new RateLimiter({ perMinute: WIKI_SHARE_PUBLIC_OTP_VERIFIES_PER_MINUTE * 4 });
    const wikiShareOtpVerifyEmailLimit =
      deps.wikiShareLimits?.emailOtpVerify ?? new RateLimiter({ perMinute: WIKI_SHARE_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE });

    const wikiShareEdgeGuard = (ipLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      setNoteShareSecurityHeaders(c);
      if (c.req.query('token') !== undefined) {
        return c.json({ code: 'WIKI_SHARE_QUERY_TOKEN_FORBIDDEN', message: 'Credentials must not be passed in URL query parameters' }, 400);
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        return noteShareRateLimited(c, decision.retryAfterSeconds);
      }
      await next();
    };

    const wikiShareOpaqueInvalid = (c: Context) =>
      c.json(
        {
          code: 'WIKI_SHARE_LINK_INVALID',
          message: 'Liên kết tài liệu wiki không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
        },
        404,
      );

    const wikiShareTokenMismatch = (c: Context) =>
      c.json(
        {
          code: 'WIKI_SHARE_TOKEN_MISMATCH',
          message: 'Mã truy cập không khớp giữa header và nội dung yêu cầu',
        },
        400,
      );

    app.post('/api/notes/wiki/view', wikiShareEdgeGuard(wikiShareViewLimit), noteShareBodyLimit, async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const extracted = extractWikiBodyWithToken(rawBody, c.req.header(NOTEBOOK_SHARE_TOKEN_HEADER));
        if (extracted.status === 'mismatch') return wikiShareTokenMismatch(c);
        const verifiedSession = verifyWikiShareSessionForBody(
          extracted.body,
          c.req.header(NOTEBOOK_SHARE_SESSION_HEADER),
          c.req.header('cookie'),
          wikiShareSessionKey,
        );
        const res = await wikiShareView(
          runtime,
          extracted.body,
          verifiedSession?.emailHash ?? null,
          (bucket) => wikiShareTokenViewLimit.take(bucket),
        );
        if (res.status === 'rate_limited') return noteShareRateLimited(c, res.retryAfterSeconds);
        if (verifiedSession && (res.status !== 'ok' || res.view.requiresEmailOtp)) {
          c.header('set-cookie', formatClearWikiShareSessionCookie(isNoteShareHttpsRequest(c)));
        }
        return res.status === 'ok' ? c.json(res.view) : wikiShareOpaqueInvalid(c);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/notes/wiki/otp/request', wikiShareEdgeGuard(wikiShareOtpReqLimit), noteShareBodyLimit, async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const extracted = extractWikiBodyWithToken(rawBody, c.req.header(NOTEBOOK_SHARE_TOKEN_HEADER));
        if (extracted.status === 'mismatch') return wikiShareTokenMismatch(c);
        const res = await wikiShareOtpRequest(
          runtime,
          extracted.body,
          clientIp(c, config.TRUSTED_PROXY_HOPS),
          (bucket) => wikiShareOtpEmailLimit.take(bucket),
          (bucket) => wikiShareTokenOtpReqLimit.take(bucket),
        );
        if (res.status === 'not_found') return wikiShareOpaqueInvalid(c);
        if (res.status === 'rate_limited') return noteShareRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        return c.json(res.result);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/api/notes/wiki/otp/verify', wikiShareEdgeGuard(wikiShareOtpVerifyLimit), noteShareBodyLimit, async (c) => {
      try {
        const rawBody = await c.req.json().catch(() => null);
        const extracted = extractWikiBodyWithToken(rawBody, c.req.header(NOTEBOOK_SHARE_TOKEN_HEADER));
        if (extracted.status === 'mismatch') return wikiShareTokenMismatch(c);
        const res = await wikiShareOtpVerify(
          runtime,
          extracted.body,
          clientIp(c, config.TRUSTED_PROXY_HOPS),
          wikiShareSessionKey,
          (bucket) => wikiShareOtpVerifyEmailLimit.take(bucket),
          (bucket) => wikiShareTokenOtpVerifyLimit.take(bucket),
        );
        if (res.status === 'not_found') return wikiShareOpaqueInvalid(c);
        if (res.status === 'rate_limited') return noteShareRateLimited(c, res.retryAfterSeconds);
        if (res.status === 'validation_error') return c.json({ code: 'VALIDATION', message: res.message }, 422);
        if (res.status === 'ok') {
          c.header(
            'set-cookie',
            formatWikiShareSessionSetCookie(res.cookie.value, res.cookie.maxAgeSeconds, isNoteShareHttpsRequest(c)),
          );
          return c.json(res.result, 200);
        }
        return c.json({ verified: false, reason: 'invalid' }, 401);
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Orgless opt-in HR public careers portal routes (#5383, Stage 7F, ADR-0053, #203):
  // zero CAPTCHA, enforces org_app_on + billing entitlement + published open job opening -> identical opaque 404,
  // mandatory Vietnam PDPL (91/2025/QH15) consent, per-IP and per-opening rate limits, and magic-byte verified CV upload.
  if (runtime.installed('hr')) {
    const careersViewLimit = deps.careersLimits?.views ?? new RateLimiter({ perMinute: CAREERS_PUBLIC_VIEWS_PER_MINUTE });
    const careersApplyLimit = deps.careersLimits?.applies ?? new RateLimiter({ perMinute: CAREERS_PUBLIC_APPLIES_PER_MINUTE });
    const careersOpeningLimit = deps.careersLimits?.openingApplies ?? new RateLimiter({ perMinute: CAREERS_OPENING_APPLIES_PER_MINUTE });
    const careersCvUploads = deps.careersLimits?.cvUploads ?? new ConcurrencyLimiter({ total: 4, perKey: 2 });
    const interviewBookingViewLimit =
      deps.careersLimits?.interviewBookingViews ?? new RateLimiter({ perMinute: INTERVIEW_BOOKING_VIEWS_PER_MINUTE });
    const interviewBookingBookLimit =
      deps.careersLimits?.interviewBookingBooks ?? new RateLimiter({ perMinute: INTERVIEW_BOOKING_BOOKS_PER_MINUTE });
    const preboardingViewLimit =
      deps.careersLimits?.preboardingViews ?? new RateLimiter({ perMinute: PREBOARDING_VIEWS_PER_MINUTE });
    const preboardingSubmitLimit =
      deps.careersLimits?.preboardingSubmits ?? new RateLimiter({ perMinute: PREBOARDING_SUBMITS_PER_MINUTE });
    const preboardingOcrLimit =
      deps.careersLimits?.preboardingOcr ?? new RateLimiter({ perMinute: PREBOARDING_OCR_PER_MINUTE });

    const setCareersSecurityHeaders = (c: Context) => {
      c.header('referrer-policy', 'no-referrer');
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
      c.header('x-robots-tag', 'noindex, nofollow');
    };

    const careersBodyLimit = (maxSize: number) =>
      bodyLimit({
        maxSize,
        onError: (c) => {
          setCareersSecurityHeaders(c);
          return c.json({ code: 'HR_CV_TOO_LARGE', message: 'Hồ sơ đính kèm vượt quá giới hạn dung lượng cho phép (10 MB)' }, 413);
        },
      });

    const careersEdgeGuard = (ipLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      setCareersSecurityHeaders(c);
      if (c.req.query('token') !== undefined || c.req.query('access_token') !== undefined) {
        return c.json({ code: 'CAREERS_QUERY_TOKEN_FORBIDDEN', message: 'Credentials must not be passed in URL query parameters' }, 400);
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      await next();
    };

    const careersOpaqueNotFound = (c: Context) => c.json({ code: 'NOT_FOUND', message: 'Not found' }, 404);

    const parseCareersFormBody = (form: FormData): { body: unknown; invalidEncoding?: boolean } => {
      const payloadField = form.get('payload');
      if (typeof payloadField === 'string') {
        try {
          return { body: JSON.parse(payloadField) as unknown };
        } catch {
          return { body: null, invalidEncoding: true };
        }
      }
      const rawSkills = form.get('matchedSkills');
      let matchedSkills: string[] | undefined;
      if (typeof rawSkills === 'string' && rawSkills.trim().length > 0) {
        if (rawSkills.trim().startsWith('[')) {
          try {
            const parsed = JSON.parse(rawSkills) as unknown;
            if (Array.isArray(parsed)) {
              matchedSkills = parsed.filter((item): item is string => typeof item === 'string');
            }
          } catch {
            return { body: null, invalidEncoding: true };
          }
        } else {
          matchedSkills = rawSkills
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
      }
      const rawYears = form.get('yearsExperience');
      const yearsExperience =
        typeof rawYears === 'string' && rawYears.trim().length > 0 ? Number(rawYears.trim()) : undefined;
      const rawConsent = form.get('pdplConsent');
      const pdplConsent =
        rawConsent === 'true' || rawConsent === '1' || rawConsent === 'on'
          ? true
          : rawConsent === 'false' || rawConsent === '0'
            ? false
            : undefined;
      const strOrNull = (key: string): string | null | undefined => {
        const val = form.get(key);
        if (typeof val !== 'string') return undefined;
        const trimmed = val.trim();
        return trimmed.length > 0 ? trimmed : null;
      };
      const resolvedRef = strOrNull('referredByEmployeeId') ?? strOrNull('referrerEmployeeId');
      return {
        body: {
          displayName: typeof form.get('displayName') === 'string' ? (form.get('displayName') as string) : '',
          email: typeof form.get('email') === 'string' ? (form.get('email') as string) : '',
          ...(strOrNull('phone') !== undefined ? { phone: strOrNull('phone') } : {}),
          ...(yearsExperience !== undefined ? { yearsExperience } : {}),
          ...(matchedSkills !== undefined ? { matchedSkills } : {}),
          ...(strOrNull('expectedWage') !== undefined ? { expectedWage: strOrNull('expectedWage') } : {}),
          ...(strOrNull('notes') !== undefined ? { notes: strOrNull('notes') } : {}),
          ...(resolvedRef !== undefined ? { referredByEmployeeId: resolvedRef } : {}),
          ...(pdplConsent !== undefined ? { pdplConsent } : {}),
        },
      };
    };

    app.get('/api/hr/careers/:orgSlug', careersEdgeGuard(careersViewLimit), async (c) => {
      try {
        const orgSlug = c.req.param('orgSlug');
        const res = await runPublicCareersView(runtime, roadmapBilling, orgSlug);
        if (res.status === 'not_found') return careersOpaqueNotFound(c);
        return c.json(res.view);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post(
      '/api/hr/careers/:orgSlug/:openingId/apply',
      careersEdgeGuard(careersApplyLimit),
      careersBodyLimit(CAREERS_CV_MAX_BYTES + 256 * 1024),
      async (c) => {
        try {
          const orgSlug = c.req.param('orgSlug');
          const openingId = c.req.param('openingId');
          const contentType = (c.req.header('content-type') ?? '').toLowerCase();
          let rawInput: CareersApplyRawInput;

          if (contentType.startsWith('application/json')) {
            const rawText = await c.req.text();
            if (Buffer.byteLength(rawText, 'utf8') > CAREERS_JSON_MAX_BYTES) {
              return c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Dữ liệu hồ sơ vượt quá giới hạn cho phép' }, 413);
            }
            try {
              rawInput = { body: JSON.parse(rawText) as unknown };
            } catch {
              rawInput = { body: null, invalidEncoding: true };
            }
          } else if (contentType.startsWith('multipart/form-data')) {
            const release = careersCvUploads.tryAcquire(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
            if (!release) {
              c.header('retry-after', '5');
              return c.json(
                { code: 'UPLOAD_BUSY', message: 'Hệ thống đang xử lý nhiều tệp CV cùng lúc, hãy thử lại sau giây lát' },
                503,
              );
            }
            try {
              const form = await c.req.formData().catch(() => null);
              if (!form) {
                rawInput = { body: null, invalidEncoding: true };
              } else {
                const parsedBody = parseCareersFormBody(form);
                const cvPart = form.get('cv');
                if (cvPart instanceof File && cvPart.size > 0) {
                  if (cvPart.size > CAREERS_CV_MAX_BYTES) {
                    rawInput = { body: parsedBody.body, oversizeCv: true };
                  } else {
                    const bytes = new Uint8Array(await cvPart.arrayBuffer());
                    rawInput = {
                      body: parsedBody.body,
                      invalidEncoding: parsedBody.invalidEncoding,
                      cv: {
                        filename: cvPart.name || 'cv.pdf',
                        declaredMimeType: cvPart.type || null,
                        bytes,
                      },
                    };
                  }
                } else {
                  rawInput = { body: parsedBody.body, invalidEncoding: parsedBody.invalidEncoding };
                }
              }
            } finally {
              release();
            }
          } else {
            rawInput = { body: null, unsupportedMediaType: true };
          }

          const res = await runPublicCareersApply(
            runtime,
            store,
            roadmapBilling,
            orgSlug,
            openingId,
            rawInput,
            (bucket) => careersOpeningLimit.take(bucket),
          );
          if (res.status === 'not_found') return careersOpaqueNotFound(c);
          if (res.status === 'rate_limited') {
            c.header('retry-after', String(res.retryAfterSeconds));
            return c.json(
              { code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: res.retryAfterSeconds },
              429,
            );
          }
          return c.json(res.result, 201);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Stage 9D (#6012): 1-time candidate interview slot-picker capability endpoints (zero CAPTCHA, token in POST body only).
    app.post(
      '/api/hr/interview-booking/view',
      careersEdgeGuard(interviewBookingViewLimit),
      bodyLimit({ maxSize: INTERVIEW_BOOKING_JSON_MAX_BYTES }),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const res = await runPublicInterviewBookingView(runtime, roadmapBilling, body);
          if (res.status === 'not_found') {
            return c.json(
              { code: 'HR_INTERVIEW_BOOKING_INVALID', message: 'Liên kết đặt lịch phỏng vấn không hợp lệ, đã được sử dụng hoặc đã hết hạn' },
              404,
            );
          }
          return c.json(res.view);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/hr/interview-booking/book',
      careersEdgeGuard(interviewBookingBookLimit),
      bodyLimit({ maxSize: INTERVIEW_BOOKING_JSON_MAX_BYTES }),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const res = await runPublicInterviewBookingBook(runtime, roadmapBilling, body);
          if (res.status === 'not_found') {
            return c.json(
              { code: 'HR_INTERVIEW_BOOKING_INVALID', message: 'Liên kết đặt lịch phỏng vấn không hợp lệ, đã được sử dụng hoặc đã hết hạn' },
              404,
            );
          }
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Stage 17B (#7795): 1-time public pre-boarding portal capability endpoints (zero CAPTCHA, token in POST body only).
    app.post(
      '/api/hr/preboarding/view',
      careersEdgeGuard(preboardingViewLimit),
      bodyLimit({ maxSize: PREBOARDING_VIEW_JSON_MAX_BYTES }),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const res = await runPublicPreboardingView(runtime, roadmapBilling, body);
          if (res.status === 'not_found') {
            return c.json(
              { code: 'HR_PREBOARDING_INVALID', message: 'Liên kết tiếp nhận nhân viên không hợp lệ, đã được sử dụng hoặc đã hết hạn' },
              404,
            );
          }
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/hr/preboarding/submit',
      careersEdgeGuard(preboardingSubmitLimit),
      bodyLimit({ maxSize: PREBOARDING_SUBMIT_JSON_MAX_BYTES }),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const preboardingBroker = deps.broker ?? createCredentialBroker(config);
          const res = await runPublicPreboardingSubmit(runtime, roadmapBilling, preboardingBroker, body);
          if (res.status === 'not_found') {
            return c.json(
              { code: 'HR_PREBOARDING_INVALID', message: 'Liên kết tiếp nhận nhân viên không hợp lệ, đã được sử dụng hoặc đã hết hạn' },
              404,
            );
          }
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/hr/preboarding/ocr-id',
      careersEdgeGuard(preboardingOcrLimit),
      bodyLimit({ maxSize: PREBOARDING_OCR_JSON_MAX_BYTES }),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const res = await runPublicPreboardingOcrId(runtime, roadmapBilling, deps.extract, body);
          if (res.status === 'not_found') {
            return c.json(
              { code: 'HR_PREBOARDING_INVALID', message: 'Liên kết tiếp nhận nhân viên không hợp lệ, đã được sử dụng hoặc đã hết hạn' },
              404,
            );
          }
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    // Stage 38B S38B-2 (#10095): Paired shared-device kiosk HTTP edge (POST only, header/body token, opaque 404).
    const kioskStatusIpLimit = deps.kioskLimits?.statusIp ?? new RateLimiter({ perMinute: KIOSK_STATUS_PER_MINUTE });
    const kioskStatusDeviceLimit = deps.kioskLimits?.statusDevice ?? new RateLimiter({ perMinute: KIOSK_STATUS_PER_MINUTE });
    const kioskQrIpLimit = deps.kioskLimits?.qrIp ?? new RateLimiter({ perMinute: KIOSK_QR_PER_MINUTE });
    const kioskQrDeviceLimit = deps.kioskLimits?.qrDevice ?? new RateLimiter({ perMinute: KIOSK_QR_PER_MINUTE });
    const kioskPunchIpLimit = deps.kioskLimits?.punchIp ?? new RateLimiter({ perMinute: KIOSK_PUNCH_PER_MINUTE });
    const kioskPunchDeviceLimit = deps.kioskLimits?.punchDevice ?? new RateLimiter({ perMinute: KIOSK_PUNCH_PER_MINUTE });
    const kioskOfflineSyncIpLimit = deps.kioskLimits?.offlineSyncIp ?? new RateLimiter({ perMinute: KIOSK_OFFLINE_SYNC_PER_MINUTE });
    const kioskOfflineSyncDeviceLimit = deps.kioskLimits?.offlineSyncDevice ?? new RateLimiter({ perMinute: KIOSK_OFFLINE_SYNC_PER_MINUTE });

    const kioskEdgeGuard = (ipLimit: RateLimiter): MiddlewareHandler => async (c, next) => {
      setCareersSecurityHeaders(c);
      if (
        c.req.query('token') !== undefined ||
        c.req.query('kioskToken') !== undefined ||
        c.req.query('kiosk_token') !== undefined ||
        c.req.query('access_token') !== undefined
      ) {
        return c.json(
          { code: 'HR_KIOSK_QUERY_TOKEN_FORBIDDEN', message: 'Kiosk credentials must not be passed in URL query parameters' },
          400,
        );
      }
      const decision = ipLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!decision.allowed) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          { code: 'RATE_LIMITED', message: 'Thiết bị gửi quá nhiều yêu cầu, vui lòng thử lại sau', retryAfterSeconds: decision.retryAfterSeconds },
          429,
        );
      }
      await next();
    };

    const kioskBodyLimit = (maxSize: number) =>
      bodyLimit({
        maxSize,
        onError: (c) => {
          setCareersSecurityHeaders(c);
          return c.json({ code: 'HR_KIOSK_PAYLOAD_TOO_LARGE', message: 'Kích thước dữ liệu gửi từ kiosk vượt giới hạn cho phép' }, 413);
        },
      });

    const enforceKioskDeviceLimit = (c: Context, deviceLimit: RateLimiter, rawToken: string | null) => {
      if (!rawToken) return null;
      const decision = deviceLimit.take(hashKioskDeviceToken(rawToken));
      if (!decision.allowed) {
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json(
          { code: 'RATE_LIMITED', message: 'Thiết bị kiosk gửi quá nhiều yêu cầu, vui lòng thử lại sau', retryAfterSeconds: decision.retryAfterSeconds },
          429,
        );
      }
      return null;
    };

    app.post(
      '/api/hr/kiosk/status',
      kioskEdgeGuard(kioskStatusIpLimit),
      kioskBodyLimit(KIOSK_STATUS_MAX_BYTES),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const rawToken = extractKioskDeviceToken(c.req.header(HR_KIOSK_TOKEN_HEADER), body);
          const limited = enforceKioskDeviceLimit(c, kioskStatusDeviceLimit, rawToken);
          if (limited) return limited;
          const res = await runKioskStatus(runtime, roadmapBilling, rawToken);
          if (res.status === 'not_found') return careersOpaqueNotFound(c);
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/hr/kiosk/qr',
      kioskEdgeGuard(kioskQrIpLimit),
      kioskBodyLimit(KIOSK_QR_MAX_BYTES),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const rawToken = extractKioskDeviceToken(c.req.header(HR_KIOSK_TOKEN_HEADER), body);
          const limited = enforceKioskDeviceLimit(c, kioskQrDeviceLimit, rawToken);
          if (limited) return limited;
          const res = await runKioskQr(runtime, roadmapBilling, rawToken);
          if (res.status === 'not_found') return careersOpaqueNotFound(c);
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/hr/kiosk/punch',
      kioskEdgeGuard(kioskPunchIpLimit),
      kioskBodyLimit(KIOSK_PUNCH_MAX_BYTES),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const rawToken = extractKioskDeviceToken(c.req.header(HR_KIOSK_TOKEN_HEADER), body);
          const limited = enforceKioskDeviceLimit(c, kioskPunchDeviceLimit, rawToken);
          if (limited) return limited;
          const res = await runKioskPunch(runtime, roadmapBilling, rawToken, body);
          if (res.status === 'not_found') return careersOpaqueNotFound(c);
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );

    app.post(
      '/api/hr/kiosk/offline-sync',
      kioskEdgeGuard(kioskOfflineSyncIpLimit),
      kioskBodyLimit(KIOSK_OFFLINE_SYNC_MAX_BYTES),
      async (c) => {
        try {
          const body = await c.req.json().catch(() => null);
          const rawToken = extractKioskDeviceToken(c.req.header(HR_KIOSK_TOKEN_HEADER), body);
          const limited = enforceKioskDeviceLimit(c, kioskOfflineSyncDeviceLimit, rawToken);
          if (limited) return limited;
          const res = await runKioskOfflineSync(runtime, roadmapBilling, rawToken, body);
          if (res.status === 'not_found') return careersOpaqueNotFound(c);
          return c.json(res.result);
        } catch (error) {
          return problem(c, error);
        }
      },
    );
  }

  // The client review page (#589): no account, the link's token is the only credential. It comes in the body, never the
  // URL, so it stays out of access logs; each client address has a small budget, and an unknown, revoked or expired
  // link answers like a malformed one.
  // Hosted Email signup forms (/-/f/:form) and double opt-in confirmation (/-/f/confirm/:token) (#542, Email E5).
  if (runtime.installed('email')) {
    const emailViews = new RateLimiter({ perMinute: EMAIL_SIGNUP_VIEWS_PER_MINUTE });
    const emailSubmits = new RateLimiter({ perMinute: EMAIL_SIGNUP_SUBMITS_PER_MINUTE });
    const emailPerForm = new RateLimiter({ perMinute: EMAIL_SIGNUP_PER_FORM_PER_MINUTE });
    const emailTurnstile = deps.turnstile !== undefined ? deps.turnstile : config.TURNSTILE_SECRET ? createTurnstileVerifier(config.TURNSTILE_SECRET) : null;
    const emailTurnstileSiteKey = emailTurnstile ? (config.TURNSTILE_SITE_KEY ?? null) : null;
    const emailBudget = (c: Context, bucket: RateLimiter, key = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS))) => {
      const decision = bucket.take(key);
      if (decision.allowed) return null;
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      c.header('retry-after', String(decision.retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
    };
    const emailNotFound = (c: Context) =>
      c.text('Không tìm thấy trang này', 404, {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex',
      });
    const emailPageHeaders = (
      withTurnstile: boolean,
      opts?: { embedOrigins?: readonly string[] | null | undefined; scriptNonce?: string | null | undefined },
    ) => ({
      'content-security-policy': emailSignupPageCsp(withTurnstile, opts),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    });

    app.get('/-/f/confirm/:token', async (c) => {
      const limited = emailBudget(c, emailViews);
      if (limited) return limited;
      try {
        const token = c.req.param('token');
        const valid = await emailSignupConfirmView(runtime, token);
        if (!valid) return emailNotFound(c);
        return c.html(renderSignupConfirmPromptPage({ token, brand: config.BRAND_NAME }), 200, emailPageHeaders(false));
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/-/f/confirm/:token', bodyLimit({ maxSize: 1024 }), async (c) => {
      const limited = emailBudget(c, emailSubmits);
      if (limited) return limited;
      c.header('cache-control', 'no-store');
      try {
        const result = await emailSignupConfirmCommit(runtime, c.req.param('token'));
        if (!result) return emailNotFound(c);
        const wantsJson = c.req.header('accept')?.includes('application/json');
        if (wantsJson) {
          return c.json(
            { confirmed: result.confirmed, topic_name: result.topic_name, org_name: result.org_name },
            result.confirmed ? 200 : 409,
          );
        }
        const safeRedirect = result.confirmed ? (result.redirect_url ?? null) : null;
        const scriptNonce = safeRedirect ? generateSignupScriptNonce() : null;
        return c.html(
          renderSignupConfirmResultPage({
            confirmed: result.confirmed,
            topicName: result.topic_name,
            orgName: result.org_name,
            brand: config.BRAND_NAME,
            redirectUrl: safeRedirect,
            scriptNonce,
          }),
          result.confirmed ? 200 : 409,
          emailPageHeaders(false, { scriptNonce }),
        );
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/-/f/:form', async (c) => {
      const limited = emailBudget(c, emailViews);
      if (limited) return limited;
      try {
        const form = await emailSignupFormView(runtime, c.req.param('form'));
        if (!form) return emailNotFound(c);
        const pageUtm = extractUtmFromUrl(c.req.url, c.req.header('referer'));
        const embedRequested = c.req.query('embed') === '1';
        if (embedRequested) {
          const embedOrigins = form.embedEnabled ? validatedEmbedOrigins(form.embedAllowedOrigins) : [];
          if (embedOrigins.length === 0) {
            return c.text('Biểu mẫu này chưa bật chế độ nhúng website.', 403, emailPageHeaders(false));
          }
          const scriptNonce = generateSignupScriptNonce();
          return c.html(
            renderSignupFormPage({
              form,
              brand: config.BRAND_NAME,
              turnstileSiteKey: emailTurnstileSiteKey,
              embed: true,
              scriptNonce,
              utm: pageUtm,
            }),
            200,
            emailPageHeaders(Boolean(emailTurnstileSiteKey), { embedOrigins, scriptNonce }),
          );
        }
        return c.html(
          renderSignupFormPage({ form, brand: config.BRAND_NAME, turnstileSiteKey: emailTurnstileSiteKey, utm: pageUtm }),
          200,
          emailPageHeaders(Boolean(emailTurnstileSiteKey)),
        );
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/-/f/:form', bodyLimit({ maxSize: 6144 }), async (c) => {
      const slug = c.req.param('form');
      const limited = emailBudget(c, emailSubmits) ?? emailBudget(c, emailPerForm, `form:${slug}`);
      if (limited) return limited;
      c.header('cache-control', 'no-store');
      const contentType = c.req.header('content-type') ?? '';
      const isJson = contentType.includes('application/json');
      const embedRequested = c.req.query('embed') === '1';
      try {
        if (embedRequested && !isJson) {
          const preForm = await emailSignupFormView(runtime, slug);
          if (!preForm) return emailNotFound(c);
          const preOrigins = preForm.embedEnabled ? validatedEmbedOrigins(preForm.embedAllowedOrigins) : [];
          if (preOrigins.length === 0) {
            return c.text('Biểu mẫu này chưa bật chế độ nhúng website.', 403, emailPageHeaders(false));
          }
        }
        let email = '';
        let name: string | null = null;
        let phone: string | null = null;
        let company: string | null = null;
        let formVersion: string | undefined;
        let turnstileToken: unknown;
        let bodyUtm = sanitizePublicUtmPayload(null);
        if (isJson) {
          const body: unknown = await c.req.json().catch(() => null);
          if (body && typeof body === 'object') {
            const obj = body as Record<string, unknown>;
            if (typeof obj.email === 'string') email = obj.email;
            if (typeof obj.name === 'string') name = obj.name;
            if (typeof obj.phone === 'string') phone = obj.phone;
            if (typeof obj.company === 'string') company = obj.company;
            if (obj.formVersion !== undefined) formVersion = typeof obj.formVersion === 'string' ? obj.formVersion : '';
            turnstileToken = obj.turnstile;
            bodyUtm = sanitizePublicUtmPayload(obj);
          }
        } else {
          const body = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
          if (typeof body.email === 'string') email = body.email;
          if (typeof body.name === 'string') name = body.name;
          if (typeof body.phone === 'string') phone = body.phone;
          if (typeof body.company === 'string') company = body.company;
          if (body.formVersion !== undefined) formVersion = typeof body.formVersion === 'string' ? body.formVersion : '';
          turnstileToken = body['cf-turnstile-response'] ?? body.turnstile;
          bodyUtm = sanitizePublicUtmPayload(body);
        }
        if (emailTurnstile) {
          const ip = clientIp(c, config.TRUSTED_PROXY_HOPS);
          if (typeof turnstileToken !== 'string' || !(await emailTurnstile(turnstileToken, ip))) {
            if (isJson) {
              return c.json({ code: 'SIGNUP_CHECK_FAILED', message: 'Chưa xác minh được bạn không phải máy, hãy thử lại' }, 403);
            }
            return c.text('Chưa xác minh được bạn không phải máy, hãy thử lại.', 403, emailPageHeaders(false));
          }
        }
        const metaSha256 = requestMetaSha256(clientIp(c, config.TRUSTED_PROXY_HOPS), c.req.header('user-agent'));
        const signupUtm = mergePublicUtm(bodyUtm, extractUtmFromUrl(c.req.url, c.req.header('referer')));
        const submitted = await emailSignupFormSubmit(runtime, {
          slug,
          email,
          name,
          phone,
          company,
          metaSha256,
          expectedFormVersion: isJson ? formVersion : (formVersion ?? ''),
          mailer: deps.mailer,
          publicUrl: config.PUBLIC_URL,
          utm: signupUtm,
        });
        if (!submitted) return emailNotFound(c);
        if (isJson) {
          return c.json({ status: submitted.status, doubleOptIn: submitted.doubleOptIn }, submitted.doubleOptIn ? 202 : 200);
        }
        const form = await emailSignupFormView(runtime, slug);
        if (!form) return emailNotFound(c);
        const embedOrigins = embedRequested && form.embedEnabled ? validatedEmbedOrigins(form.embedAllowedOrigins) : [];
        const useEmbed = embedRequested && embedOrigins.length > 0;
        const needsRedirectScript = !submitted.doubleOptIn && Boolean(form.redirectUrl);
        const scriptNonce = useEmbed || needsRedirectScript ? generateSignupScriptNonce() : null;
        return c.html(
          renderSignupFormPage({
            form,
            brand: config.BRAND_NAME,
            submitted: { status: submitted.status, doubleOptIn: submitted.doubleOptIn },
            embed: useEmbed,
            scriptNonce,
          }),
          submitted.doubleOptIn ? 202 : 200,
          emailPageHeaders(false, { embedOrigins: useEmbed ? embedOrigins : null, scriptNonce }),
        );
      } catch (error) {
        if (!isJson && error instanceof DomainError && (error.code === 'INVALID_EMAIL' || error.code === 'VALIDATION' || error.code === 'SIGNUP_FORM_VERSION_CHANGED')) {
          const form = await emailSignupFormView(runtime, slug);
          if (!form) return emailNotFound(c);
          const embedOrigins = embedRequested && form.embedEnabled ? validatedEmbedOrigins(form.embedAllowedOrigins) : [];
          const useEmbed = embedRequested && embedOrigins.length > 0;
          const scriptNonce = useEmbed ? generateSignupScriptNonce() : null;
          return c.html(
            renderSignupFormPage({
              form,
              brand: config.BRAND_NAME,
              turnstileSiteKey: emailTurnstileSiteKey,
              embed: useEmbed,
              scriptNonce,
              ...(error.code === 'SIGNUP_FORM_VERSION_CHANGED' ? { staleForm: true } : { errorMessage: error.message }),
            }),
            error.code === 'SIGNUP_FORM_VERSION_CHANGED' ? 409 : 422,
            emailPageHeaders(Boolean(emailTurnstileSiteKey), { embedOrigins: useEmbed ? embedOrigins : null, scriptNonce }),
          );
        }
        return problem(c, error);
      }
    });

    const unsubscribeKeyRing = deps.unsubscribeKeyRing ?? parseUnsubscribeKeyRing(config);
    const emailUnsubscribeViews = new RateLimiter({ perMinute: EMAIL_UNSUBSCRIBE_VIEWS_PER_MINUTE });
    const emailUnsubscribePosts = new RateLimiter({ perMinute: EMAIL_UNSUBSCRIBE_POSTS_PER_MINUTE });
    const genericUnsubscribeResponse = () =>
      new Response(renderGenericUnsubscribePage(config.BRAND_NAME), {
        status: 200,
        headers: { 'content-type': 'text/html; charset=UTF-8', ...EMAIL_UNSUBSCRIBE_HEADERS },
      });

    app.get('/-/u/:token', async (c) => {
      const limited = emailBudget(c, emailUnsubscribeViews);
      if (limited) return limited;
      try {
        const token = c.req.param('token');
        const view = await emailUnsubscribeView(runtime, token, unsubscribeKeyRing);
        if (!view) return genericUnsubscribeResponse();
        return c.html(renderUnsubscribePage({ token, state: view.state, brand: config.BRAND_NAME }), 200, EMAIL_UNSUBSCRIBE_HEADERS);
      } catch (error) {
        return problem(c, error);
      }
    });

    app.post('/-/u/:token', bodyLimit({ maxSize: UNSUBSCRIBE_PREFS_MAX_BODY }), async (c) => {
      const limited = emailBudget(c, emailUnsubscribePosts);
      if (limited) return limited;
      c.header('cache-control', 'no-store');
      try {
        const token = c.req.param('token');
        const rawBody = await c.req.parseBody({ all: true }).catch(() => ({} as Record<string, unknown>));
        const pickSingle = (value: unknown): string | null => {
          if (typeof value === 'string') return value;
          if (Array.isArray(value)) {
            const first = value.find((item): item is string => typeof item === 'string');
            return first ?? null;
          }
          return null;
        };
        const listUnsubscribe = pickSingle(rawBody['List-Unsubscribe']);
        const requestedAction = pickSingle(rawBody.action);
        let action: UnsubscribeAction | null = null;
        if (listUnsubscribe === 'One-Click' || requestedAction === 'one_click') {
          action = 'one_click';
        } else if (requestedAction === 'unsubscribe_all') {
          action = 'unsubscribe_all';
        } else if (requestedAction === 'preferences') {
          action = 'preferences';
        }
        if (!action) return genericUnsubscribeResponse();

        let optInTopicIds: string[] = [];
        let optOutTopicIds: string[] = [];
        let submittedVersion: string | null = null;
        if (action === 'preferences') {
          const current = await emailUnsubscribeView(runtime, token, unsubscribeKeyRing);
          if (!current) return genericUnsubscribeResponse();
          submittedVersion = pickSingle(rawBody.prefsVersion);
          if (submittedVersion === null || submittedVersion !== computePreferencesVersion(current.state.topics)) {
            return c.html(
              renderUnsubscribePage({ token, state: current.state, stalePreferences: true, brand: config.BRAND_NAME }),
              200,
              EMAIL_UNSUBSCRIBE_HEADERS,
            );
          }
          const currentShownIds = new Set(current.state.topics.map((t) => t.id));
          const rawShown = pickSingle(rawBody.shownTopics);
          const allowedIds =
            rawShown !== null
              ? new Set(
                  rawShown
                    .split(',')
                    .map((s) => s.trim())
                    .filter((id) => currentShownIds.has(id)),
                )
              : currentShownIds;
          const rawTopics = rawBody.topics;
          const selected = new Set(
            (Array.isArray(rawTopics) ? rawTopics : rawTopics !== undefined ? [rawTopics] : []).filter(
              (item): item is string => typeof item === 'string' && allowedIds.has(item),
            ),
          );
          optInTopicIds = [...selected];
          optOutTopicIds = [...allowedIds].filter((id) => !selected.has(id));
        }

        const applied = await emailUnsubscribeApply(runtime, {
          rawToken: token,
          keyRing: unsubscribeKeyRing,
          action,
          optInTopicIds,
          optOutTopicIds,
          ...(action === 'preferences' ? { expectedPrefsVersion: submittedVersion ?? '' } : {}),
        });
        if (!applied) return genericUnsubscribeResponse();
        return c.html(
          renderUnsubscribePage({ token, state: applied, updatedAction: applied.action, brand: config.BRAND_NAME }),
          200,
          EMAIL_UNSUBSCRIBE_HEADERS,
        );
      } catch (error) {
        if (error instanceof DomainError && error.code === 'PREFS_VERSION_CHANGED') {
          const current = await emailUnsubscribeView(runtime, c.req.param('token'), unsubscribeKeyRing);
          if (!current) return genericUnsubscribeResponse();
          return c.html(
            renderUnsubscribePage({ token: c.req.param('token'), state: current.state, stalePreferences: true, brand: config.BRAND_NAME }),
            200,
            EMAIL_UNSUBSCRIBE_HEADERS,
          );
        }
        return problem(c, error);
      }
    });

    const emailClickRedirects = new RateLimiter({ perMinute: EMAIL_CLICK_REDIRECTS_PER_MINUTE });
    app.get('/-/c/:token', async (c) => {
      if (c.req.method !== 'GET') {
        return c.text('Method not allowed', 405, EMAIL_CLICK_HEADERS);
      }
      const limited = emailBudget(c, emailClickRedirects);
      if (limited) return limited;
      for (const [header, value] of Object.entries(EMAIL_CLICK_HEADERS)) {
        c.header(header, value);
      }
      try {
        const resolved = await resolveCampaignClickRedirect(
          runtime,
          c.req.param('token'),
          unsubscribeKeyRing,
          undefined,
          c.req.header('user-agent'),
        );
        if (!resolved) {
          return c.text('Not found', 404, EMAIL_CLICK_HEADERS);
        }
        return c.redirect(resolved.targetUrl, 302);
      } catch (error) {
        return problem(c, error);
      }
    });

    const emailOpenPixels = new RateLimiter({ perMinute: EMAIL_OPEN_PIXELS_PER_MINUTE });
    app.get('/-/o/:token', async (c) => {
      if (c.req.method !== 'GET') {
        return c.text('Method not allowed', 405, { ...EMAIL_OPEN_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
      }
      const limited = emailBudget(c, emailOpenPixels);
      if (limited) return limited;
      for (const [header, value] of Object.entries(EMAIL_OPEN_HEADERS)) {
        c.header(header, value);
      }
      try {
        await recordCampaignOpen(
          runtime,
          c.req.param('token'),
          unsubscribeKeyRing,
          undefined,
          c.req.header('user-agent'),
        );
      } catch (error) {
        return problem(c, error);
      }
      return c.body(new Uint8Array(EMAIL_OPEN_PIXEL_GIF), 200, EMAIL_OPEN_HEADERS);
    });
  }

  if (runtime.installed('social')) {
    const reviewLimits = deps.reviewLimits ?? { views: new RateLimiter({ perMinute: REVIEW_VIEWS_PER_MINUTE }), answers: new RateLimiter({ perMinute: REVIEW_ANSWERS_PER_MINUTE }) };
    const reviewBudget = (c: Context, bucket: RateLimiter, key = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS))) => {
      const decision = bucket.take(key);
      if (decision.allowed) return null;
      // Behind a proxy that is not trusted, every client shares one budget: say so, as the auth and stream routes do.
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      c.header('retry-after', String(decision.retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
    };
    const setReviewSecurityHeaders = (c: Context) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-robots-tag', 'noindex, nofollow');
    };
    const reviewAnswerTokens = deps.reviewLimits?.answerTokens ?? new RateLimiter({ perMinute: REVIEW_ANSWERS_PER_TOKEN_PER_MINUTE });
    app.post('/api/review/view', bodyLimit({ maxSize: 1024 }), async (c) => {
      setReviewSecurityHeaders(c);
      const limited = reviewBudget(c, reviewLimits.views);
      if (limited) return limited;
      try {
        const view = await reviewView(runtime, await c.req.json().catch(() => null));
        return view ? c.json(view) : c.json({ code: 'REVIEW_LINK_INVALID', message: 'Liên kết duyệt không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    // A client report link (#643): the same edge as the review page, with its own budget.
    const reportLimit = deps.reportLimit ?? new RateLimiter({ perMinute: REPORT_VIEWS_PER_MINUTE });
    app.post('/api/report/view', bodyLimit({ maxSize: 1024 }), async (c) => {
      const limited = reviewBudget(c, reportLimit);
      if (limited) return limited;
      c.header('cache-control', 'no-store');
      try {
        const view = await reportView(runtime, await c.req.json().catch(() => null));
        return view ? c.json(view) : c.json({ code: 'REPORT_LINK_INVALID', message: 'Liên kết báo cáo không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    // A Social short link (#706): a redirect to the link the post went out with, counted. The same per-client budget as
    // the public pages; an unknown code is a plain 404.
    const shortLinkLimit = deps.shortLinkLimit ?? new RateLimiter({ perMinute: SHORT_LINK_HITS_PER_MINUTE });
    app.get('/l/:code', async (c) => {
      const limited = reviewBudget(c, shortLinkLimit);
      if (limited) return limited;
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      try {
        const target = await shortLinkTarget(runtime, c.req.param('code'), c.req.header('user-agent'));
        return target ? c.redirect(target, 302) : c.text('Liên kết không tồn tại hoặc đã bị gỡ', 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    // Offline-to-online campaign QR redirect (#12630, Wave H4): resolves strictly to verified internal org routes
    // (/p/<slug>, /b/<slug>, /-/b/<org>/<slug>) with sanitized offline QR UTM parameters; zero open redirects.
    const campaignQrLimit = deps.campaignQrLimit ?? new RateLimiter({ perMinute: CAMPAIGN_QR_HITS_PER_MINUTE });
    app.get('/q/:code', async (c) => {
      const limited = reviewBudget(c, campaignQrLimit);
      if (limited) return limited;
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-content-type-options', 'nosniff');
      try {
        const target = await campaignQrTarget(
          runtime,
          c.req.param('code'),
          c.req.header('user-agent'),
          config.APP_URL ? appUrl(config) : undefined,
        );
        return target ? c.redirect(target, 302) : c.text('Mã QR không tồn tại hoặc đã bị lưu trữ', 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    // An org's link-in-bio page (#707, #8199): the page, its counted links and its images, under one per-client budget.
    // Inquiry submissions (#6828, #8199) use the shared public-edge kit: per-IP burst limit with zero-third-party
    // challenge, fair per-(IP, slug) hourly share so one IP cannot exhaust the DB 30/hr cap, HTML error re-rendering
    // for browser form posts vs application/problem+json for JSON clients, and bounded concurrent image reads.
    const bioLimit = deps.bioLimit ?? new RateLimiter({ perMinute: BIO_HITS_PER_MINUTE });
    const bioInquiryLimit = deps.bioInquiryLimits?.requests ?? new RateLimiter({ perMinute: BIO_INQUIRY_REQUESTS_PER_MINUTE });
    const bioInquiryPerSlug = deps.bioInquiryLimits?.perSlug ?? new RateLimiter({ perMinute: BIO_INQUIRY_PER_SLUG_PER_MINUTE });
    const bioInquiryPerIpPerSlugHour =
      deps.bioInquiryLimits?.perIpPerSlugHour ??
      new WindowRateLimiter({
        limit: BIO_INQUIRY_PER_IP_PER_SLUG_PER_HOUR,
        windowMs: 3_600_000,
        now: deps.bioInquiryLimits?.now,
      });
    // Per-instance secret (unless injected for deterministic tests) binds challenge tokens to this instance's ChallengeStore,
    // preventing cross-replica replay of single-use tokens.
    const bioInquiryChallengeSecret = deriveEdgeChallengeSecret(deps.bioInquiryLimits?.challengeSecret);
    const bioInquiryChallengeStore = new ChallengeStore();
    // Separate render budget for HTML form error/challenge re-renders so failed inquiry POSTs never starve normal GET /b/:slug reads.
    const bioInquiryErrorRenders = new RateLimiter({ perMinute: 30 });
    const bioImageSemaphore = deps.bioImageSemaphore ?? new ConcurrencySemaphore({ maxConcurrent: BIO_IMAGE_MAX_CONCURRENT_READS });
    const notFound = (c: Context) => c.text('Không tìm thấy trang này', 404);
    const renderBioInquiryPage = async (
      slug: string,
      state: Parameters<typeof renderBioPage>[3],
    ): Promise<string | null> => {
      if (!isValidBioSlug(slug)) return null;
      const view = await bioView(runtime, slug).catch(() => null);
      if (!view || !view.inquiryEnabled) return null;
      return renderBioPage(slug, { ...view, webChatWidgetKey: null }, config.BRAND_NAME, state);
    };
    app.get('/b/:slug', async (c) => {
      const limited = reviewBudget(c, bioLimit);
      if (limited) return limited;
      try {
        const slug = c.req.param('slug');
        const view = await bioView(runtime, slug);
        if (!view) return notFound(c);
        const pageUtm = extractUtmFromUrl(c.req.url, c.req.header('referer'));
        const bioRef = sanitizeReferralCode(c.req.query('ref'));
        const inquiryState =
          c.req.query('inquiry') === 'sent'
            ? { status: 'sent' as const, utm: pageUtm, referralCode: bioRef }
            : { utm: pageUtm, referralCode: bioRef };
        return c.html(renderBioPage(slug, view, config.BRAND_NAME, inquiryState), 200, {
          'content-security-policy': bioPageCsp(Boolean(view.webChatWidgetKey)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        });
      } catch (error) {
        return problem(c, error);
      }
    });
    app.post(
      '/b/:slug/inquiry',
      bodyLimit({
        maxSize: BIO_INQUIRY_BODY_MAX,
        onError: async (c) => {
          const slug = c.req.param('slug') ?? '';
          const message = 'Nội dung gửi lên quá dài, vui lòng rút ngắn và thử lại';
          const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
          const canRenderPage = !wantsJson(c) && isValidBioSlug(slug) && bioInquiryErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage ? () => renderBioInquiryPage(slug, { error: message }) : null,
            message,
            {
              status: 413,
              code: 'TOO_LARGE',
              backHref: isValidBioSlug(slug) ? `/b/${slug}` : undefined,
              brand: config.BRAND_NAME,
            },
          );
        },
      }),
      async (c) => {
        const slug = c.req.param('slug');
        c.header('cache-control', 'no-store');
        c.header('referrer-policy', 'no-referrer');
        const isJson = wantsJson(c);
        const contentType = (c.req.header('content-type') ?? '').toLowerCase();
        let rawPayload: Record<string, unknown> | null = null;
        if (contentType.includes('application/json') || contentType.includes('+json')) {
          const parsed = await c.req.json().catch(() => null);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            rawPayload = parsed as Record<string, unknown>;
          }
        } else {
          const form = await c.req.parseBody().catch(() => null);
          if (form && typeof form === 'object') {
            const obj: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(form)) {
              if (typeof v === 'string') obj[k] = v;
            }
            rawPayload = obj;
          }
        }
        const challengeToken = typeof rawPayload?.challengeToken === 'string' ? rawPayload.challengeToken : undefined;
        const challengeAnswer = typeof rawPayload?.challengeAnswer === 'string' ? rawPayload.challengeAnswer : undefined;
        const challengeNonce = typeof rawPayload?.challengeNonce === 'string' ? rawPayload.challengeNonce : undefined;
        let inquiryPayload: unknown = rawPayload;
        if (rawPayload && ('challengeToken' in rawPayload || 'challengeAnswer' in rawPayload || 'challengeNonce' in rawPayload)) {
          const stripped: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(rawPayload)) {
            if (k !== 'challengeToken' && k !== 'challengeAnswer' && k !== 'challengeNonce') stripped[k] = v;
          }
          inquiryPayload = stripped;
        }
        const safeValues: BioInquiryFormValues = {
          ...(typeof rawPayload?.name === 'string' ? { name: rawPayload.name } : {}),
          ...(typeof rawPayload?.phone === 'string' ? { phone: rawPayload.phone } : {}),
          ...(typeof rawPayload?.message === 'string' ? { message: rawPayload.message } : {}),
          ...(rawPayload?.consent === true || rawPayload?.consent === 'on' || rawPayload?.consent === 'true' || rawPayload?.consent === '1'
            ? { consent: true }
            : {}),
        };
        const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const rl = rateLimit(c, {
          ipKey,
          target: slug,
          perIp: bioInquiryLimit,
          perTarget: bioInquiryPerSlug,
          perIpPerTarget: bioInquiryPerIpPerSlugHour,
          challenge: {
            secret: bioInquiryChallengeSecret,
            store: bioInquiryChallengeStore,
            kind: isJson ? 'pow' : 'math',
            token: challengeToken,
            answer: challengeAnswer,
            nonce: challengeNonce,
            difficulty: deps.bioInquiryLimits?.challengeDifficulty,
            nowMs: deps.bioInquiryLimits?.now?.(),
          },
          onUntrustedProxy: () => warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS),
        });
        const bioFallbackUtm = extractUtmFromUrl(c.req.url, c.req.header('referer'), new URL(c.req.url).hostname);
        const safeBioUtm = mergePublicUtm(sanitizePublicUtmPayload(rawPayload), bioFallbackUtm);
        const bioFallbackRef =
          sanitizeReferralCode(c.req.query('ref')) ?? extractReferralCodeFromUrl(c.req.header('referer'));
        const safeBioRef =
          sanitizeReferralCode(rawPayload?.referralCode ?? rawPayload?.ref) ?? bioFallbackRef;
        if (!rl.allowed) {
          const message = rl.challenge
            ? 'Bạn gửi nhiều yêu cầu liên tiếp. Vui lòng hoàn thành bước xác minh bên dưới để tiếp tục.'
            : rl.scope === 'per_ip_target_hour'
              ? 'Bạn đã đạt giới hạn gửi tin nhắn trong giờ này cho trang này, vui lòng thử lại sau.'
              : 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau';
          const canRenderPage = !isJson && Boolean(rl.challenge) && bioInquiryErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage
              ? () => renderBioInquiryPage(slug, { error: message, values: safeValues, challenge: rl.challenge, utm: safeBioUtm, referralCode: safeBioRef })
              : null,
            message,
            {
              status: 429,
              code: rl.challenge ? 'CHALLENGE_REQUIRED' : 'RATE_LIMITED',
              retryAfterSeconds: rl.retryAfterSeconds,
              challenge: rl.challenge,
              backHref: isValidBioSlug(slug) ? `/b/${slug}` : undefined,
              brand: config.BRAND_NAME,
            },
          );
        }
        try {
          const result = await bioInquirySubmit(runtime, slug, inquiryPayload, bioFallbackUtm, bioFallbackRef);
          if (!result) {
            rl.refundNotStored();
            return notFound(c);
          }
          return isJson ? c.json({ accepted: true }, 202) : c.redirect(`/b/${slug}?inquiry=sent`, 303);
        } catch (error) {
          if (error instanceof DomainError && (error.status === 422 || error.status === 429)) {
            rl.refundNotStored();
          }
          const domain = error instanceof DomainError ? error : null;
          const status: 400 | 403 | 404 | 413 | 422 | 429 | 500 | 503 =
            domain && (domain.status === 400 || domain.status === 403 || domain.status === 404 || domain.status === 413 || domain.status === 422 || domain.status === 429 || domain.status === 503)
              ? domain.status
              : 500;
          if (status === 500) console.error('[http]', error);
          const message = domain ? domain.message : 'Lỗi hệ thống, vui lòng thử lại sau';
          const code = domain ? domain.code : 'INTERNAL';
          const canRenderPage = !isJson && (status === 422 || status === 429) && bioInquiryErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage ? () => renderBioInquiryPage(slug, { error: message, values: safeValues, utm: safeBioUtm }) : null,
            message,
            {
              status,
              code,
              backHref: isValidBioSlug(slug) ? `/b/${slug}` : undefined,
              brand: config.BRAND_NAME,
            },
          );
        }
      },
    );
    app.get('/b/:slug/go/:target', async (c) => {
      const limited = reviewBudget(c, bioLimit);
      if (limited) return limited;
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      try {
        const url = await bioGo(runtime, c.req.param('slug'), c.req.param('target'), c.req.header('user-agent'));
        return url ? c.redirect(url, 302) : notFound(c);
      } catch (error) {
        return problem(c, error);
      }
    });
    app.get('/b/:slug/img/:file', async (c) => {
      const limited = reviewBudget(c, bioLimit);
      if (limited) return limited;
      try {
        const size = c.req.query('size') === 'thumb' ? 'thumb' : 'full';
        const image = await bioImage(runtime, store, c.req.param('slug'), c.req.param('file'), {
          size,
          semaphore: bioImageSemaphore,
        });
        if (!image) return notFound(c);
        return new Response(body(image.bytes), {
          headers: {
            'content-type': image.contentType,
            'cache-control': 'public, max-age=300',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
            'x-ludy-image-variant': image.variant,
          },
        });
      } catch (error) {
        if (error instanceof DomainError && error.code === 'BUSY') {
          const wait = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
          if (typeof wait === 'number' && Number.isFinite(wait) && wait > 0) {
            c.header('retry-after', String(Math.ceil(wait)));
          }
        }
        return problem(c, error);
      }
    });
    // One-page campaign landing pages (/p/<slug>, /p/<slug>/submit, /p/<slug>/img/:file, #12123):
    // pre-body slug validation -> per-IP / per-slug / per-(IP, slug) hourly rate limit -> 8 KB body cap ->
    // optional Turnstile verification -> opaque 404 when unpublished or social app disabled.
    const landingViews = deps.landingPageLimits?.views ?? new RateLimiter({ perMinute: LANDING_PAGE_VIEWS_PER_MINUTE });
    const landingSubmits = deps.landingPageLimits?.submits ?? new RateLimiter({ perMinute: LANDING_PAGE_SUBMITS_PER_MINUTE });
    const landingPromoChecks =
      deps.landingPageLimits?.promoChecks ?? new RateLimiter({ perMinute: LANDING_PAGE_PROMO_CHECKS_PER_MINUTE });
    const landingPerSlug = deps.landingPageLimits?.perSlug ?? new RateLimiter({ perMinute: LANDING_PAGE_PER_SLUG_PER_MINUTE });
    const landingPerIpPerSlugHour =
      deps.landingPageLimits?.perIpPerSlugHour ??
      new WindowRateLimiter({
        limit: LANDING_PAGE_PER_IP_PER_SLUG_PER_HOUR,
        windowMs: 3_600_000,
        now: deps.landingPageLimits?.now,
      });
    const landingErrorRenders = new RateLimiter({ perMinute: 30 });
    const landingImageSemaphore =
      deps.landingPageImageSemaphore ?? new ConcurrencySemaphore({ maxConcurrent: LANDING_PAGE_IMAGE_MAX_CONCURRENT_READS });
    const landingTurnstile =
      deps.turnstile !== undefined ? deps.turnstile : config.TURNSTILE_SECRET ? createTurnstileVerifier(config.TURNSTILE_SECRET) : null;
    const landingTurnstileSiteKey = landingTurnstile ? (config.TURNSTILE_SITE_KEY ?? null) : null;
    const landingRefunds = new WeakMap<Request, () => void>();
    const landingNotFound = (c: Context) =>
      c.text('Không tìm thấy trang này', 404, {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex',
      });
    const landingPageHeaders = (withTurnstile: boolean, withWebChat = false) => ({
      'content-security-policy': landingPageCsp(withTurnstile, withWebChat),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    });
    const renderLandingErrorPage = async (
      slug: string,
      state: Parameters<typeof renderLandingPage>[3],
      submitted: Parameters<typeof landingValuesForView>[1] = {},
    ): Promise<string | null> => {
      if (!isValidLandingSlug(slug)) return null;
      const view = await landingPageView(runtime, slug).catch(() => null);
      if (!view) return null;
      return renderLandingPage(slug, { ...view, webChatWidgetKey: null }, config.BRAND_NAME, {
        ...state,
        ...(state?.values ? { values: landingValuesForView(state.values, submitted, view) } : {}),
        turnstileSiteKey: landingTurnstileSiteKey,
      });
    };
    const landingSubmitPreBodyGuard: MiddlewareHandler = async (c, next) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-content-type-options', 'nosniff');
      const slug = c.req.param('slug') ?? '';
      if (!isValidLandingSlug(slug)) return landingNotFound(c);
      const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const rl = rateLimit(c, {
        ipKey,
        target: slug,
        perIp: landingSubmits,
        perTarget: landingPerSlug,
        perIpPerTarget: landingPerIpPerSlugHour,
        onUntrustedProxy: () => warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS),
      });
      if (!rl.allowed) {
        const message =
          rl.scope === 'per_ip_target_hour'
            ? 'Bạn đã đạt giới hạn gửi thông tin trong giờ này cho trang này, vui lòng thử lại sau.'
            : 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau';
        return formError(c, null, message, {
          status: 429,
          code: 'RATE_LIMITED',
          retryAfterSeconds: rl.retryAfterSeconds,
          backHref: `/p/${slug}`,
          brand: config.BRAND_NAME,
        });
      }
      landingRefunds.set(c.req.raw, rl.refundNotStored);
      await next();
    };
    const landingPromoPreBodyGuard: MiddlewareHandler = async (c, next) => {
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      c.header('x-content-type-options', 'nosniff');
      const slug = c.req.param('slug') ?? '';
      if (!isValidLandingSlug(slug)) return landingNotFound(c);
      const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const rl = rateLimit(c, {
        ipKey,
        target: slug,
        perIp: landingPromoChecks,
        perTarget: landingPerSlug,
        onUntrustedProxy: () => warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS),
      });
      if (!rl.allowed) {
        return formError(c, null, 'Bạn gửi quá nhiều yêu cầu kiểm tra mã, hãy thử lại sau', {
          status: 429,
          code: 'RATE_LIMITED',
          retryAfterSeconds: rl.retryAfterSeconds,
          backHref: `/p/${slug}`,
          brand: config.BRAND_NAME,
        });
      }
      landingRefunds.set(c.req.raw, rl.refundNotStored);
      await next();
    };
    app.get('/p/:slug', async (c) => {
      const limited = reviewBudget(c, landingViews);
      if (limited) return limited;
      try {
        const slug = c.req.param('slug');
        const view = await landingPageView(runtime, slug);
        if (!view) return landingNotFound(c);
        const utms: LandingPageUtms = {
          utm_source: c.req.query('utm_source'),
          utm_medium: c.req.query('utm_medium'),
          utm_campaign: c.req.query('utm_campaign'),
          utm_content: c.req.query('utm_content'),
          utm_term: c.req.query('utm_term'),
          click_id: c.req.query('click_id'),
          click_id_kind: c.req.query('click_id_kind'),
          fbclid: c.req.query('fbclid'),
          gclid: c.req.query('gclid'),
          ttclid: c.req.query('ttclid'),
        };
        const submitted = c.req.query('submitted') === '1';
        const waitlistSubmitted = c.req.query('waitlist') === '1';
        const referrerHost = extractReferrerHost(c.req.header('referer'));
        const referralCode = sanitizeReferralCode(c.req.query('ref'));
        const affiliateCode = sanitizeAffiliateCode(c.req.query('ctv'));
        return c.html(
          renderLandingPage(slug, view, config.BRAND_NAME, {
            submitted,
            waitlistSubmitted,
            utms,
            referrerHost,
            referralCode,
            affiliateCode,
            turnstileSiteKey: landingTurnstileSiteKey,
          }),
          200,
          landingPageHeaders(Boolean(landingTurnstileSiteKey), Boolean(view.webChatWidgetKey)),
        );
      } catch (error) {
        return problem(c, error);
      }
    });
    app.post(
      '/p/:slug/submit',
      landingSubmitPreBodyGuard,
      bodyLimit({
        maxSize: LANDING_PAGE_SUBMIT_BODY_MAX,
        onError: async (c) => {
          landingRefunds.get(c.req.raw)?.();
          const slug = c.req.param('slug') ?? '';
          const message = 'Nội dung gửi lên quá dài, vui lòng rút ngắn và thử lại';
          const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
          const canRenderPage = !wantsJson(c) && isValidLandingSlug(slug) && landingErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage ? () => renderLandingErrorPage(slug, { error: message }) : null,
            message,
            {
              status: 413,
              code: 'TOO_LARGE',
              backHref: isValidLandingSlug(slug) ? `/p/${slug}` : undefined,
              brand: config.BRAND_NAME,
              headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
            },
          );
        },
      }),
      async (c) => {
        const slug = c.req.param('slug');
        const refundNotStored = landingRefunds.get(c.req.raw) ?? (() => {});
        const isJson = wantsJson(c);
        const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const contentType = (c.req.header('content-type') ?? '').toLowerCase();
        let rawPayload: Record<string, unknown> | null = null;
        if (contentType.includes('application/json') || contentType.includes('+json')) {
          const parsed = await c.req.json().catch(() => null);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            rawPayload = parsed as Record<string, unknown>;
          }
        } else {
          const form = await c.req.parseBody().catch(() => null);
          if (form && typeof form === 'object') {
            const obj: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(form)) {
              if (typeof v === 'string') obj[k] = v;
            }
            rawPayload = obj;
          }
        }
        const turnstileToken =
          typeof rawPayload?.['cf-turnstile-response'] === 'string'
            ? rawPayload['cf-turnstile-response']
            : typeof rawPayload?.turnstile === 'string'
              ? rawPayload.turnstile
              : undefined;
        const payloadObj: Record<string, unknown> = {};
        if (rawPayload) {
          for (const [k, v] of Object.entries(rawPayload)) {
            if (k !== 'cf-turnstile-response' && k !== 'turnstile') payloadObj[k] = v;
          }
        }
        if (typeof payloadObj.referrerHost !== 'string' || !payloadObj.referrerHost.trim()) {
          const headerRefHost = extractReferrerHost(c.req.header('referer'));
          if (headerRefHost) payloadObj.referrerHost = headerRefHost;
        }
        if (
          (typeof payloadObj.referralCode !== 'string' || !payloadObj.referralCode.trim()) &&
          (typeof payloadObj.ref !== 'string' || !payloadObj.ref.trim())
        ) {
          const headerRefCode =
            sanitizeReferralCode(c.req.query('ref')) ?? extractReferralCodeFromUrl(c.req.header('referer'));
          if (headerRefCode) payloadObj.referralCode = headerRefCode;
        }
        if (
          (typeof payloadObj.click_id !== 'string' || !payloadObj.click_id.trim()) &&
          (typeof payloadObj.fbclid !== 'string' || !payloadObj.fbclid.trim()) &&
          (typeof payloadObj.gclid !== 'string' || !payloadObj.gclid.trim()) &&
          (typeof payloadObj.ttclid !== 'string' || !payloadObj.ttclid.trim())
        ) {
          const qFbclid = c.req.query('fbclid');
          const qGclid = c.req.query('gclid');
          const qTtclid = c.req.query('ttclid');
          if (qFbclid) payloadObj.fbclid = qFbclid;
          else if (qGclid) payloadObj.gclid = qGclid;
          else if (qTtclid) payloadObj.ttclid = qTtclid;
        }
        const safeValues: LandingPageRenderValues = {
          ...(typeof rawPayload?.name === 'string' ? { name: rawPayload.name } : {}),
          ...(typeof rawPayload?.email === 'string' ? { email: rawPayload.email } : {}),
          ...(typeof rawPayload?.phone === 'string' ? { phone: rawPayload.phone } : {}),
          ...(typeof rawPayload?.company === 'string' ? { company: rawPayload.company } : {}),
          ...(typeof rawPayload?.note === 'string' ? { note: rawPayload.note } : {}),
          ...(typeof rawPayload?.promoCode === 'string' ? { promoCode: rawPayload.promoCode } : {}),
          ...(typeof rawPayload?.giftCardCode === 'string' ? { giftCardCode: rawPayload.giftCardCode } : {}),
          ...(rawPayload?.consent === true || rawPayload?.consent === 'on' || rawPayload?.consent === 'true' || rawPayload?.consent === '1'
            ? { consent: true }
            : {}),
          ...(rawPayload?.emailMarketingConsent === true ||
          rawPayload?.emailMarketingConsent === 'on' ||
          rawPayload?.emailMarketingConsent === 'true' ||
          rawPayload?.emailMarketingConsent === '1'
            ? { emailMarketingConsent: true }
            : {}),
        };
        const safeUtms: LandingPageUtms = {
          ...(typeof rawPayload?.utm_source === 'string' ? { utm_source: rawPayload.utm_source } : {}),
          ...(typeof rawPayload?.utm_medium === 'string' ? { utm_medium: rawPayload.utm_medium } : {}),
          ...(typeof rawPayload?.utm_campaign === 'string' ? { utm_campaign: rawPayload.utm_campaign } : {}),
          ...(typeof rawPayload?.utm_content === 'string' ? { utm_content: rawPayload.utm_content } : {}),
          ...(typeof rawPayload?.utm_term === 'string' ? { utm_term: rawPayload.utm_term } : {}),
          ...(typeof rawPayload?.click_id === 'string' ? { click_id: rawPayload.click_id } : {}),
          ...(typeof rawPayload?.click_id_kind === 'string' ? { click_id_kind: rawPayload.click_id_kind } : {}),
          ...(typeof rawPayload?.fbclid === 'string' ? { fbclid: rawPayload.fbclid } : {}),
          ...(typeof rawPayload?.gclid === 'string' ? { gclid: rawPayload.gclid } : {}),
          ...(typeof rawPayload?.ttclid === 'string' ? { ttclid: rawPayload.ttclid } : {}),
        };
        if (landingTurnstile) {
          const ip = clientIp(c, config.TRUSTED_PROXY_HOPS);
          const verified = typeof turnstileToken === 'string' && (await landingTurnstile(turnstileToken, ip));
          if (!verified) {
            refundNotStored();
            const message = 'Xác minh chống tự động không hợp lệ, vui lòng thử lại';
            const canRenderPage = !isJson && landingErrorRenders.take(ipKey).allowed;
            return formError(
              c,
              canRenderPage
                ? () =>
                    renderLandingErrorPage(slug, {
                      error: message,
                      values: safeValues,
                      utms: safeUtms,
                      referrerHost: typeof payloadObj.referrerHost === 'string' ? payloadObj.referrerHost : undefined,
                      referralCode: typeof payloadObj.referralCode === 'string' ? payloadObj.referralCode : undefined,
                    }, payloadObj)
                : null,
              message,
              {
                status: 403,
                code: 'TURNSTILE_FAILED',
                backHref: `/p/${slug}`,
                brand: config.BRAND_NAME,
                headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
              },
            );
          }
        }
        try {
          const result = await landingPageSubmit(runtime, slug, payloadObj);
          if (!result) {
            refundNotStored();
            return landingNotFound(c);
          }
          c.header('cache-control', 'no-store');
          return isJson ? c.json({ accepted: true }, 202) : c.redirect(`/p/${slug}?submitted=1`, 303);
        } catch (error) {
          if (
            error instanceof DomainError &&
            error.code !== 'PROMO_CODE_INVALID' &&
            error.code !== 'GIFT_CARD_INVALID' &&
            (error.status === 409 || error.status === 422 || error.status === 429)
          ) {
            refundNotStored();
          }
          const domain = error instanceof DomainError ? error : null;
          const status: 400 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503 =
            domain &&
            (domain.status === 400 ||
              domain.status === 403 ||
              domain.status === 404 ||
              domain.status === 409 ||
              domain.status === 413 ||
              domain.status === 422 ||
              domain.status === 429 ||
              domain.status === 503)
              ? domain.status
              : 500;
          if (status === 500) console.error('[http]', error);
          const message = domain ? domain.message : 'Lỗi hệ thống, vui lòng thử lại sau';
          const code = domain ? domain.code : 'INTERNAL';
          const canRenderPage =
            !isJson && (status === 409 || status === 422 || status === 429) && landingErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage
              ? () =>
                  renderLandingErrorPage(slug, {
                    error: message,
                    values: safeValues,
                    utms: safeUtms,
                    referrerHost: typeof payloadObj.referrerHost === 'string' ? payloadObj.referrerHost : undefined,
                    referralCode: typeof payloadObj.referralCode === 'string' ? payloadObj.referralCode : undefined,
                  }, payloadObj)
              : null,
            message,
            {
              status,
              code,
              backHref: `/p/${slug}`,
              brand: config.BRAND_NAME,
              headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
            },
          );
        }
      },
    );
    app.post(
      '/p/:slug/promo-check',
      landingPromoPreBodyGuard,
      bodyLimit({
        maxSize: LANDING_PAGE_SUBMIT_BODY_MAX,
        onError: async (c) => {
          landingRefunds.get(c.req.raw)?.();
          const slug = c.req.param('slug') ?? '';
          const message = 'Nội dung gửi lên quá dài, vui lòng rút ngắn và thử lại';
          const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
          const canRenderPage = !wantsJson(c) && isValidLandingSlug(slug) && landingErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage ? () => renderLandingErrorPage(slug, { error: message }) : null,
            message,
            {
              status: 413,
              code: 'TOO_LARGE',
              backHref: isValidLandingSlug(slug) ? `/p/${slug}` : undefined,
              brand: config.BRAND_NAME,
              headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
            },
          );
        },
      }),
      async (c) => {
        const slug = c.req.param('slug');
        const refundNotStored = landingRefunds.get(c.req.raw) ?? (() => {});
        const isJson = wantsJson(c);
        const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const contentType = (c.req.header('content-type') ?? '').toLowerCase();
        let rawPayload: Record<string, unknown> | null = null;
        if (contentType.includes('application/json') || contentType.includes('+json')) {
          const parsed = await c.req.json().catch(() => null);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            rawPayload = parsed as Record<string, unknown>;
          }
        } else {
          const form = await c.req.parseBody().catch(() => null);
          if (form && typeof form === 'object') {
            const obj: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(form)) {
              if (typeof v === 'string') obj[k] = v;
            }
            rawPayload = obj;
          }
        }
        const { payload: normalized, quantities } = normalizeLandingCatalogPayload(rawPayload);
        const safeValues: LandingPageRenderValues = {
          ...(typeof rawPayload?.buyerName === 'string' ? { buyerName: rawPayload.buyerName } : {}),
          ...(typeof rawPayload?.name === 'string' ? { name: rawPayload.name } : {}),
          ...(typeof rawPayload?.email === 'string' ? { email: rawPayload.email } : {}),
          ...(typeof rawPayload?.phone === 'string' ? { phone: rawPayload.phone } : {}),
          ...(typeof rawPayload?.shippingAddress === 'string' ? { shippingAddress: rawPayload.shippingAddress } : {}),
          ...(typeof rawPayload?.note === 'string' ? { note: rawPayload.note } : {}),
          ...(typeof rawPayload?.promoCode === 'string' ? { promoCode: rawPayload.promoCode } : {}),
          ...(typeof rawPayload?.giftCardCode === 'string' ? { giftCardCode: rawPayload.giftCardCode } : {}),
          ...(rawPayload?.consent === true || rawPayload?.consent === 'on' || rawPayload?.consent === 'true' || rawPayload?.consent === '1'
            ? { consent: true }
            : {}),
          quantities,
        };
        const safeUtms: LandingPageUtms = {
          ...(typeof rawPayload?.utm_source === 'string' ? { utm_source: rawPayload.utm_source } : {}),
          ...(typeof rawPayload?.utm_medium === 'string' ? { utm_medium: rawPayload.utm_medium } : {}),
          ...(typeof rawPayload?.utm_campaign === 'string' ? { utm_campaign: rawPayload.utm_campaign } : {}),
          ...(typeof rawPayload?.utm_content === 'string' ? { utm_content: rawPayload.utm_content } : {}),
          ...(typeof rawPayload?.utm_term === 'string' ? { utm_term: rawPayload.utm_term } : {}),
          ...(typeof rawPayload?.click_id === 'string' ? { click_id: rawPayload.click_id } : {}),
          ...(typeof rawPayload?.click_id_kind === 'string' ? { click_id_kind: rawPayload.click_id_kind } : {}),
          ...(typeof rawPayload?.fbclid === 'string' ? { fbclid: rawPayload.fbclid } : {}),
          ...(typeof rawPayload?.gclid === 'string' ? { gclid: rawPayload.gclid } : {}),
          ...(typeof rawPayload?.ttclid === 'string' ? { ttclid: rawPayload.ttclid } : {}),
        };
        const referrerHost =
          typeof normalized.referrerHost === 'string' && normalized.referrerHost.trim()
            ? normalized.referrerHost
            : extractReferrerHost(c.req.header('referer'));
        const referralCode =
          typeof normalized.referralCode === 'string'
            ? normalized.referralCode
            : typeof normalized.ref === 'string'
              ? normalized.ref
              : undefined;
        const affiliateCode =
          typeof normalized.affiliateCode === 'string'
            ? normalized.affiliateCode
            : typeof normalized.ctv === 'string'
              ? normalized.ctv
              : undefined;
        try {
          const preview = await landingPagePromoPreview(runtime, slug, {
            items: normalized.items,
            ...(typeof normalized.promoCode === 'string' ? { promoCode: normalized.promoCode } : {}),
            ...(typeof normalized.giftCardCode === 'string' ? { giftCardCode: normalized.giftCardCode } : {}),
          });
          if (!preview) {
            refundNotStored();
            return landingNotFound(c);
          }
          c.header('cache-control', 'no-store');
          c.header('referrer-policy', 'no-referrer');
          c.header('x-content-type-options', 'nosniff');
          if (isJson) return c.json(preview, 200);
          const view = await landingPageView(runtime, slug);
          if (!view) return landingNotFound(c);
          const samePage = typeof normalized.pageId === 'string' && normalized.pageId.trim() === view.pageId;
          return c.html(
            renderLandingPage(slug, view, config.BRAND_NAME, {
              values: landingValuesForView(safeValues, normalized, view),
              ...(samePage ? { promoPreview: preview } : {}),
              utms: safeUtms,
              referrerHost,
              referralCode,
              affiliateCode,
              turnstileSiteKey: landingTurnstileSiteKey,
            }),
            200,
            landingPageHeaders(Boolean(landingTurnstileSiteKey), Boolean(view.webChatWidgetKey)),
          );
        } catch (error) {
          if (
            error instanceof DomainError &&
            error.code !== 'PROMO_CODE_INVALID' &&
            error.code !== 'GIFT_CARD_INVALID' &&
            (error.status === 409 || error.status === 422 || error.status === 429)
          ) {
            refundNotStored();
          }
          const domain = error instanceof DomainError ? error : null;
          const status: 400 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503 =
            domain &&
            (domain.status === 400 ||
              domain.status === 403 ||
              domain.status === 404 ||
              domain.status === 409 ||
              domain.status === 413 ||
              domain.status === 422 ||
              domain.status === 429 ||
              domain.status === 503)
              ? domain.status
              : 500;
          if (status === 500) console.error('[http]', error);
          const message = domain ? domain.message : 'Lỗi hệ thống, vui lòng thử lại sau';
          const code = domain ? domain.code : 'INTERNAL';
          const canRenderPage =
            !isJson && (status === 409 || status === 422 || status === 429) && landingErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage
              ? () =>
                  renderLandingErrorPage(slug, {
                    error: message,
                    values: safeValues,
                    utms: safeUtms,
                    referrerHost,
                    referralCode,
                    affiliateCode,
                  }, normalized)
              : null,
            message,
            {
              status,
              code,
              backHref: `/p/${slug}`,
              brand: config.BRAND_NAME,
              headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
            },
          );
        }
      },
    );
    app.post(
      '/p/:slug/checkout',
      landingSubmitPreBodyGuard,
      bodyLimit({
        maxSize: LANDING_PAGE_SUBMIT_BODY_MAX,
        onError: async (c) => {
          landingRefunds.get(c.req.raw)?.();
          const slug = c.req.param('slug') ?? '';
          const message = 'Nội dung gửi lên quá dài, vui lòng rút ngắn và thử lại';
          const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
          const canRenderPage = !wantsJson(c) && isValidLandingSlug(slug) && landingErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage ? () => renderLandingErrorPage(slug, { error: message }) : null,
            message,
            {
              status: 413,
              code: 'TOO_LARGE',
              backHref: isValidLandingSlug(slug) ? `/p/${slug}` : undefined,
              brand: config.BRAND_NAME,
              headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
            },
          );
        },
      }),
      async (c) => {
        const slug = c.req.param('slug');
        const refundNotStored = landingRefunds.get(c.req.raw) ?? (() => {});
        const isJson = wantsJson(c);
        const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const contentType = (c.req.header('content-type') ?? '').toLowerCase();
        let rawPayload: Record<string, unknown> | null = null;
        if (contentType.includes('application/json') || contentType.includes('+json')) {
          const parsed = await c.req.json().catch(() => null);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            rawPayload = parsed as Record<string, unknown>;
          }
        } else {
          const form = await c.req.parseBody().catch(() => null);
          if (form && typeof form === 'object') {
            const obj: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(form)) {
              if (typeof v === 'string') obj[k] = v;
            }
            rawPayload = obj;
          }
        }
        const turnstileToken =
          typeof rawPayload?.['cf-turnstile-response'] === 'string'
            ? rawPayload['cf-turnstile-response']
            : typeof rawPayload?.turnstile === 'string'
              ? rawPayload.turnstile
              : undefined;
        const { payload: payloadObj, quantities } = normalizeLandingCatalogPayload(rawPayload);
        if (typeof payloadObj.referrerHost !== 'string' || !payloadObj.referrerHost.trim()) {
          const headerRefHost = extractReferrerHost(c.req.header('referer'));
          if (headerRefHost) payloadObj.referrerHost = headerRefHost;
        }
        if (
          (typeof payloadObj.click_id !== 'string' || !payloadObj.click_id.trim()) &&
          (typeof payloadObj.fbclid !== 'string' || !payloadObj.fbclid.trim()) &&
          (typeof payloadObj.gclid !== 'string' || !payloadObj.gclid.trim()) &&
          (typeof payloadObj.ttclid !== 'string' || !payloadObj.ttclid.trim())
        ) {
          const qFbclid = c.req.query('fbclid');
          const qGclid = c.req.query('gclid');
          const qTtclid = c.req.query('ttclid');
          if (qFbclid) payloadObj.fbclid = qFbclid;
          else if (qGclid) payloadObj.gclid = qGclid;
          else if (qTtclid) payloadObj.ttclid = qTtclid;
        }
        const safeValues: LandingPageRenderValues = {
          ...(typeof rawPayload?.buyerName === 'string' ? { buyerName: rawPayload.buyerName } : {}),
          ...(typeof rawPayload?.name === 'string' ? { name: rawPayload.name } : {}),
          ...(typeof rawPayload?.email === 'string' ? { email: rawPayload.email } : {}),
          ...(typeof rawPayload?.phone === 'string' ? { phone: rawPayload.phone } : {}),
          ...(typeof rawPayload?.shippingAddress === 'string' ? { shippingAddress: rawPayload.shippingAddress } : {}),
          ...(typeof rawPayload?.note === 'string' ? { note: rawPayload.note } : {}),
          ...(typeof rawPayload?.promoCode === 'string' ? { promoCode: rawPayload.promoCode } : {}),
          ...(typeof rawPayload?.giftCardCode === 'string' ? { giftCardCode: rawPayload.giftCardCode } : {}),
          ...(rawPayload?.consent === true || rawPayload?.consent === 'on' || rawPayload?.consent === 'true' || rawPayload?.consent === '1'
            ? { consent: true }
            : {}),
          quantities,
        };
        const safeUtms: LandingPageUtms = {
          ...(typeof rawPayload?.utm_source === 'string' ? { utm_source: rawPayload.utm_source } : {}),
          ...(typeof rawPayload?.utm_medium === 'string' ? { utm_medium: rawPayload.utm_medium } : {}),
          ...(typeof rawPayload?.utm_campaign === 'string' ? { utm_campaign: rawPayload.utm_campaign } : {}),
          ...(typeof rawPayload?.utm_content === 'string' ? { utm_content: rawPayload.utm_content } : {}),
          ...(typeof rawPayload?.utm_term === 'string' ? { utm_term: rawPayload.utm_term } : {}),
          ...(typeof rawPayload?.click_id === 'string' ? { click_id: rawPayload.click_id } : {}),
          ...(typeof rawPayload?.click_id_kind === 'string' ? { click_id_kind: rawPayload.click_id_kind } : {}),
          ...(typeof rawPayload?.fbclid === 'string' ? { fbclid: rawPayload.fbclid } : {}),
          ...(typeof rawPayload?.gclid === 'string' ? { gclid: rawPayload.gclid } : {}),
          ...(typeof rawPayload?.ttclid === 'string' ? { ttclid: rawPayload.ttclid } : {}),
        };
        const checkoutReferralCode =
          typeof payloadObj.referralCode === 'string'
            ? payloadObj.referralCode
            : typeof payloadObj.ref === 'string'
              ? payloadObj.ref
              : undefined;
        const checkoutAffiliateCode =
          typeof payloadObj.affiliateCode === 'string'
            ? payloadObj.affiliateCode
            : typeof payloadObj.ctv === 'string'
              ? payloadObj.ctv
              : sanitizeAffiliateCode(c.req.query('ctv')) ?? undefined;
        if (
          checkoutAffiliateCode &&
          (typeof payloadObj.affiliateCode !== 'string' || !payloadObj.affiliateCode.trim()) &&
          (typeof payloadObj.ctv !== 'string' || !payloadObj.ctv.trim())
        ) {
          payloadObj.affiliateCode = checkoutAffiliateCode;
        }
        if (landingTurnstile) {
          const ip = clientIp(c, config.TRUSTED_PROXY_HOPS);
          const verified = typeof turnstileToken === 'string' && (await landingTurnstile(turnstileToken, ip));
          if (!verified) {
            refundNotStored();
            const message = 'Xác minh chống tự động không hợp lệ, vui lòng thử lại';
            const canRenderPage = !isJson && landingErrorRenders.take(ipKey).allowed;
            return formError(
              c,
              canRenderPage
                ? () =>
                    renderLandingErrorPage(slug, {
                      error: message,
                      values: safeValues,
                      utms: safeUtms,
                      referrerHost: typeof payloadObj.referrerHost === 'string' ? payloadObj.referrerHost : undefined,
                      referralCode: checkoutReferralCode,
                      affiliateCode: checkoutAffiliateCode,
                    }, payloadObj)
                : null,
              message,
              {
                status: 403,
                code: 'TURNSTILE_FAILED',
                backHref: `/p/${slug}`,
                brand: config.BRAND_NAME,
                headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
              },
            );
          }
        }
        try {
          const result = await landingPageCheckout(runtime, slug, payloadObj);
          if (!result) {
            refundNotStored();
            return landingNotFound(c);
          }
          c.header('cache-control', 'no-store');
          c.header('referrer-policy', 'no-referrer');
          c.header('x-content-type-options', 'nosniff');
          if (!result.orderUrl) {
            return isJson ? c.json({ accepted: true }, 202) : c.redirect(`/p/${slug}?submitted=1`, 303);
          }
          return isJson
            ? c.json(
                {
                  accepted: result.accepted,
                  orderUrl: result.orderUrl,
                  orderNumber: result.orderNumber,
                  status: result.status,
                  currency: result.currency,
                  subtotal: result.subtotal,
                  vatAmount: result.vatAmount,
                  promoCode: result.promoCode,
                  promoDiscountAmount: result.promoDiscountAmount,
                  giftCardCode: result.giftCardCode,
                  giftCardAppliedAmount: result.giftCardAppliedAmount,
                  total: result.total,
                  amountDue: result.amountDue,
                  paymentCode: result.paymentCode,
                },
                201,
              )
            : c.redirect(result.orderUrl, 303);
        } catch (error) {
          if (
            error instanceof DomainError &&
            error.code !== 'PROMO_CODE_INVALID' &&
            error.code !== 'GIFT_CARD_INVALID' &&
            (error.status === 409 || error.status === 422 || error.status === 429)
          ) {
            refundNotStored();
          }
          const domain = error instanceof DomainError ? error : null;
          const status: 400 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503 =
            domain &&
            (domain.status === 400 ||
              domain.status === 403 ||
              domain.status === 404 ||
              domain.status === 409 ||
              domain.status === 413 ||
              domain.status === 422 ||
              domain.status === 429 ||
              domain.status === 503)
              ? domain.status
              : 500;
          if (status === 500) console.error('[http]', error);
          const message = domain ? domain.message : 'Lỗi hệ thống, vui lòng thử lại sau';
          const code = domain ? domain.code : 'INTERNAL';
          const canRenderPage =
            !isJson && (status === 409 || status === 422 || status === 429) && landingErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage
              ? () =>
                  renderLandingErrorPage(slug, {
                    error: message,
                    values: safeValues,
                    utms: safeUtms,
                    referrerHost: typeof payloadObj.referrerHost === 'string' ? payloadObj.referrerHost : undefined,
                    referralCode: checkoutReferralCode,
                    affiliateCode: checkoutAffiliateCode,
                  }, payloadObj)
              : null,
            message,
            {
              status,
              code,
              backHref: `/p/${slug}`,
              brand: config.BRAND_NAME,
              headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
            },
          );
        }
      },
    );
    app.post(
      '/p/:slug/restock-waitlist',
      landingSubmitPreBodyGuard,
      bodyLimit({
        maxSize: LANDING_PAGE_SUBMIT_BODY_MAX,
        onError: async (c) => {
          landingRefunds.get(c.req.raw)?.();
          const slug = c.req.param('slug') ?? '';
          const message = 'Nội dung gửi lên quá dài, vui lòng rút ngắn và thử lại';
          const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
          const canRenderPage = !wantsJson(c) && isValidLandingSlug(slug) && landingErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage ? () => renderLandingErrorPage(slug, { waitlistError: message }) : null,
            message,
            {
              status: 413,
              code: 'TOO_LARGE',
              backHref: isValidLandingSlug(slug) ? `/p/${slug}` : undefined,
              brand: config.BRAND_NAME,
              headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
            },
          );
        },
      }),
      async (c) => {
        const slug = c.req.param('slug');
        const refundNotStored = landingRefunds.get(c.req.raw) ?? (() => {});
        const isJson = wantsJson(c);
        const ipKey = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const contentType = (c.req.header('content-type') ?? '').toLowerCase();
        let rawPayload: Record<string, unknown> | null = null;
        if (contentType.includes('application/json') || contentType.includes('+json')) {
          const parsed = await c.req.json().catch(() => null);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            rawPayload = parsed as Record<string, unknown>;
          }
        } else {
          const form = await c.req.parseBody().catch(() => null);
          if (form && typeof form === 'object') {
            const obj: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(form)) {
              if (typeof v === 'string') obj[k] = v;
            }
            rawPayload = obj;
          }
        }
        const turnstileToken =
          typeof rawPayload?.['cf-turnstile-response'] === 'string'
            ? rawPayload['cf-turnstile-response']
            : typeof rawPayload?.turnstile === 'string'
              ? rawPayload.turnstile
              : undefined;
        const payloadObj: Record<string, unknown> = {};
        if (rawPayload) {
          for (const [k, v] of Object.entries(rawPayload)) {
            if (k === 'cf-turnstile-response' || k === 'turnstile') continue;
            payloadObj[k] = v;
          }
        }
        if (landingTurnstile) {
          const ip = clientIp(c, config.TRUSTED_PROXY_HOPS);
          const verified = typeof turnstileToken === 'string' && (await landingTurnstile(turnstileToken, ip));
          if (!verified) {
            refundNotStored();
            const message = 'Xác minh chống tự động không hợp lệ, vui lòng thử lại';
            const canRenderPage = !isJson && landingErrorRenders.take(ipKey).allowed;
            return formError(
              c,
              canRenderPage ? () => renderLandingErrorPage(slug, { waitlistError: message }, payloadObj) : null,
              message,
              {
                status: 403,
                code: 'TURNSTILE_FAILED',
                backHref: `/p/${slug}`,
                brand: config.BRAND_NAME,
                headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
              },
            );
          }
        }
        try {
          const result = await landingPageRestockWaitlistJoin(runtime, slug, payloadObj);
          if (!result) {
            refundNotStored();
            return landingNotFound(c);
          }
          c.header('cache-control', 'no-store');
          c.header('referrer-policy', 'no-referrer');
          c.header('x-content-type-options', 'nosniff');
          return isJson ? c.json({ accepted: true }, 202) : c.redirect(`/p/${slug}?waitlist=1`, 303);
        } catch (error) {
          if (error instanceof DomainError && (error.status === 409 || error.status === 422 || error.status === 429)) {
            refundNotStored();
          }
          const domain = error instanceof DomainError ? error : null;
          const status: 400 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503 =
            domain &&
            (domain.status === 400 ||
              domain.status === 403 ||
              domain.status === 404 ||
              domain.status === 409 ||
              domain.status === 413 ||
              domain.status === 422 ||
              domain.status === 429 ||
              domain.status === 503)
              ? domain.status
              : 500;
          if (status === 500) console.error('[http]', error);
          const message = domain ? domain.message : 'Lỗi hệ thống, vui lòng thử lại sau';
          const code = domain ? domain.code : 'INTERNAL';
          const canRenderPage =
            !isJson && (status === 409 || status === 422 || status === 429) && landingErrorRenders.take(ipKey).allowed;
          return formError(
            c,
            canRenderPage ? () => renderLandingErrorPage(slug, { waitlistError: message }, payloadObj) : null,
            message,
            {
              status,
              code,
              backHref: `/p/${slug}`,
              brand: config.BRAND_NAME,
              headers: landingPageHeaders(Boolean(landingTurnstileSiteKey)),
            },
          );
        }
      },
    );
    app.get('/p/:slug/img/:file', async (c) => {
      const limited = reviewBudget(c, landingViews);
      if (limited) return limited;
      try {
        const image = await landingPageImage(runtime, store, c.req.param('slug'), c.req.param('file'), {
          semaphore: landingImageSemaphore,
        });
        if (!image) return landingNotFound(c);
        return new Response(body(image.bytes), {
          headers: {
            'content-type': image.contentType,
            'cache-control': 'public, max-age=300',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          },
        });
      } catch (error) {
        if (error instanceof DomainError && error.code === 'BUSY') {
          const wait = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
          if (typeof wait === 'number' && Number.isFinite(wait) && wait > 0) {
            c.header('retry-after', String(Math.ceil(wait)));
          }
        }
        return problem(c, error);
      }
    });
    // Public website live chat widget routes (web_chat, #12307, Wave E5):
    // static widget.js script + 4 tenant-backed endpoints gated by publicPageAllowed('social', 'web_chat') -> opaque 404,
    // explicit per-widget allowed_origins CORS (never wildcard with credentials), opaque 256-bit visitor session tokens
    // sent strictly in X-Ludy-Web-Chat-Token header (never in URLs), pre-body rate limits, and strict body caps.
    const webChatScriptLimit = deps.webChatLimits?.script ?? new RateLimiter({ perMinute: WEB_CHAT_SCRIPT_PER_MINUTE });
    const webChatConfigLimit = deps.webChatLimits?.config ?? new RateLimiter({ perMinute: WEB_CHAT_CONFIG_PER_MINUTE });
    const webChatSessionIpLimit = deps.webChatLimits?.sessionIp ?? new RateLimiter({ perMinute: WEB_CHAT_SESSION_PER_MINUTE });
    const webChatSessionIpWidgetHourLimit =
      deps.webChatLimits?.sessionIpWidgetHour ??
      new WindowRateLimiter({ limit: 20, windowMs: 3_600_000 });
    const webChatSessionWidgetLimit =
      deps.webChatLimits?.sessionWidget ?? new RateLimiter({ perMinute: WEB_CHAT_SESSION_PER_WIDGET_PER_MINUTE });
    const webChatMessageIpLimit = deps.webChatLimits?.messageIp ?? new RateLimiter({ perMinute: WEB_CHAT_MESSAGE_PER_MINUTE });
    const webChatMessageSessionLimit =
      deps.webChatLimits?.messageSession ?? new RateLimiter({ perMinute: WEB_CHAT_MESSAGE_PER_SESSION_PER_MINUTE });
    const webChatPollLimit = deps.webChatLimits?.poll ?? new RateLimiter({ perMinute: WEB_CHAT_POLL_PER_MINUTE });
    const webChatReadLimit = deps.webChatLimits?.read ?? new RateLimiter({ perMinute: WEB_CHAT_READ_PER_MINUTE });
    const webChatPublicOrigin = (() => {
      try {
        return config.PUBLIC_URL ? new URL(config.PUBLIC_URL).origin : null;
      } catch {
        return null;
      }
    })();
    // Only trust the incoming request URL origin when PUBLIC_URL is unset (local dev/tests).
    const webChatSelfOrigin = (c: Context): string | null => {
      if (webChatPublicOrigin) return null;
      try {
        return new URL(c.req.url).origin;
      } catch {
        return null;
      }
    };
    const webChatApplyHeaders = (c: Context, headers: Record<string, string>) => {
      for (const [k, v] of Object.entries(headers)) c.header(k, v);
    };
    const webChatNotFound = (c: Context, corsOrigin: string | null = null, methods = 'GET, POST, OPTIONS') =>
      c.json(
        { code: 'NOT_FOUND', message: 'Không tìm thấy kênh chat này' },
        404,
        webChatCorsHeaders(corsOrigin, methods),
      );
    const webChatOriginForbidden = (c: Context) =>
      c.json(
        { code: 'ORIGIN_NOT_ALLOWED', message: 'Tên miền này chưa được cho phép nhúng khung chat' },
        403,
        webChatCorsHeaders(null),
      );
    const webChatRateLimitResponse = (
      c: Context,
      retryAfterSeconds: number,
      corsOrigin: string | null = null,
      methods = 'GET, POST, OPTIONS',
    ) =>
      c.json(
        { code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds },
        429,
        { ...webChatCorsHeaders(corsOrigin, methods), 'retry-after': String(retryAfterSeconds) },
      );
    const webChatTooLargeResponse = (c: Context) =>
      c.json(
        { code: 'TOO_LARGE', message: 'Nội dung gửi lên quá dài, vui lòng rút ngắn và thử lại' },
        413,
        webChatCorsHeaders(null),
      );
    const webChatHandlePreflight = async (c: Context, allowedMethods: string) => {
      const ipDecision = webChatPollLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!ipDecision.allowed) return webChatRateLimitResponse(c, ipDecision.retryAfterSeconds, null, allowedMethods);
      const widgetKey = c.req.header(WEB_CHAT_WIDGET_HEADER) ?? c.req.query('widget') ?? '';
      let corsOrigin: string | null = null;
      if (isValidWebChatWidgetKey(widgetKey)) {
        const cfg = await webChatPublicConfig(runtime, widgetKey).catch(() => null);
        if (cfg) {
          const cors = resolveWebChatCors(c.req.header('origin'), cfg.allowedOrigins, webChatPublicOrigin, webChatSelfOrigin(c));
          if (cors.allowed) corsOrigin = cors.corsOrigin;
        }
      }
      return new Response(null, { status: 204, headers: webChatCorsHeaders(corsOrigin, allowedMethods) });
    };
    const webChatScriptBody = renderWebChatWidgetScript();
    app.get('/api/web-chat/widget.js', async (c) => {
      const ipDecision = webChatScriptLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!ipDecision.allowed) return webChatRateLimitResponse(c, ipDecision.retryAfterSeconds, null, 'GET');
      return new Response(webChatScriptBody, {
        status: 200,
        headers: {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'public, max-age=300',
          'cross-origin-resource-policy': 'cross-origin',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'x-robots-tag': 'noindex',
        },
      });
    });
    app.options('/api/web-chat/config', (c) => webChatHandlePreflight(c, 'GET, OPTIONS'));
    app.get('/api/web-chat/config', async (c) => {
      const ipDecision = webChatConfigLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!ipDecision.allowed) return webChatRateLimitResponse(c, ipDecision.retryAfterSeconds, null, 'GET, OPTIONS');
      try {
        const widgetKey = c.req.header(WEB_CHAT_WIDGET_HEADER) ?? '';
        if (!isValidWebChatWidgetKey(widgetKey)) return webChatNotFound(c, null, 'GET, OPTIONS');
        const cfg = await webChatPublicConfig(runtime, widgetKey);
        if (!cfg) return webChatNotFound(c, null, 'GET, OPTIONS');
        const cors = resolveWebChatCors(c.req.header('origin'), cfg.allowedOrigins, webChatPublicOrigin, webChatSelfOrigin(c));
        if (!cors.allowed) return webChatOriginForbidden(c);
        return c.json(toPublicConfigResponse(cfg), 200, webChatCorsHeaders(cors.corsOrigin, 'GET, OPTIONS'));
      } catch (error) {
        return problem(c, error);
      }
    });
    app.options('/api/web-chat/sessions', (c) => webChatHandlePreflight(c, 'POST, OPTIONS'));
    app.post(
      '/api/web-chat/sessions',
      async (c, next) => {
        const ipBucket = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
        const ipDecision = webChatSessionIpLimit.take(ipBucket);
        if (!ipDecision.allowed) return webChatRateLimitResponse(c, ipDecision.retryAfterSeconds, null, 'POST, OPTIONS');
        const widgetKey = c.req.header(WEB_CHAT_WIDGET_HEADER) ?? '';
        if (isValidWebChatWidgetKey(widgetKey)) {
          const fairShare = webChatSessionIpWidgetHourLimit.take(`${ipBucket}:${widgetKey}`);
          if (!fairShare.allowed) return webChatRateLimitResponse(c, fairShare.retryAfterSeconds, null, 'POST, OPTIONS');
          const widgetDecision = webChatSessionWidgetLimit.take(widgetKey);
          if (!widgetDecision.allowed) return webChatRateLimitResponse(c, widgetDecision.retryAfterSeconds, null, 'POST, OPTIONS');
        }
        await next();
      },
      bodyLimit({ maxSize: WEB_CHAT_SESSION_BODY_MAX, onError: webChatTooLargeResponse }),
      async (c) => {
        let corsOrigin: string | null = null;
        try {
          const widgetKey = c.req.header(WEB_CHAT_WIDGET_HEADER) ?? '';
          if (!isValidWebChatWidgetKey(widgetKey)) return webChatNotFound(c, null, 'POST, OPTIONS');
          const cfg = await webChatPublicConfig(runtime, widgetKey);
          if (!cfg) return webChatNotFound(c, null, 'POST, OPTIONS');
          const cors = resolveWebChatCors(c.req.header('origin'), cfg.allowedOrigins, webChatPublicOrigin, webChatSelfOrigin(c));
          if (!cors.allowed) return webChatOriginForbidden(c);
          corsOrigin = cors.corsOrigin;
          const payload = await c.req.json().catch(() => ({}));
          const created = await webChatSessionCreate(runtime, widgetKey, payload, cors.originHost);
          if (!created) return webChatNotFound(c, corsOrigin, 'POST, OPTIONS');
          return c.json(created, 201, webChatCorsHeaders(corsOrigin, 'POST, OPTIONS'));
        } catch (error) {
          webChatApplyHeaders(c, webChatCorsHeaders(corsOrigin, 'POST, OPTIONS'));
          return problem(c, error);
        }
      },
    );
    app.options('/api/web-chat/messages', (c) => webChatHandlePreflight(c, 'GET, POST, OPTIONS'));
    app.get('/api/web-chat/messages', async (c) => {
      const ipDecision = webChatPollLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!ipDecision.allowed) return webChatRateLimitResponse(c, ipDecision.retryAfterSeconds, null, 'GET, POST, OPTIONS');
      let corsOrigin: string | null = null;
      try {
        const widgetKey = c.req.header(WEB_CHAT_WIDGET_HEADER) ?? '';
        const token = c.req.header(WEB_CHAT_TOKEN_HEADER) ?? '';
        if (!isValidWebChatWidgetKey(widgetKey)) return webChatNotFound(c, null, 'GET, POST, OPTIONS');
        const cfg = await webChatPublicConfig(runtime, widgetKey);
        if (!cfg) return webChatNotFound(c, null, 'GET, POST, OPTIONS');
        const cors = resolveWebChatCors(c.req.header('origin'), cfg.allowedOrigins, webChatPublicOrigin, webChatSelfOrigin(c));
        if (!cors.allowed) return webChatOriginForbidden(c);
        corsOrigin = cors.corsOrigin;
        if (!isValidWebChatToken(token)) return webChatNotFound(c, corsOrigin, 'GET, POST, OPTIONS');
        const afterRaw = c.req.query('afterSeq') ?? '0';
        const afterSeq = /^\d{1,12}$/.test(afterRaw) ? Number(afterRaw) : 0;
        const polled = await webChatMessagesPoll(runtime, widgetKey, token, afterSeq);
        if (!polled) return webChatNotFound(c, corsOrigin, 'GET, POST, OPTIONS');
        return c.json(polled, 200, webChatCorsHeaders(corsOrigin, 'GET, POST, OPTIONS'));
      } catch (error) {
        webChatApplyHeaders(c, webChatCorsHeaders(corsOrigin, 'GET, POST, OPTIONS'));
        return problem(c, error);
      }
    });
    app.post(
      '/api/web-chat/messages',
      async (c, next) => {
        const ipDecision = webChatMessageIpLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!ipDecision.allowed) return webChatRateLimitResponse(c, ipDecision.retryAfterSeconds, null, 'GET, POST, OPTIONS');
        const token = c.req.header(WEB_CHAT_TOKEN_HEADER) ?? '';
        if (isValidWebChatToken(token)) {
          const sessionDecision = webChatMessageSessionLimit.take(sha256Hex(token));
          if (!sessionDecision.allowed) return webChatRateLimitResponse(c, sessionDecision.retryAfterSeconds, null, 'GET, POST, OPTIONS');
        }
        await next();
      },
      bodyLimit({ maxSize: WEB_CHAT_MESSAGE_BODY_MAX, onError: webChatTooLargeResponse }),
      async (c) => {
        let corsOrigin: string | null = null;
        try {
          const widgetKey = c.req.header(WEB_CHAT_WIDGET_HEADER) ?? '';
          const token = c.req.header(WEB_CHAT_TOKEN_HEADER) ?? '';
          if (!isValidWebChatWidgetKey(widgetKey)) return webChatNotFound(c, null, 'GET, POST, OPTIONS');
          const cfg = await webChatPublicConfig(runtime, widgetKey);
          if (!cfg) return webChatNotFound(c, null, 'GET, POST, OPTIONS');
          const cors = resolveWebChatCors(c.req.header('origin'), cfg.allowedOrigins, webChatPublicOrigin, webChatSelfOrigin(c));
          if (!cors.allowed) return webChatOriginForbidden(c);
          corsOrigin = cors.corsOrigin;
          if (!isValidWebChatToken(token)) return webChatNotFound(c, corsOrigin, 'GET, POST, OPTIONS');
          const payload = await c.req.json().catch(() => null);
          // For embedded widgets, the HTTP Referer header is the embedding page itself (not an external referrer);
          // extract only UTM query params from it and leave external referrerHost to the widget's document.referrer check.
          const webChatFallbackUtm = extractUtmFromUrl(c.req.header('referer') ?? c.req.url, undefined);
          const sent = await webChatMessageSend(runtime, widgetKey, token, payload, webChatFallbackUtm);
          if (!sent) return webChatNotFound(c, corsOrigin, 'GET, POST, OPTIONS');
          return c.json(
            { accepted: true, clientMessageId: sent.clientMessageId, expiresAt: sent.expiresAt },
            202,
            webChatCorsHeaders(corsOrigin, 'GET, POST, OPTIONS'),
          );
        } catch (error) {
          webChatApplyHeaders(c, webChatCorsHeaders(corsOrigin, 'GET, POST, OPTIONS'));
          return problem(c, error);
        }
      },
    );
    app.options('/api/web-chat/attachments/:id', (c) => webChatHandlePreflight(c, 'GET, OPTIONS'));
    app.get('/api/web-chat/attachments/:id', async (c) => {
      const ipDecision = webChatPollLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
      if (!ipDecision.allowed) return webChatRateLimitResponse(c, ipDecision.retryAfterSeconds, null, 'GET, OPTIONS');
      let corsOrigin: string | null = null;
      try {
        const widgetKey = c.req.header(WEB_CHAT_WIDGET_HEADER) ?? '';
        const token = c.req.header(WEB_CHAT_TOKEN_HEADER) ?? '';
        if (!isValidWebChatWidgetKey(widgetKey)) return webChatNotFound(c, null, 'GET, OPTIONS');
        const cfg = await webChatPublicConfig(runtime, widgetKey);
        if (!cfg) return webChatNotFound(c, null, 'GET, OPTIONS');
        const cors = resolveWebChatCors(c.req.header('origin'), cfg.allowedOrigins, webChatPublicOrigin, webChatSelfOrigin(c));
        if (!cors.allowed) return webChatOriginForbidden(c);
        corsOrigin = cors.corsOrigin;
        if (!isValidWebChatToken(token)) return webChatNotFound(c, corsOrigin, 'GET, OPTIONS');
        const meta = await webChatAttachmentGet(runtime, widgetKey, token, c.req.param('id'));
        if (!meta) return webChatNotFound(c, corsOrigin, 'GET, OPTIONS');
        const maxCap = conversationAttachmentMaxBytes(meta.mediaKind);
        if (!Number.isSafeInteger(meta.sizeBytes) || meta.sizeBytes <= 0 || meta.sizeBytes > maxCap) {
          return webChatNotFound(c, corsOrigin, 'GET, OPTIONS');
        }
        const releaseLarge = meta.sizeBytes > 2 * 1024 * 1024 ? webChatDownloads.tryAcquire(sha256Hex(token)) : () => undefined;
        if (!releaseLarge) {
          webChatApplyHeaders(c, webChatCorsHeaders(corsOrigin, 'GET, OPTIONS'));
          throw busy(c);
        }
        let bytes: Uint8Array;
        try {
          bytes = await readVerified(store, { key: meta.storageKey, generation: meta.generation, sha256: meta.sha256 }, meta.sizeBytes);
        } finally {
          releaseLarge();
        }
        if (sniffConversationAttachment(bytes, meta.mediaKind) !== meta.contentType) {
          return webChatNotFound(c, corsOrigin, 'GET, OPTIONS');
        }
        const disp = meta.mediaKind === 'image' ? 'inline' : 'attachment';
        const safeName = sanitizeAttachmentFilename(meta.fileName ?? `${meta.mediaKind}.bin`, meta.contentType);
        const headers: Record<string, string> = {
          ...webChatCorsHeaders(corsOrigin, 'GET, OPTIONS'),
          'content-type': meta.contentType,
          'content-disposition': formatAttachmentContentDisposition(safeName, disp),
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
          'cross-origin-resource-policy': 'cross-origin',
          'cache-control': 'private, no-store',
          'content-length': String(bytes.byteLength),
        };
        if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers });
        return new Response(body(bytes), { status: 200, headers });
      } catch (error) {
        webChatApplyHeaders(c, webChatCorsHeaders(corsOrigin, 'GET, OPTIONS'));
        return problem(c, error);
      }
    });
    app.options('/api/web-chat/read', (c) => webChatHandlePreflight(c, 'POST, OPTIONS'));
    app.post(
      '/api/web-chat/read',
      async (c, next) => {
        const ipDecision = webChatReadLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!ipDecision.allowed) return webChatRateLimitResponse(c, ipDecision.retryAfterSeconds, null, 'POST, OPTIONS');
        await next();
      },
      bodyLimit({ maxSize: WEB_CHAT_READ_BODY_MAX, onError: webChatTooLargeResponse }),
      async (c) => {
        let corsOrigin: string | null = null;
        try {
          const widgetKey = c.req.header(WEB_CHAT_WIDGET_HEADER) ?? '';
          const token = c.req.header(WEB_CHAT_TOKEN_HEADER) ?? '';
          if (!isValidWebChatWidgetKey(widgetKey)) return webChatNotFound(c, null, 'POST, OPTIONS');
          const cfg = await webChatPublicConfig(runtime, widgetKey);
          if (!cfg) return webChatNotFound(c, null, 'POST, OPTIONS');
          const cors = resolveWebChatCors(c.req.header('origin'), cfg.allowedOrigins, webChatPublicOrigin, webChatSelfOrigin(c));
          if (!cors.allowed) return webChatOriginForbidden(c);
          corsOrigin = cors.corsOrigin;
          if (!isValidWebChatToken(token)) return webChatNotFound(c, corsOrigin, 'POST, OPTIONS');
          const payload = await c.req.json().catch(() => null);
          const updated = await webChatMarkRead(runtime, widgetKey, token, payload);
          if (!updated) return webChatNotFound(c, corsOrigin, 'POST, OPTIONS');
          return c.json(updated, 200, webChatCorsHeaders(corsOrigin, 'POST, OPTIONS'));
        } catch (error) {
          webChatApplyHeaders(c, webChatCorsHeaders(corsOrigin, 'POST, OPTIONS'));
          return problem(c, error);
        }
      },
    );
    // The post's images and video (#624): ids per channel, then each file by id, both for the link's token only.
    const reviewFiles = deps.reviewLimits?.files ?? new RateLimiter({ perMinute: REVIEW_FILES_PER_MINUTE });
    // Files read whole into memory (no download URL to hand out) at most this many at once, across every client: the
    // route needs no account, so its memory is capped here, not only per request.
    let reviewStreams = 0;
    const REVIEW_STREAMS_MAX = 4;
    app.post('/api/review/media', bodyLimit({ maxSize: 1024 }), async (c) => {
      setReviewSecurityHeaders(c);
      const limited = reviewBudget(c, reviewLimits.views);
      if (limited) return limited;
      try {
        const media = await reviewMedia(runtime, await c.req.json().catch(() => null));
        return media ? c.json({ channels: media }) : c.json({ code: 'REVIEW_LINK_INVALID', message: 'Liên kết duyệt không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        return problem(c, error);
      }
    });
    app.post('/api/review/file', bodyLimit({ maxSize: 1024 }), async (c) => {
      setReviewSecurityHeaders(c);
      const limited = reviewBudget(c, reviewFiles);
      if (limited) return limited;
      try {
        if (reviewStreams >= REVIEW_STREAMS_MAX) return c.json({ code: 'RATE_LIMITED', message: 'Máy chủ đang bận, hãy thử lại sau ít giây', retryAfterSeconds: 2 }, 429);
        reviewStreams += 1;
        let file: Awaited<ReturnType<typeof reviewFile>>;
        try {
          file = await reviewFile(runtime, deps.store, await c.req.json().catch(() => null));
        } finally {
          reviewStreams -= 1;
        }
        if (!file) {
          return c.json({ code: 'REVIEW_LINK_INVALID', message: 'Liên kết duyệt không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
        }
        // A presigned GET of the exact version: the page fetches it itself, without this request's headers.
        if ('url' in file) {
          return c.json({ url: file.url });
        }
        return new Response(body(file.bytes), {
          headers: {
            'content-type': file.type,
            'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
            'content-security-policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-robots-tag': 'noindex, nofollow',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });
    app.post('/api/review/answer', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
      setReviewSecurityHeaders(c);
      const limited = reviewBudget(c, reviewLimits.answers);
      if (limited) return limited;
      try {
        const done = await reviewAnswer(runtime, await c.req.json().catch(() => null), { tokenLimit: reviewAnswerTokens });
        return done ? c.json(done) : c.json({ code: 'REVIEW_LINK_INVALID', message: 'Liên kết duyệt không hợp lệ, đã bị thu hồi hoặc đã hết hạn' }, 404);
      } catch (error) {
        if (error instanceof DomainError && error.code === 'RATE_LIMITED') {
          const wait = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
          if (typeof wait === 'number' && Number.isFinite(wait) && wait > 0) {
            c.header('retry-after', String(Math.ceil(wait)));
          }
          return c.json({ code: 'RATE_LIMITED', message: error.message, retryAfterSeconds: typeof wait === 'number' ? Math.ceil(wait) : 60 }, 429);
        }
        return problem(c, error);
      }
    });
  }

  // The invalidation stream (issue #69). EventSource sends no Authorization header, so this route runs before the
  // bearer middleware below and authenticates with a one-time ticket instead (POST /api/stream/tickets, which does go
  // through it): the ticket is redeemed once (capped per client address and per process, issue #281), then come the
  // same per-user request limit, a connection slot, and the session check and membership of the ticket's org, all
  // before the stream opens.
  const stream = deps.stream;
  if (stream) {
    const redeemFailures = stream.redeemFailures ?? new RateLimiter({ perMinute: STREAM_REDEEM_FAILURES_PER_MINUTE });
    const redeems = stream.redeems ?? new ConcurrencyLimiter({ total: STREAM_REDEEMS_IN_FLIGHT, perKey: STREAM_REDEEMS_IN_FLIGHT_PER_CLIENT });
    const unavailable = (c: Context) => {
      c.header('retry-after', String(STREAM_RETRY_SECONDS));
      return c.json({ code: 'STREAM_UNAVAILABLE', message: 'Kênh cập nhật tạm thời không hoạt động' }, 503);
    };
    const rateLimited = (c: Context, retryAfterSeconds: number) => {
      c.header('retry-after', String(retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds }, 429);
    };
    app.get('/api/stream', async (c) => {
      // Hono answers HEAD with this route and drops the body: a stream nobody reads would hold a slot.
      if (c.req.method !== 'GET') return c.json({ code: 'METHOD_NOT_ALLOWED' }, 405);
      const ticket = c.req.query('ticket');
      const refused = () => c.json({ code: 'STREAM_TICKET_INVALID', message: 'Vé kết nối không hợp lệ hoặc đã hết hạn' }, 401);
      if (!wellFormedTicket(ticket)) return refused();
      // Checked before the redeem: a stream this process cannot feed is refused without using the ticket.
      if (!stream.hub.ready) return unavailable(c);
      // The address the email budget uses too (the socket, or the entry the trusted proxies appended; IPv6 by /64).
      const client = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const budget = redeemFailures.peek(client);
      if (!budget.allowed) return rateLimited(c, budget.retryAfterSeconds);
      const inFlight = redeems.tryAcquire(client);
      if (!inFlight) {
        c.header('retry-after', String(STREAM_RETRY_SECONDS));
        return c.json({ code: 'STREAM_BUSY', message: 'Quá nhiều kết nối cập nhật đang mở' }, 503);
      }
      let binding: TicketBinding | null;
      try {
        binding = await stream.tickets.redeem(ticketHash(ticket));
      } catch (error) {
        console.error('[stream] ticket not redeemed:', error instanceof Error ? error.message : error);
        return unavailable(c);
      } finally {
        inFlight();
      }
      if (!binding) {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        redeemFailures.take(client);
        return refused();
      }
      const decision = limiter?.take(binding.userId);
      if (decision && !decision.allowed) return rateLimited(c, decision.retryAfterSeconds);
      const release = stream.slots.tryAcquire(binding.userId);
      if (!release) {
        c.header('retry-after', String(STREAM_RETRY_SECONDS));
        return c.json({ code: 'STREAM_BUSY', message: 'Quá nhiều kết nối cập nhật đang mở' }, 503);
      }
      const actor = ticketActor(binding);
      const orgId = binding.orgId;
      // The stream's access line names the org the ticket was issued for (#2175).
      setLogContext({ orgId });
      // The check also answers the legal-entity scope the stream's hints are filtered by (#1692).
      // And the apps the org has off now (ADR-0053): a stream does not push the hints of an app that is off, and re-reads this on every check. A check that cannot
      // tell leaves the filter out, as the app's own calls into an off app are refused by the runtime anyway.
      // The apps off at the last check that could read them: a read that fails keeps that filter in force (it never widens a stream), and logs the error's class.
      let lastAppsOff: ReadonlySet<string> | null = null;
      const check = async () => {
        const scope = streamScopeOf(await runtime.query(STREAM_CHECK_QUERY, {}, { actor, orgId }));
        const on = await runtime.effectiveModules(orgId).catch((error: unknown) => {
          console.warn(`[stream] the apps of org ${orgId.slice(0, 8)} could not be read: ${error instanceof Error ? error.name : typeof error}`);
          return null;
        });
        if (on === null) return lastAppsOff && lastAppsOff.size > 0 ? { ...scope, appsOff: lastAppsOff } : scope;
        // An app this deployment does not run is not "off": nothing writes its rows, and a runtime without it (a kernel-only one) is not filtering.
        const appsOff = new Set(STREAM_FILTERED_APPS.filter((app) => runtime.installed(app) && !on.includes(app)));
        lastAppsOff = appsOff;
        return appsOff.size === 0 ? scope : { ...scope, appsOff };
      };
      let scope: StreamScope;
      try {
        scope = await check();
      } catch (error) {
        release();
        return problem(c, error);
      }
      // The listener may have dropped, or the process begun to stop, while the checks ran.
      if (!stream.hub.ready) {
        release();
        return unavailable(c);
      }
      const encoder = new TextEncoder();
      let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
      let unsubscribe = () => {};
      const connection = new StreamConnection({
        orgId,
        // Hints about a member's own rows (a notification) go only to that member's streams (#1702).
        userId: binding.userId,
        scope,
        check,
        ...(stream.rechecks ? { gate: stream.rechecks } : {}),
        recheckMs: stream.recheckSeconds * 1000,
        endsAt: Math.min(binding.tokenExp * 1000, Date.now() + MAX_STREAM_LIFETIME_MS),
        write: (chunk) => {
          if (!controller) return false;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            return false;
          }
          // Negative once more than the queue's high-water mark (0) is unread.
          return (controller.desiredSize ?? 0) > -MAX_BUFFERED_BYTES;
        },
        end: () => {
          try {
            controller?.close();
          } catch {
            // Already closed, or cancelled by the client.
          }
        },
        onClosed: () => {
          unsubscribe();
          release();
        },
      });
      const body = new ReadableStream<Uint8Array>(
        {
          start(ctrl) {
            controller = ctrl;
          },
          // The client went away.
          cancel() {
            connection.finish();
          },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: 0 }),
      );
      c.req.raw.signal.addEventListener('abort', () => connection.finish(), { once: true });
      unsubscribe = stream.hub.subscribe(connection);
      connection.open(stream.recheckSeconds);
      // A client that left during the checks above never fires abort again, and its body is never cancelled.
      if (c.req.raw.signal.aborted) connection.finish();
      return new Response(body, {
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
          'x-content-type-options': 'nosniff',
        },
      });
    });
  }

  // Playback of one meeting's video by a short-lived signed ticket (#2703). A `<video>` cannot send the bearer header, so this
  // route runs before the bearer middleware below and the credential is the ticket POST /api/meetings/:id/video/ticket
  // issued (stateless: an HMAC under a key the credential broker derives for this one purpose). The ticket only says who
  // asked, for which meeting, video file and key, until when. EVERY request, each range included, then checks again that
  // the session is live (kernel.stream.check) and runs the reader-checked media query as the ticket's user, so a revoked
  // session or a removed reader loses access on the next request. One answer, 401 VIDEO_TICKET_INVALID, for every
  // refusal; each one counts against a per-client budget. GET and HEAD only. The ticket is read from the query and goes to
  // no log (the access line names the route pattern); no CORS headers (a media element makes a no-cors request).
  const videoTicketFailures = deps.videoTicketFailures ?? new RateLimiter({ perMinute: STREAM_REDEEM_FAILURES_PER_MINUTE });
  const videoStreams = deps.videoStreams ?? new ConcurrencyLimiter({ total: config.MEETINGS_VIDEO_STREAMS_MAX, perKey: VIDEO_STREAMS_PER_USER });
  const videoTicketKey = (keyId: string): Buffer | null => {
    try {
      const broker = deps.broker ?? createCredentialBroker(config);
      if (broker.deriveKey) return broker.deriveKey(keyId, MEDIA_TICKET_KEY_LABEL);
      return broker.derive && broker.keyId === keyId ? broker.derive(MEDIA_TICKET_KEY_LABEL) : null;
    } catch {
      // An unknown key id (a rotated-out key) is no key.
      return null;
    }
  };
  const VIDEO_TICKET_RESPONSE_HEADERS = {
    'referrer-policy': 'no-referrer',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': 'inline',
  } as const;
  app.get('/api/meetings/:id/video/stream', async (c) => {
    for (const [name, value] of Object.entries(VIDEO_TICKET_RESPONSE_HEADERS)) c.header(name, value);
    const client = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
    // A refusal costs the client one token of the failure budget, and its check awaits the database. So the token is reserved here, before
    // anything is awaited, and given back when the request is not refused: parallel requests cannot all pass a peek before the first
    // refusal is charged (#2965), and a valid request costs nothing in the end.
    const budget = videoTicketFailures.take(client);
    if (!budget.allowed) {
      c.header('retry-after', String(budget.retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: budget.retryAfterSeconds }, 429);
    }
    const outcome = { refused: false };
    try {
      return await streamByTicket(c, outcome);
    } finally {
      if (!outcome.refused) videoTicketFailures.refund(client);
    }
  });

  // The checks of a ticket request and, once they pass, the answer. A refusal marks the outcome, so its reserved token stays spent.
  async function streamByTicket(c: Context, outcome: { refused: boolean }): Promise<Response> {
    // The same answer for every refusal, and a failure against the client's budget.
    const refused = () => {
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      outcome.refused = true;
      return c.json({ code: 'VIDEO_TICKET_INVALID' }, 401);
    };
    const ticket = c.req.query('ticket');
    if (!wellFormedMediaTicket(ticket)) return refused();
    const keyId = peekMediaTicketKeyId(ticket);
    const key = keyId === null ? null : videoTicketKey(keyId);
    if (!key) return refused();
    const payload = verifyMediaTicket(ticket, key, Math.floor(Date.now() / 1000));
    key.fill(0);
    const meetingId = c.req.param('id') ?? '';
    if (!payload || payload.purpose !== MEDIA_TICKET_PURPOSE || payload.meetingId !== meetingId.toLowerCase()) return refused();
    // The request limit of the user the ticket proves, as the bearer routes have.
    const decision = limiter?.take(payload.userId);
    if (decision && !decision.allowed) {
      c.header('retry-after', String(decision.retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
    }
    setLogContext({ orgId: payload.orgId });
    const actor: UserActor = { type: 'user', userId: payload.userId, aal: payload.aal, sessionId: payload.sessionId, mfaAt: payload.mfaAt };
    // A refusal of the database (session gone, member gone, reader removed, retention over, key shredded) is the same 401;
    // anything else (the database down) is an error of ours.
    const fail = (error: unknown) => (error instanceof DomainError && error.status >= 400 && error.status < 500 ? refused() : problem(c, error));
    try {
      await runtime.query(STREAM_CHECK_QUERY, {}, { actor, orgId: payload.orgId });
    } catch (error) {
      return fail(error);
    }
    const release = videoStreams.tryAcquire(payload.userId);
    if (!release) {
      c.header('retry-after', String(VIDEO_STREAMS_RETRY_SECONDS));
      return c.json({ code: 'RATE_LIMITED', message: 'Quá nhiều luồng video đang mở, hãy thử lại sau', retryAfterSeconds: VIDEO_STREAMS_RETRY_SECONDS }, 429);
    }
    return serveMeetingMedia(c, {
      kind: 'video',
      actor,
      orgId: payload.orgId,
      meetingId: payload.meetingId,
      headOnly: c.req.method === 'HEAD',
      headers: { ...VIDEO_TICKET_RESPONSE_HEADERS },
      expect: { fileId: payload.fileId, keyId: payload.keyId },
      // A player sends several overlapping ranges: the per-user cap above bounds it, not the one-slot large-transfer limiter.
      ownLimit: true,
      recheck: async () => {
        if (Math.floor(Date.now() / 1000) >= payload.exp) throw new DomainError('VIDEO_TICKET_INVALID', 401, 'The video ticket expired');
        await runtime.query(STREAM_CHECK_QUERY, {}, { actor, orgId: payload.orgId });
      },
      onFinished: release,
      fail,
    });
  }

  // Sandboxed email template preview by short-lived HMAC ticket (#541, Email E4).
  // Runs before the bearer middleware because an <iframe sandbox=""> cannot carry custom headers; every GET verifies
  // the HMAC ticket, re-checks the live session (kernel.stream.check), and invokes email.template.preview_html as the
  // ticket's user. Served with `sandbox` CSP (no scripts, no same-origin) so template HTML cannot run JS or read cookies.
  const emailPreviewFailures = new RateLimiter({ perMinute: STREAM_REDEEM_FAILURES_PER_MINUTE });
  const trimTrailingSlashes = (raw: string): string => {
    let end = raw.length;
    while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
    return end === raw.length ? raw : raw.slice(0, end);
  };
  const derivePreviewTicketKey = (): Buffer | null => {
    try {
      const broker = deps.broker ?? createCredentialBroker(config);
      if (broker.id !== 'none' && broker.derive) {
        return broker.derive(EMAIL_PREVIEW_TICKET_KEY_LABEL);
      }
    } catch {
      // Fall through to AUTH_JWT_SECRET check below.
    }
    if (typeof config.AUTH_JWT_SECRET === 'string' && config.AUTH_JWT_SECRET.length > 0) {
      return emailPreviewTicketKey(config.AUTH_JWT_SECRET);
    }
    return null;
  };
  const previewOriginOrNull = (raw: string | undefined): string | null => {
    if (!raw) return null;
    try {
      return new URL(raw).origin;
    } catch {
      return null;
    }
  };
  const previewFrameAncestors = [
    ...new Set(
      ["'self'", previewOriginOrNull(appUrl(config)), previewOriginOrNull(config.PUBLIC_URL), ...config.APP_URL_ALIASES, ...config.CORS_ALLOWED_ORIGINS].filter(
        (origin): origin is string => Boolean(origin),
      ),
    ),
  ];
  app.get('/api/email/preview', async (c) => {
    if (!runtime.installed('email')) return c.notFound();
    const client = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
    const budget = emailPreviewFailures.take(client);
    if (!budget.allowed) {
      c.header('retry-after', String(budget.retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: budget.retryAfterSeconds }, 429);
    }
    const outcome = { refused: false };
    try {
      const refused = () => {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        outcome.refused = true;
        return c.json({ code: 'EMAIL_PREVIEW_TICKET_INVALID' }, 401);
      };
      const ticket = c.req.query('ticket');
      if (!wellFormedEmailPreviewTicket(ticket)) return refused();
      const key = derivePreviewTicketKey();
      if (!key) return refused();
      const payload = verifyEmailPreviewTicket(ticket, key, Math.floor(Date.now() / 1000));
      key.fill(0);
      if (!payload || payload.purpose !== EMAIL_PREVIEW_TICKET_PURPOSE) return refused();
      const decision = limiter?.take(payload.userId);
      if (decision && !decision.allowed) {
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      setLogContext({ orgId: payload.orgId });
      const actor: UserActor = { type: 'user', userId: payload.userId, aal: payload.aal, sessionId: payload.sessionId, mfaAt: payload.mfaAt };
      let rendered: { subject: string; html: string; text: string; blockRemoteImages?: boolean };
      try {
        await runtime.query(STREAM_CHECK_QUERY, {}, { actor, orgId: payload.orgId });
        rendered = await runtime.query<{ subject: string; html: string; text: string; blockRemoteImages?: boolean }>(
          'email.template.preview_html',
          { target: payload.target, brandName: config.BRAND_NAME, publicUrl: appUrl(config) },
          { actor, orgId: payload.orgId },
        );
      } catch (error) {
        if (error instanceof DomainError && error.status >= 400 && error.status < 500) return refused();
        return problem(c, error);
      }
      return new Response(rendered.html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': emailPreviewCsp(previewFrameAncestors, rendered.blockRemoteImages === true),
          'referrer-policy': 'no-referrer',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'content-disposition': 'inline',
        },
      });
    } finally {
      if (!outcome.refused) emailPreviewFailures.refund(client);
    }
  });

  // Sandboxed HTML message preview for Ludy Mail (#13487, Refs #13355, ADR-0071).
  // Ticket-authenticated, bound to active session/user/org/mailbox RLS, with strict sandbox CSP.
  const mailPreviewFailures = new RateLimiter({ perMinute: STREAM_REDEEM_FAILURES_PER_MINUTE });
  const escapePlainTextHtml = (text: string): string =>
    text
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  app.get('/api/mail/message-preview', async (c) => {
    if (!runtime.installed('mail')) return c.notFound();
    const client = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
    const budget = mailPreviewFailures.take(client);
    if (!budget.allowed) {
      c.header('retry-after', String(budget.retryAfterSeconds));
      return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: budget.retryAfterSeconds }, 429);
    }
    const outcome = { refused: false };
    try {
      const refused = () => {
        warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
        outcome.refused = true;
        return c.json({ code: 'MAIL_PREVIEW_TICKET_INVALID' }, 401);
      };
      const ticket = c.req.query('ticket');
      if (!wellFormedMailPreviewTicket(ticket)) return refused();
      const key = deriveMailPreviewTicketKey();
      if (!key) return refused();
      let payload;
      try {
        payload = verifyMailPreviewTicket(ticket, key, Math.floor(Date.now() / 1000));
      } finally {
        key.fill(0);
      }
      if (!payload || payload.purpose !== MAIL_PREVIEW_TICKET_PURPOSE) return refused();
      const decision = limiter?.take(payload.userId);
      if (decision && !decision.allowed) {
        c.header('retry-after', String(decision.retryAfterSeconds));
        return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds: decision.retryAfterSeconds }, 429);
      }
      setLogContext({ orgId: payload.orgId });
      const actor: UserActor = {
        type: 'user',
        userId: payload.userId,
        aal: payload.aal,
        sessionId: payload.sessionId,
        mfaAt: payload.mfaAt,
      };
      let source: MailMessagePreviewSourceView;
      try {
        await runtime.query(STREAM_CHECK_QUERY, {}, { actor, orgId: payload.orgId });
        source = await runtime.query<MailMessagePreviewSourceView>(
          'mail.message.preview_source',
          { messageId: payload.messageId },
          { actor, orgId: payload.orgId },
        );
      } catch (error) {
        if (error instanceof DomainError && error.status >= 400 && error.status < 500) return refused();
        return problem(c, error);
      }

      let htmlBody: string;
      if (source.sanitizedHtmlKey) {
        const keyLower = source.sanitizedHtmlKey.toLowerCase();
        const expectedPrefix = `mail/${payload.orgId.toLowerCase()}/`;
        const expectedSha = keyLower.startsWith(expectedPrefix) ? keyLower.slice(expectedPrefix.length) : '';
        if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
          return refused();
        }
        try {
          const bytes = await store.get(source.sanitizedHtmlKey, null, 2 * 1024 * 1024);
          if (sha256Hex(bytes) !== expectedSha) {
            return refused();
          }
          htmlBody = await embedMailInlineImages(Buffer.from(bytes).toString('utf8'), source.parts, { orgId: payload.orgId, store });
        } catch (error) {
          if (error instanceof BlobNotFoundError) {
            htmlBody = `<!doctype html><html><head><meta charset="utf-8"></head><body><pre style="white-space:pre-wrap;font-family:system-ui,-apple-system,sans-serif;margin:0">${escapePlainTextHtml(source.bodyText)}</pre></body></html>`;
          } else {
            return problem(c, error);
          }
        }
      } else {
        htmlBody = `<!doctype html><html><head><meta charset="utf-8"></head><body><pre style="white-space:pre-wrap;font-family:system-ui,-apple-system,sans-serif;margin:0">${escapePlainTextHtml(source.bodyText)}</pre></body></html>`;
      }

      return new Response(htmlBody, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': mailPreviewCsp(previewFrameAncestors, payload.allowRemoteImages),
          'referrer-policy': 'no-referrer',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'cross-origin-resource-policy': 'same-site',
          'content-disposition': 'inline',
        },
      });
    } finally {
      if (!outcome.refused) mailPreviewFailures.refund(client);
    }
  });

  const rateLimited = (c: Context, retryAfterSeconds: number) => {
    c.header('retry-after', String(retryAfterSeconds));
    return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds }, 429);
  };

  // Fails closed at the HTTP edge when app enablement lookup errors transiently (#3742).
  const requireAppOn = async (orgId: string, module: string): Promise<boolean> => {
    try {
      return await runtime.appOn(orgId, module, { fresh: true });
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError('SERVICE_UNAVAILABLE', 503, 'Không kiểm tra được trạng thái ứng dụng lúc này');
    }
  };

  // The Ludy extension trades the one-time code the signed-in member approved in the app for its token (issue #2582,
  // ADR-0047 point 10). Public by necessity: the extension holds no session, and the credential is the code, 256 random
  // bits that live five minutes, work once and are bound by PKCE (S256) to the verifier only the extension holds. A
  // body of at most 1 KB; a budget per client address; the code and the verifier checked for shape before the database
  // is asked; one answer, 400, for every refusal (unknown, used, expired or wrong code or verifier, a member who left),
  // which says nothing of any org. Only hashes reach SQL. The answer is never cached.
  const extensionTokenLimit = deps.extensionTokenLimit ?? new RateLimiter({ perMinute: EXTENSION_TOKEN_EXCHANGES_PER_MINUTE });
  app.post('/api/extension/token', bodyLimit({ maxSize: 1024 }), async (c) => {
    c.header('cache-control', 'no-store');
    const decision = extensionTokenLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
    if (!decision.allowed) {
      warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
      return rateLimited(c, decision.retryAfterSeconds);
    }
    const refused = () => c.json({ code: 'EXTENSION_CODE_INVALID', message: 'Mã đăng nhập tiện ích không hợp lệ hoặc đã hết hạn, hãy đăng nhập lại' }, 400);
    try {
      const input = (await c.req.json().catch(() => null)) as { code?: unknown; codeVerifier?: unknown; client?: unknown } | null;
      if (!input || typeof input !== 'object' || !wellFormedExtensionCode(input.code) || !wellFormedVerifier(input.codeVerifier)) return refused();
      const code = input.code;
      const verifier = input.codeVerifier;
      // The code is bound to the extension it was issued for (#2850): the exchange must come from that extension, which the browser
      // states in the Origin header (chrome-extension://<id>). A missing, malformed, unlisted or different origin gets the same
      // answer as a wrong code, and the code is not spent. Defence in depth only: a client outside the browser can set any Origin, so PKCE
      // and the allow-list stay the primary protection.
      // Ludy Desktop (#4515) sends no Origin and says client "desktop": the code must then be the one made for the reserved desktop id.
      // When DESKTOP_SIGN_IN is off (#4586), desktop exchanges are refused alike without spending any code.
      const extensionId = exchangeClientId(c.req.header('origin'), input.client);
      if (
        extensionId === null ||
        (extensionId === DESKTOP_CLIENT_ID ? config.DESKTOP_SIGN_IN !== 'on' : !allowedExtensionIds.includes(extensionId))
      ) {
        return refused();
      }
      const done = await runtime.orgless((db) => exchangeExtensionCode(db, code, verifier, extensionId));
      if (!done) return refused();
      // The audit row of the exchange (the definer has no member context to write one): as the member, with the new token.
      const scopes = done.exchange.scopes.filter((s): s is ExtensionScope => (EXTENSION_SCOPES as readonly string[]).includes(s));
      // The client gets the token only once this row is written. When it fails, the token row already exists and nobody
      // holds it: void it (its own system audit row follows) before answering, so no usable row is left behind (#2740).
      // Notes-only tokens audit through notes.extension.exchanged because kernel.extension.token.exchanged requires 'meetings' (#3560).
      // A desktop exchange is audited in the same transaction by the exchange definer (kernel.extension.desktop.exchanged, #4515; even when it holds the meetings capture scope, #4516).
      const exchangeAuditCommand = scopes.includes('meetings') ? 'kernel.extension.token.exchanged' : 'notes.extension.exchanged';
      try {
        if (extensionId !== DESKTOP_CLIENT_ID) {
          await runtime.execute(
            exchangeAuditCommand,
            { codeId: done.exchange.codeId },
            { actor: { type: 'user', userId: done.exchange.userId, aal: 'aal1', mfaAt: null, extension: { tokenId: done.exchange.tokenId, scopes, client: 'extension' } }, orgId: done.exchange.orgId },
          );
        }
      } catch (error) {
        const voided = await runtime.orgless((db) => voidUndeliveredExtensionToken(db, done.token)).catch(() => false);
        // The clean-up did not void the row: it was already revoked (a demotion raced the exchange) or the clean-up itself failed, in which
        // case a live row nobody holds is left behind and expires on its own. Ids only.
        if (!voided) logEvent('error', 'extension exchange failed and its clean-up did not void the token row', { tokenId: done.exchange.tokenId, orgId: done.exchange.orgId });
        throw error;
      }
      const desktopCaptureOff = extensionId === DESKTOP_CLIENT_ID && config.MEETINGS_DESKTOP_CAPTURE !== 'on';
      const returnedScopes = desktopCaptureOff
        ? done.exchange.scopes.filter((s) => s !== 'meetings' && s !== 'agenda')
        : done.exchange.scopes;
      return c.json({
        token: done.token,
        tokenId: done.exchange.tokenId,
        orgId: done.exchange.orgId,
        ...(extensionId === DESKTOP_CLIENT_ID ? { userId: done.exchange.userId } : {}),
        scopes: returnedScopes,
        expiresAt: done.exchange.expiresAt,
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // The meeting bot's two routes (L4b-3, #6081, ADR-0052). Neither takes a browser session or an extension token: the bot proves itself with the single-use capture grant (the exchange) and then with the session
  // token the exchange issued (every piece), each stored only as a hash. Both answer 404 while the deployment's bot switch (MEETINGS_BOT) is off, and the one 401 below, with no hint, for every other refusal. The token
  // makes the recorder's own user actor carrying the `bot` facet, which the runtime restricts to meetings.bot.chunk for the session's own meeting; the meeting comes from the verified session, never from the request.
  const botBilling: BotBilling = deps.billing ?? { entitlements: async () => ['full'] };
  const botRefusals = new RateLimiter({ perMinute: BOT_REFUSALS_PER_MINUTE });
  const botExchanges = new RateLimiter({ perMinute: BOT_EXCHANGES_PER_MINUTE });
  const botChunks = new RateLimiter({ perMinute: BOT_CHUNKS_PER_MINUTE });
  const botRefused = (c: Context) => {
    botRefusals.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
    c.header('cache-control', 'no-store');
    return c.json({ code: 'UNAUTHENTICATED', message: 'Không hợp lệ' }, 401);
  };
  const botTooMany = (c: Context, retryAfterSeconds: number) => {
    c.header('retry-after', String(retryAfterSeconds));
    return c.json({ code: 'RATE_LIMITED', message: 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', retryAfterSeconds }, 429);
  };
  app.post('/api/bot/exchange', bodyLimit({ maxSize: 1024 }), async (c) => {
    try {
      if (config.MEETINGS_BOT !== 'on' || !runtime.installed('meetings')) return c.json({ code: 'NOT_FOUND', message: 'Không tìm thấy' }, 404);
      const bucket = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const refused = botRefusals.peek(bucket);
      if (!refused.allowed) return botTooMany(c, refused.retryAfterSeconds);
      const decision = botExchanges.take(bucket);
      if (!decision.allowed) return botTooMany(c, decision.retryAfterSeconds);
      const body: unknown = await c.req.json().catch(() => null);
      const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
      if (!record || Object.keys(record).length !== 2) return botRefused(c);
      const done = await runtime.orgless((db) => exchangeBotGrant(db, record.grant, record.meetingId, botBilling));
      if (!done) return botRefused(c);
      c.header('cache-control', 'no-store');
      return c.json({ token: done.token, sessionId: done.sessionId, meetingId: done.meetingId, expiresAt: done.expiresAt });
    } catch (error) {
      return problem(c, error);
    }
  });
  app.post('/api/bot/chunk', async (c) => {
    // When the request came in (the notice gate at the edge and the one in the transaction both count the kernel's own time from here).
    const arrivedAt = performance.now();
    try {
      if (config.MEETINGS_BOT !== 'on' || !runtime.installed('meetings')) return c.json({ code: 'NOT_FOUND', message: 'Không tìm thấy' }, 404);
      const bucket = clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS));
      const refused = botRefusals.peek(bucket);
      if (!refused.allowed) return botTooMany(c, refused.retryAfterSeconds);
      const token = botTokenOf(c.req.header('authorization'));
      const facts = token === null ? null : await runtime.orgless((db) => verifyBotToken(db, token, botBilling));
      if (!facts) return botRefused(c);
      const decision = botChunks.take(facts.sessionId);
      if (!decision.allowed) return botTooMany(c, decision.retryAfterSeconds);
      c.header('cache-control', 'no-store');
      // The notice gate before the body: a piece the recorder's confirmation does not cover is refused here, before one byte of it is read, sealed or stored (#7106). The gate in the transaction of
      // meetings.bot.chunk stays as defence in depth. A claim that is not a whole number is left to takeLivePiece, which answers 400 for it.
      const claimed = c.req.query('startedAgoMs') ?? '';
      const noticeRefusal = noticeRefusalAtEdge(facts, /^\d{1,9}$/.test(claimed) ? Number(claimed) : 0, performance.now() - arrivedAt);
      if (noticeRefusal === 'BOT_NOTICE_PENDING') throw new DomainError('BOT_NOTICE_PENDING', 409, 'The bot has not told the participants it is recording yet');
      if (noticeRefusal === 'BOT_PIECE_BEFORE_NOTICE') throw new DomainError('BOT_PIECE_BEFORE_NOTICE', 409, 'The piece holds audio from before the participants were told');
      return await takeLivePiece(c, {
        arrivedAt,
        actor: botActorOf(facts),
        orgId: facts.orgId,
        meetingId: facts.meetingId,
        command: 'meetings.bot.chunk',
        key: facts.sessionId,
        limiter: botLiveChunks,
        // A refusal the command or the org context raised inside the transaction (a session that ended, a recorder who left or was disabled meanwhile: 401 or 403) is the same one 401, counted like any other refusal.
        refusal: (error) => (isBotRefusal(error) ? botRefused(c) : null),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Everything below requires a signed-in user, and is limited per user (plan §4.4 step 0) before any command or
  // query runs. The token is verified first, so the key is a user the token proves; authenticate() writes to the
  // database only when its identity cache misses (once per user and process every few minutes), never per request.
  const extensionBearerLimit = deps.extensionBearerLimit ?? new RateLimiter({ perMinute: EXTENSION_BEARER_PER_MINUTE });
  const extensionWriteLimit = deps.extensionWriteLimit !== undefined ? deps.extensionWriteLimit : new RateLimiter({ perMinute: EXTENSION_WRITES_PER_MINUTE });
  app.use('/api/*', async (c, next) => {
    let user: AuthUser;
    try {
      const authHeader = c.req.header('authorization');
      // Read as authenticate() reads it (a scheme, then the token trimmed), so extra spaces do not skip the count.
      if (authHeader?.startsWith('Bearer ') && authHeader.slice(7).trim().startsWith('crx_')) {
        const decision = extensionBearerLimit.take(clientBucket(clientIp(c, config.TRUSTED_PROXY_HOPS)));
        if (!decision.allowed) {
          warnIfUntrustedProxy(c, config.TRUSTED_PROXY_HOPS);
          return rateLimited(c, decision.retryAfterSeconds);
        }
      }
      user = await authenticate(authHeader);
    } catch (error) {
      return problem(c, error);
    }
    // A Ludy extension token (issue #2582) reaches only the routes its scopes open, listed in auth-extension.ts: refused
    // here, before any handler, body read or database call, on every other route. The raw path is the one checked, so
    // nothing a router decodes later can name a route the list does not. When MEETINGS_DESKTOP_CAPTURE is off, desktop tokens strip only meetings/agenda while keeping notes/notifications (#4886).
    if (user.extension) {
      const stripCapture =
        user.extension.client === 'desktop' &&
        config.MEETINGS_DESKTOP_CAPTURE !== 'on' &&
        user.extension.scopes.some((s) => s === 'meetings' || s === 'agenda');
      const extension = stripCapture
        ? { ...user.extension, scopes: user.extension.scopes.filter((s) => s !== 'meetings' && s !== 'agenda') }
        : user.extension;
      if (extension !== user.extension) user = { ...user, extension };
      const checked = authorizeExtensionRoute(extension.scopes, c.req.method, new URL(c.req.url).pathname, extension.client ?? 'extension');
      if (!checked.ok) return problem(c, checked.error);
      if (checked.route.write && extensionWriteLimit) {
        const writeDecision = extensionWriteLimit.take(`extension:${extension.tokenId}`);
        if (!writeDecision.allowed) return rateLimited(c, writeDecision.retryAfterSeconds);
      }
    }
    // A token's requests count against its own budget, so a stolen token cannot use up its member's.
    const decision = limiter?.take(user.extension ? `extension:${user.extension.tokenId}` : user.userId);
    if (decision && !decision.allowed) {
      return rateLimited(c, decision.retryAfterSeconds);
    }
    c.set('user', user);
    await next();
  });

  // A one-time ticket for GET /api/stream (issue #69), bound to this token's user, session, assurance and expiry and to
  // the org of the request, issued after that org's session check and membership. No body is read.
  if (stream) {
    app.post('/api/stream/tickets', bodyLimit({ maxSize: 1024 }), async (c) => {
      try {
        const user = c.get('user');
        // Fail closed: without the token's exp a stream could outlive the token (jwt mode trusts it until then).
        const tokenExp = user.tokenExp;
        if (tokenExp === undefined) throw new DomainError('STREAM_UNAVAILABLE', 503, 'Kênh cập nhật tạm thời không hoạt động');
        const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
        await runtime.query(STREAM_CHECK_QUERY, {}, { actor: actorOf(user), orgId });
        const { ticket, hash } = newTicket();
        const issued = await stream.tickets.issue(hash, {
          userId: user.userId,
          orgId,
          sessionId: user.sessionId,
          aal: user.aal,
          mfaAt: user.mfaAt,
          tokenExp,
        });
        // The token expired between its check above and the database's: sign in again (401), not wait (429).
        if (issued === 'expired') throw new DomainError('UNAUTHENTICATED', 401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');
        if (issued === 'limit') {
          c.header('retry-after', String(STREAM_TICKET_TTL_SECONDS));
          throw new DomainError('RATE_LIMITED', 429, 'Quá nhiều yêu cầu mở kênh cập nhật, hãy thử lại sau');
        }
        c.header('cache-control', 'no-store');
        return c.json({ ticket, expiresInSeconds: STREAM_TICKET_TTL_SECONDS });
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // A short-lived ticket for GET /api/meetings/:id/video/stream (#2703), behind the bearer check above (so the per-user
  // request limit applies, and an extension token never gets here: the route is in no extension scope). It is issued only to a
  // current reader of a meeting that keeps video (the same reader-checked query the playback runs), bound to the org, the
  // user, the session, the meeting, the video file and its key, for at most ten minutes and never past the bearer token's own
  // expiry. No body is read.
  app.post('/api/meetings/:id/video/ticket', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      if (!runtime.installed('meetings')) return c.notFound();
      const user = c.get('user');
      const nowSeconds = Math.floor(Date.now() / 1000);
      // Fail closed: without the token's exp a ticket could outlive the token (jwt mode trusts it until then).
      const tokenExp = user.tokenExp;
      if (tokenExp === undefined) throw new DomainError('VIDEO_TICKET_UNAVAILABLE', 503, 'Không thể cấp vé xem video lúc này');
      if (tokenExp <= nowSeconds) throw new DomainError('UNAUTHENTICATED', 401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const meetingId = c.req.param('id');
      const media = await runtime.query<{ fileId: string; keyId: string }>('meetings.meeting.media_meta', { meetingId, kind: 'video' }, { actor: actorOf(user), orgId });
      const key = videoTicketKey(media.keyId);
      if (!key) throw new DomainError('MEDIA_KEY_UNAVAILABLE', 503, 'Media decryption key unavailable');
      const exp = Math.min(nowSeconds + MEDIA_TICKET_MAX_TTL_SECONDS, tokenExp);
      const ticket = signMediaTicket(key, {
        keyId: media.keyId,
        orgId,
        userId: user.userId,
        sessionId: user.sessionId,
        aal: user.aal,
        mfaAt: user.mfaAt,
        meetingId: meetingId.toLowerCase(),
        fileId: media.fileId,
        purpose: MEDIA_TICKET_PURPOSE,
        iat: nowSeconds,
        exp,
      });
      key.fill(0);
      return c.json({ ticket, expiresInSeconds: exp - nowSeconds });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Short-lived ticket for GET /api/email/preview (#541, Email E4), behind bearer check.
  app.post('/api/email/preview/ticket', bodyLimit({ maxSize: 2048 }), async (c) => {
    c.header('cache-control', 'no-store');
    try {
      if (!runtime.installed('email')) return c.notFound();
      const user = c.get('user');
      const nowSeconds = Math.floor(Date.now() / 1000);
      const tokenExp = user.tokenExp;
      if (tokenExp === undefined) throw new DomainError('EMAIL_PREVIEW_UNAVAILABLE', 503, 'Không thể cấp vé xem trước email lúc này');
      if (tokenExp <= nowSeconds) throw new DomainError('UNAUTHENTICATED', 401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');
      const body = await c.req.json().catch(() => null);
      const parsed = zEmailPreviewTicketInput.safeParse(body);
      if (!parsed.success) throw new DomainError('VALIDATION', 422, 'Yêu cầu xem trước email không hợp lệ');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      await runtime.query(
        'email.template.preview_html',
        { target: parsed.data, brandName: config.BRAND_NAME, publicUrl: appUrl(config) },
        { actor: actorOf(user), orgId },
      );
      const exp = Math.min(nowSeconds + EMAIL_PREVIEW_TICKET_MAX_TTL_SECONDS, tokenExp);
      const key = derivePreviewTicketKey();
      if (!key) throw new DomainError('EMAIL_PREVIEW_UNAVAILABLE', 503, 'Không thể cấp vé xem trước email lúc này');
      const ticket = signEmailPreviewTicket(key, {
        orgId,
        userId: user.userId,
        sessionId: user.sessionId,
        aal: user.aal,
        mfaAt: user.mfaAt,
        target: parsed.data,
        purpose: EMAIL_PREVIEW_TICKET_PURPOSE,
        iat: nowSeconds,
        exp,
      });
      key.fill(0);
      const previewOrigin = trimTrailingSlashes(config.USER_CONTENT_URL ?? config.PUBLIC_URL);
      return c.json({
        previewUrl: `${previewOrigin}/api/email/preview?ticket=${encodeURIComponent(ticket)}`,
        expiresInSeconds: exp - nowSeconds,
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Short-lived ticket for GET /api/mail/message-preview (#13487, Refs #13355), behind bearer check.
  app.post('/api/mail/message-preview/ticket', bodyLimit({ maxSize: 2048 }), async (c) => {
    c.header('cache-control', 'no-store');
    try {
      if (!runtime.installed('mail')) return c.notFound();
      const user = c.get('user');
      const body = await c.req.json().catch(() => null);
      const parsed = zMailMessagePreviewTicketInput.safeParse(body);
      if (!parsed.success) throw new DomainError('VALIDATION', 422, 'Yêu cầu xem trước thư không hợp lệ');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      await runtime.query<MailMessagePreviewSourceView>(
        'mail.message.preview_source',
        { messageId: parsed.data.messageId },
        { actor: actorOf(user), orgId },
      );
      return c.json(
        mintMailPreviewTicket({
          orgId,
          user,
          messageId: parsed.data.messageId,
          allowRemoteImages: parsed.data.allowRemoteImages,
        }),
      );
    } catch (error) {
      return problem(c, error);
    }
  });

  // Host-aware External Email API v1.2 OpenAPI 3.1.0 specification (#11196), behind session bearer auth.
  // Resolves `servers` strictly against the configured API origin allowlist (never trusting arbitrary Host headers).
  // Intentionally skips `resolveOrg` / org membership checks (and ignores `x-ludy-org`) because the OpenAPI document
  // is static, tenant-free API contract metadata and leaks zero organization data.
  const allowedApiOrigins = apiOrigins(config);
  app.get('/api/email/openapi.json', (c) => {
    c.header('cache-control', 'no-store');
    c.header('referrer-policy', 'no-referrer');
    c.header('x-content-type-options', 'nosniff');
    c.header('vary', 'Host', { append: true });
    if (config.TRUSTED_PROXY_HOPS > 0) {
      c.header('vary', 'X-Forwarded-Host', { append: true });
    }
    if (!runtime.installed('email')) return c.notFound();
    const activeOrigin = resolveAllowedApiOrigin(
      config,
      {
        host: c.req.header('host'),
        xForwardedHost: c.req.header('x-forwarded-host'),
      },
      allowedApiOrigins,
    );
    const spec = buildEmailApiV1OpenApiSpec({
      activeOrigin,
      allowedOrigins: allowedApiOrigins,
    });
    return c.json(spec, 200);
  });

  // The member approves the Ludy extension for the org of the request (issue #2582): the sign-in page of the app calls this
  // with the member's own session after they chose the org and pressed "Cho phép". The code is made here and returned
  // here only; the command gets its hash, the PKCE challenge, the scopes and a device name. Never with an extension token.
  app.post('/api/extension/authorize', bodyLimit({ maxSize: 2 * 1024 }), async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      if (user.extension) throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      const parsed = zExtensionAuthorize.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new DomainError('INVALID', 422, 'Yêu cầu kết nối tiện ích không hợp lệ');
      const input = parsed.data;
      // Only an extension this deployment lists may receive a code (EXTENSION_IDS, #2740); the app checks the same list. Ludy Desktop (#4515/#4516/#4886)
      // is the one client that is not an extension: DESKTOP_CLIENT_ID is allowed when DESKTOP_SIGN_IN is on (#4586), and capture scopes (meetings/agenda) require MEETINGS_DESKTOP_CAPTURE=on.
      if (input.extensionId !== DESKTOP_CLIENT_ID && !allowedExtensionIds.includes(input.extensionId)) throw new DomainError('FORBIDDEN', 403, 'Tiện ích này không được phép kết nối với Ludy', { rule: 'extension_id' });
      if (input.extensionId === DESKTOP_CLIENT_ID && config.DESKTOP_SIGN_IN !== 'on') {
        throw new DomainError('FORBIDDEN', 403, 'Đăng nhập từ Ludy Desktop đã bị tắt trên máy chủ này', { rule: 'desktop_sign_in_off' });
      }
      const asksDesktopCapture = input.scopes.includes('meetings') || input.scopes.includes('agenda');
      if (input.extensionId === DESKTOP_CLIENT_ID && asksDesktopCapture && config.MEETINGS_DESKTOP_CAPTURE !== 'on') {
        throw new DomainError('FORBIDDEN', 403, 'Ghi âm cuộc họp từ Ludy Desktop chưa được bật trên máy chủ này', { rule: 'desktop_capture_off' });
      }
      // Only features this deployment runs: a scope of a module that is left out is not offered.
      if (input.scopes.includes('meetings') && !runtime.installed('meetings')) throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      if (input.scopes.includes('notes') && !runtime.installed('notes')) throw new DomainError('NOT_FOUND', 404, 'Mô-đun Ghi chú chưa được bật');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      // An org that switched Meetings or Notes off, or does not hold it, is not offered that scope either (ADR-0053).
      if (input.scopes.includes('meetings') && !(await requireAppOn(orgId, 'meetings'))) throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      if (input.scopes.includes('notes') && !(await requireAppOn(orgId, 'notes'))) throw new DomainError('NOT_FOUND', 404, 'Mô-đun Ghi chú chưa được bật');
      const code = newExtensionCode();
      const issued = await runtime.execute<{ expiresInSeconds: number }>(
        'kernel.extension.code.issue',
        { codeHash: code.hash.toString('hex'), codeChallenge: input.codeChallenge, scopes: input.scopes, deviceName: input.deviceName, extensionId: input.extensionId },
        { actor: actorOf(user), orgId },
      );
      return c.json({ code: code.value, expiresInSeconds: issued.expiresInSeconds });
    } catch (error) {
      return problem(c, error);
    }
  });

  // What the extension shell asks right after sign-in: whose token this is, its bound org's display name, and which features this deployment runs.
  // Answered from the verified token, the user's bound org row, and the org's app switch, with no other tenant data: Meetings is a feature of the extension only while the org has it on
  // (ADR-0053). A browser session has no use for it.
  app.get('/api/extension/me', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const { extension } = c.get('user');
      if (!extension) throw new DomainError('FORBIDDEN', 403, 'Đường này chỉ dành cho tiện ích Ludy', { rule: 'extension_only' });
      const desktopCaptureOn = extension.client !== 'desktop' || config.MEETINGS_DESKTOP_CAPTURE === 'on';
      const effectiveScopes = desktopCaptureOn ? extension.scopes : extension.scopes.filter((s) => s !== 'meetings' && s !== 'agenda');
      const needsMeetings = desktopCaptureOn && runtime.installed('meetings') && (effectiveScopes.includes('meetings') || effectiveScopes.includes('agenda'));
      const needsNotes = runtime.installed('notes') && effectiveScopes.includes('notes');
      const checkOrgMeetings = (extension.client === 'desktop' || needsMeetings) && desktopCaptureOn && runtime.installed('meetings');
      const orgMeetingsOn = checkOrgMeetings ? await requireAppOn(extension.orgId, 'meetings') : false;
      const notesOn = needsNotes ? await requireAppOn(extension.orgId, 'notes') : false;
      // Extension tokens have no browser session, so runtime.forUser refuses them (extension_org).
      // The token was already verified for (userId, orgId) by authenticate; read only the bound org's display name.
      const orgs = await runtime.orgless((db) => myOrgs(db, extension.userId));
      const matchedOrg = orgs.find((o) => o.orgId === extension.orgId);
      return c.json({
        tokenId: extension.tokenId,
        orgId: extension.orgId,
        orgName: matchedOrg?.name ?? null,
        userId: extension.userId,
        scopes: effectiveScopes,
        client: extension.client ?? 'extension',
        expiresAt: extension.expiresAt,
        features: {
          meetings: desktopCaptureOn && effectiveScopes.includes('meetings') && orgMeetingsOn,
          agenda: desktopCaptureOn && effectiveScopes.includes('agenda') && orgMeetingsOn,
          notes: effectiveScopes.includes('notes') && notesOn,
        },
        orgFeatures: {
          meetings: orgMeetingsOn,
        },
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Ends the calling extension or desktop token itself on sign-out (#4586): revokes strictly the bearer token of this
  // request via kernel.extension.token.revoke_self, so a zero-scope desktop token cuts off server-side access immediately.
  app.post('/api/extension/revoke', bodyLimit({ maxSize: 1024 }), async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      if (!user.extension) throw new DomainError('FORBIDDEN', 403, 'Đường này chỉ dành cho tiện ích Ludy', { rule: 'extension_only' });
      const result = await runtime.execute<{ tokenId: string; revoked: true }>(
        'kernel.extension.token.revoke_self',
        {},
        { actor: actorOf(user), orgId: user.extension.orgId },
      );
      return c.json(result);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.all('/api/rpc/*', bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
    try {
      const { matched, response } = await rpc.handle(c.req.raw, {
        prefix: '/api/rpc',
        context: {
          user: c.get('user'),
          orgSlug: readOrgHeader(c),
          acceptLanguage: c.req.header('accept-language') ?? null,
          requestOrigin: c.req.header('origin') ?? null,
        },
      });
      return matched ? response : c.json({ code: 'NOT_FOUND' }, 404);
    } catch (error) {
      return problem(c, error);
    }
  });

  const externalAgentChat =
    deps.externalAgentChat ??
    (config.externalAgentGateway ? createExternalAgentHttpClient(config.externalAgentGateway) : NOOP_EXTERNAL_AGENT_CHAT_PORT);
  const agentProvisioning =
    deps.agentProvisioning ??
    (config.externalAgentGateway ? createAgentProvisioningHttpClient(config.externalAgentGateway) : NOOP_AGENT_PROVISIONING_PORT);
  mountCoworkerChatRoutes(app, {
    config,
    runtime,
    externalAgentChat,
    agentProvisioning,
    billingSnapshot: toCoworkerBillingSnapshotPort(deps.billingSnapshot),
    aiMeter: deps.aiMeter,
    turnSlots: deps.coworkerChatConcurrency,
    store,
    extract: deps.extract,
    requireAppOn,
    ingestFile: ingest,
    problem,
  });
  const externalAgentConnectors =
    deps.externalAgentConnectors ??
    (config.externalAgentGateway
      ? createExternalAgentConnectorsHttpClient(config.externalAgentGateway)
      : NOOP_EXTERNAL_AGENT_CONNECTORS_PORT);
  mountExternalConnectorRoutes(app, {
    config,
    runtime,
    externalAgentConnectors,
    problem,
  });
  mountAdsManagedSpendRoutes(app, { runtime, problem });

  // Files are written and recorded the same way on every path: the server computes the sha256 of the bytes it
  // holds, writes them create-only to org/<org_id>/<sha256> and records the triple with the generation the store
  // returned (plan §7.6, ADR-0013).
  // purpose social: an image or a video for a Social post (#372, #409), recorded with source 'social' so it never goes
  // to extraction. A video's duration is read from the file and recorded with it.
  // purpose import: an .xlsx workbook for a module's import (the tax portal's purchase list, #465), recorded with source
  // 'import' so it never goes to extraction either; the module has it read in the parsing sandbox. Only its container
  // is checked here (a ZIP of at most MAX_IMPORT_BYTES); the sandbox decides whether it is a workbook.
  // kernel.file.upload.admit (#7253, #7256): the per-org daily upload cap, asked before a blob is written. It runs as the uploader
  // (and declares the meetings extension scope so browser extension and desktop token meeting uploads are counted too).
  function admitUploadBytes(user: AuthUser, orgId: string, sizeBytes: number, sha256?: string) {
    return runtime.execute<{ counted: boolean }>('kernel.file.upload.admit', { sizeBytes, ...(sha256 === undefined ? {} : { sha256 }) }, { actor: actorOf(user), orgId });
  }

  async function ingest(
    user: AuthUser,
    orgId: string,
    name: string,
    bytes: Uint8Array,
    sha256 = sha256Hex(bytes),
    purpose: UploadPurpose = 'document',
    legalEntityId: string | undefined = undefined,
  ) {
    // The content decides the type; the browser's MIME type and the extension are only hints.
    const video = purpose === 'social' ? sniffVideo(bytes) : null;
    let type = video ?? sniffType(bytes);
    let durationMs: number | undefined;
    let size: ImageSize | null = null;
    if (purpose === 'import') {
      if (type !== 'application/zip') throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: chỉ nhận tệp Excel dạng .xlsx`);
      if (bytes.byteLength > MAX_IMPORT_BYTES) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá 10 MB`);
      type = XLSX_CONTENT_TYPE;
    } else if (purpose === 'agreement') {
      // The signed agreement of an invoice correction (#2504): a PDF, or the photo or scan of the signed paper.
      if (!type || !AGREEMENT_TYPES.includes(type)) throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: biên bản thỏa thuận chỉ nhận tệp PDF, JPG, PNG hoặc WEBP`);
      if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá 25 MB`);
    } else if (purpose === 'expense_receipt') {
      // A standalone TK 141 expense-claim receipt (#13193): a PDF, or the photo or scan of a receipt, never sent to Finance extraction.
      if (!type || !EXPENSE_RECEIPT_TYPES.includes(type)) {
        throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: chứng từ chi phí chỉ nhận tệp PDF, JPG, PNG hoặc WEBP`);
      }
      if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá 25 MB`);
    } else if (purpose === 'hr_evidence' || purpose === 'hr_self_document') {
      // HR certificate, training, skill, and self-service vault evidence (#13235, #14515 Option B):
      // a PDF or image, isolated and never sent to Finance extraction.
      if (!type || !HR_EVIDENCE_TYPES.includes(type)) {
        throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: minh chứng nhân sự chỉ nhận tệp PDF, JPG, PNG hoặc WEBP`);
      }
      if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá 25 MB`);
    } else if (purpose === 'sign_document') {
      if (type !== 'application/pdf') {
        throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: tài liệu ký điện tử chỉ nhận tệp PDF`);
      }
      if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá 25 MB`);
    } else if (video) {
      if (bytes.byteLength > socialVideoMaxBytes) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá ${sizeText(socialVideoMaxBytes)}`);
      const ms = videoDurationMs(bytes);
      if (ms === null || ms === 0) throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: không đọc được thời lượng video`);
      if (!hasVideoTrack(bytes)) throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: tệp không có hình, chỉ có âm thanh`);
      if (ms > MAX_SOCIAL_VIDEO_MS) throw new DomainError('VIDEO_TOO_LONG', 422, `${name}: video dài quá 3 giờ`);
      durationMs = ms;
    } else {
      if (purpose === 'social' && (!type || !SOCIAL_IMAGE_TYPES.includes(type))) {
        throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: bài đăng chỉ nhận ảnh JPG, PNG, WEBP và video MP4, MOV`);
      }
      // A ZIP of documents (#314) is stored like one; the worker opens it in the sandbox and files every entry.
      if (!type || !(ACCEPTED_UPLOAD_TYPES.includes(type) || ACCEPTED_ARCHIVE_TYPES.includes(type))) {
        throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: chỉ nhận XML, PDF, JPG, PNG, WEBP hoặc ZIP`);
      }
      if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá 25 MB`);
      // An image for a post: its size as shown, from its header (#636); unreadable, it is stored without one.
      if (purpose === 'social' && type) size = imageSize(bytes, type);
    }
    if (!type) throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: không nhận dạng được tệp`);
    let effectiveLegalEntityId = legalEntityId;
    if (purpose === 'hr_self_document') {
      // Pre-check eligibility and employee legal entity BEFORE reserving quota or writing bytes to storage (#14515 Option B).
      const check = await runtime.query<{ role: 'owner' | 'admin' | 'member'; legalEntityId: string | null }>(
        'kernel.hr_self_document.can_upload',
        {},
        { actor: actorOf(user), orgId },
      );
      if (check.role === 'member') {
        if (effectiveLegalEntityId !== undefined && effectiveLegalEntityId !== check.legalEntityId) {
          throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Bạn không có quyền với sổ sách của pháp nhân này');
        }
        effectiveLegalEntityId = check.legalEntityId ?? undefined;
      }
    }
    const storageKey = fileKey(orgId, sha256);
    // The org's daily upload cap (#7253), before the blob is written: it reserves these bytes (none for a file the org
    // already stores), and refuses with UPLOAD_LIMIT_REACHED, or on any failure to count, so nothing is stored.
    await admitUploadBytes(user, orgId, bytes.byteLength, sha256);
    const generation = await putFile(store, storageKey, bytes, type, sha256);
    return runtime.execute<{ fileId: string; duplicate: boolean }>(
      'kernel.file.ingest',
      {
        filename: safeFilename(name, type),
        contentType: type,
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source:
          purpose === 'social'
            ? 'social'
            : purpose === 'import'
              ? 'import'
              : purpose === 'sign_document'
                ? 'sign_document'
                : purpose === 'agreement'
                  ? 'agreement'
                  : purpose === 'expense_receipt'
                    ? 'expense_receipt'
                    : purpose === 'hr_evidence' || purpose === 'hr_self_document'
                      ? 'hr_evidence'
                      : 'upload',
        ...(purpose === 'hr_self_document' ? { uploadPurpose: 'hr_self_document' } : {}),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(size ? { imageWidth: size.width, imageHeight: size.height } : {}),
        // A document or HR evidence (#1764, #13285, #14515): the entity it belongs to, which the command checks the uploader sees.
        ...((purpose === 'document' || purpose === 'hr_evidence' || purpose === 'hr_self_document') && effectiveLegalEntityId !== undefined
          ? { legalEntityId: effectiveLegalEntityId }
          : {}),
      },
      { actor: actorOf(user), orgId },
    );
  }

  // Streams a Social video upload (up to socialVideoMaxBytes, #414) directly into StagedWrite (local temp file + hard
  // link/rename, or S3 8 MiB multipart + server-side CopyObject) with running SHA-256 and streaming MP4/MOV box probing:
  // validates the leading ftyp container on chunk 0, enforces org upload quota before writing bytes, skips mdat payloads
  // in O(1) RAM, verifies duration/video track from moov, and aborts/cleans up any partial write on error or disconnect.
  async function ingestSocialVideoStream(input: {
    user: AuthUser;
    orgId: string;
    name: string;
    source: AsyncIterable<Uint8Array>;
    declaredLength: number;
    maxBytes: number;
    leadingChunks?: readonly Uint8Array[];
  }): Promise<{ fileId: string; duplicate: boolean }> {
    const { user, orgId, name, declaredLength, maxBytes } = input;
    const cap = Math.min(maxBytes, socialVideoMaxBytes);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 1) {
      throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
    }
    if (declaredLength > cap) {
      throw new DomainError('TOO_LARGE', 413, `${name} vượt quá ${sizeText(cap)}`);
    }
    const probe = createVideoStreamProbe();
    const iterator = input.source[Symbol.asyncIterator]();
    const heldLeading: Uint8Array[] = [];
    let total = 0;
    let streamDone = false;
    const nextPiece = async (): Promise<IteratorResult<Uint8Array>> => {
      try {
        return await iterator.next();
      } catch (error) {
        if (error instanceof BlobTooLargeError) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá ${sizeText(cap)}`);
        throw error;
      }
    };
    const pushLeading = (piece: Uint8Array) => {
      if (piece.byteLength === 0) return;
      total += piece.byteLength;
      if (total > cap) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá ${sizeText(cap)}`);
      if (total > declaredLength) {
        throw new DomainError('BAD_REQUEST', 400, `Tệp có ${total} byte, không khớp kích thước đã khai báo (${declaredLength} byte)`);
      }
      heldLeading.push(piece);
      probe.push(piece);
    };
    try {
      for (const piece of input.leadingChunks ?? []) {
        pushLeading(piece);
        if (probe.status() === 'invalid') {
          throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: bài đăng chỉ nhận ảnh JPG, PNG, WEBP và video MP4, MOV`);
        }
      }
      while (probe.status() === 'pending') {
        const step = await nextPiece();
        if (step.done) {
          streamDone = true;
          break;
        }
        pushLeading(step.value);
        if (probe.status() === 'invalid') {
          throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: bài đăng chỉ nhận ảnh JPG, PNG, WEBP và video MP4, MOV`);
        }
      }
      if (total === 0) throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
      const detected = probe.status();
      if (detected !== 'video/mp4' && detected !== 'video/quicktime') {
        throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: bài đăng chỉ nhận ảnh JPG, PNG, WEBP và video MP4, MOV`);
      }

      // Enforce the org's 24h upload quota BEFORE writing bytes to disk or S3.
      await admitUploadBytes(user, orgId, declaredLength);

      const write = await stagedWriteFor(store, `org/${orgId}`);
      try {
        for (const piece of heldLeading) {
          await write.write(piece);
        }
        heldLeading.length = 0;
        while (!streamDone) {
          const step = await nextPiece();
          if (step.done) break;
          const piece = step.value;
          if (piece.byteLength === 0) continue;
          total += piece.byteLength;
          if (total > cap) throw new DomainError('TOO_LARGE', 413, `${name} vượt quá ${sizeText(cap)}`);
          if (total > declaredLength) {
            throw new DomainError('BAD_REQUEST', 400, `Tệp có ${total} byte, không khớp kích thước đã khai báo (${declaredLength} byte)`);
          }
          probe.push(piece);
          await write.write(piece);
        }
        if (total !== declaredLength) {
          throw new DomainError('BAD_REQUEST', 400, `Tệp có ${total} byte, không khớp kích thước đã khai báo (${declaredLength} byte)`);
        }
        const probed = probe.finish();
        if (!probed.contentType) {
          throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: bài đăng chỉ nhận ảnh JPG, PNG, WEBP và video MP4, MOV`);
        }
        if (probed.moovTooLarge) {
          throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: phần tiêu đề video quá lớn, không đọc được`);
        }
        if (probed.durationMs === null || probed.durationMs === 0) {
          throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: không đọc được thời lượng video`);
        }
        if (!probed.hasVideoTrack) {
          throw new DomainError('UNSUPPORTED_TYPE', 415, `${name}: tệp không có hình, chỉ có âm thanh`);
        }
        if (probed.durationMs > MAX_SOCIAL_VIDEO_MS) {
          throw new DomainError('VIDEO_TOO_LONG', 422, `${name}: video dài quá 3 giờ`);
        }
        const stored = await write.commit(({ sha256 }) => fileKey(orgId, sha256), probed.contentType);
        return await runtime.execute<{ fileId: string; duplicate: boolean }>(
          'kernel.file.ingest',
          {
            filename: safeFilename(name, probed.contentType),
            contentType: probed.contentType,
            sizeBytes: stored.size,
            sha256: stored.sha256,
            storageKey: stored.key,
            generation: stored.generation,
            source: 'social',
            durationMs: probed.durationMs,
          },
          { actor: actorOf(user), orgId },
        );
      } catch (error) {
        await write.abort().catch(() => undefined);
        throw error;
      }
    } finally {
      await iterator.return?.().catch(() => undefined);
    }
  }

  // A meeting video upload is held whole in memory several times over (body, copy, ciphertext), so the process takes one at a time.
  const videoTransfers = deps.videoUploads ?? new ConcurrencyLimiter({ total: 1, perKey: 1 });
  const busy = (c: Context) => {
    c.header('retry-after', String(UPLOAD_BUSY_RETRY_SECONDS));
    return new DomainError('UPLOAD_BUSY', 503, 'Máy chủ đang xử lý nhiều tệp; hãy thử lại sau vài giây');
  };

  // What an upload is for: a document (the default) or an image for a Social post. Anything else is refused.
  // The legal entity a document upload names (#1764): a form field or JSON property, omitted or empty for none. Its
  // shape is checked here; whether the uploader sees it, by kernel.file.ingest.
  function uploadEntity(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || !UUID_TEXT.test(value)) throw new DomainError('INVALID', 400, 'Pháp nhân không hợp lệ');
    return value.toLowerCase();
  }

  function uploadPurpose(value: unknown): UploadPurpose {
    if (value === undefined || value === null || value === '' || value === 'document') return 'document';
    if (value === 'social') return 'social';
    if (value === 'import') return 'import';
    if (value === 'agreement') return 'agreement';
    if (value === 'expense_receipt') return 'expense_receipt';
    if (value === 'hr_evidence' || value === 'hr_self_document') {
      if (!runtime.installed('hr')) throw new DomainError('NOT_FOUND', 404, 'Mục đích tải lên không hợp lệ');
      return value;
    }
    if (value === 'meeting_audio' || value === 'meeting_video') {
      if (!runtime.installed('meetings')) throw new DomainError('NOT_FOUND', 404, 'Mục đích tải lên không hợp lệ');
      return value;
    }
    if (value === 'sign_document') {
      if (!runtime.installed('sign')) throw new DomainError('NOT_FOUND', 404, 'Mục đích tải lên không hợp lệ');
      return value;
    }
    throw new DomainError('INVALID', 400, 'Mục đích tải lên không hợp lệ');
  }

  // The purpose of an upload, for the org it is for: Meetings and eSign upload purposes belong to their apps, so an org that switched that app off, or does not hold it,
  // gets the answer of a purpose that is not installed (404, as when the deployment leaves the app out; ADR-0053). The grant an upload needs is a kernel command, which the app gate does not cover.
  async function uploadPurposeFor(value: unknown, orgId: string): Promise<UploadPurpose> {
    const purpose = uploadPurpose(value);
    if ((purpose === 'meeting_audio' || purpose === 'meeting_video') && !(await requireAppOn(orgId, 'meetings'))) {
      throw new DomainError('NOT_FOUND', 404, 'Mục đích tải lên không hợp lệ');
    }
    if (purpose === 'sign_document' && !(await requireAppOn(orgId, 'sign'))) {
      throw new DomainError('NOT_FOUND', 404, 'Mục đích tải lên không hợp lệ');
    }
    if ((purpose === 'hr_evidence' || purpose === 'hr_self_document') && !(await requireAppOn(orgId, 'hr'))) {
      throw new DomainError('NOT_FOUND', 404, 'Mục đích tải lên không hợp lệ');
    }
    if (purpose === 'social' && runtime.installed('social') && !(await requireAppOn(orgId, 'social'))) {
      throw new DomainError('NOT_FOUND', 404, 'Mục đích tải lên không hợp lệ');
    }
    return purpose;
  }

  function assertUploadPurposeRole(purpose: UploadPurpose, role: string, user: AuthUser): void {
    if (purpose === 'hr_evidence' && (user.extension || (role !== 'owner' && role !== 'admin'))) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới tải lên minh chứng nhân sự');
    }
    if (purpose === 'hr_self_document' && (user.extension || (role !== 'owner' && role !== 'admin' && role !== 'member'))) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền tải lên tài liệu hồ sơ nhân sự');
    }
  }

  async function uploader(c: Context<{ Variables: { user: AuthUser } }>) {
    const user = c.get('user');
    // An extension token's one org is its own; its member's role is checked by the command that records the file, and by
    // the token's standing, which the database reads on every request (a viewer's token is void).
    if (user.extension) return { user, orgId: await resolveOrg(runtime, user, null), role: 'member' };
    const membership = await resolveMembership(runtime, user, readOrgHeader(c));
    if (membership.role === 'viewer') throw new DomainError('FORBIDDEN', 403, 'Vai trò chỉ xem không tải được chứng từ');
    return { user, orgId: membership.orgId, role: membership.role };
  }

  const assertUploadOrigin = (c: Context) => {
    const origin = c.req.header('origin');
    if (origin === undefined) return;
    const reqOrigin = new URL(c.req.url).origin;
    if (!isAllowedAppOrigin(origin, config, reqOrigin)) {
      throw new DomainError('FORBIDDEN', 403, 'Nguồn gốc yêu cầu tải lên không hợp lệ');
    }
  };

  function admitAvatarUploadBytes(user: AuthUser, orgId: string, sizeBytes: number, sha256?: string) {
    return runtime.execute<{ counted: boolean }>('kernel.member.avatar.admit', { sizeBytes, ...(sha256 === undefined ? {} : { sha256 }) }, { actor: actorOf(user), orgId });
  }

  mountUserAvatarRoutes(app, {
    runtime,
    store,
    directUploads,
    busy,
    readOrgHeader,
    resolveOrg,
    assertUploadOrigin,
    admitUploadBytes: admitAvatarUploadBytes,
    putFile,
    readVerified,
    problem,
  });

  mountMessengerAttachmentRoutes(app, {
    runtime,
    store,
    directUploads,
    busy,
    readOrgHeader,
    resolveOrg,
    assertUploadOrigin,
    admitUploadBytes,
    putFile,
    readVerified,
    problem,
  });

  const isRawSocialVideoUpload = (c: Context): boolean =>
    c.req.query('purpose') === 'social' && RAW_SOCIAL_VIDEO_CONTENT_TYPE.test(c.req.header('content-type') ?? '');

  // Every body this route reads holds a slot from before its first byte until the answer (#432): a large slot when it
  // may be larger than a batch of documents (no length, raw social video stream, or more than 25 MB), otherwise a
  // direct-upload slot. The slot is taken in front of bodyLimit, which reads a body without a length whole before the
  // handler runs, and after the membership check, so only a member who may upload can hold one.
  const uploaders = new WeakMap<Context, { user: AuthUser; orgId: string; role: string }>();
  const uploadSlot: MiddlewareHandler<{ Variables: { user: AuthUser } }> = async (c, next) => {
    let who: { user: AuthUser; orgId: string; role: string };
    try {
      who = await uploader(c);
    } catch (error) {
      return problem(c, error);
    }
    // Like bodyLimit, a length counts only without Transfer-Encoding.
    const length = c.req.header('transfer-encoding') === undefined ? Number(c.req.header('content-length')) : Number.NaN;
    const slots = isRawSocialVideoUpload(c) || !Number.isFinite(length) || length > MAX_UPLOAD_BYTES + 1024 * 1024 ? large : directUploads;
    const release = slots.tryAcquire(who.user.userId);
    if (!release) return problem(c, busy(c));
    uploaders.set(c, who);
    try {
      await next();
    } finally {
      release();
    }
  };
  const multipartFilesBodyLimit = bodyLimit({ maxSize: UPLOAD_BODY_LIMIT });
  const filesBodyLimit: MiddlewareHandler<{ Variables: { user: AuthUser } }> = (c, next) =>
    isRawSocialVideoUpload(c) ? next() : multipartFilesBodyLimit(c, next);
  // Bytes through the kernel: always on local disk, and still accepted with S3 (the server hashes them either way).
  // Raw Social video bodies (?purpose=social with Content-Type video/mp4, video/quicktime, or application/octet-stream)
  // stream directly into StagedWrite up to SOCIAL_VIDEO_MAX_BYTES without buffering the file in RAM (#414).
  app.post('/api/files', uploadSlot, filesBodyLimit, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId, role } = who;
      if (isRawSocialVideoUpload(c)) {
        if (user.extension) {
          throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
        }
        assertUploadOrigin(c);
        await uploadPurposeFor('social', orgId);
        if (c.req.header('transfer-encoding') !== undefined) {
          throw new DomainError('BAD_REQUEST', 400, 'Tải video trực tiếp cần tiêu đề Content-Length hợp lệ');
        }
        const rawLength = c.req.header('content-length');
        if (!rawLength || !/^\d+$/.test(rawLength.trim())) {
          throw new DomainError('BAD_REQUEST', 400, 'Tải video trực tiếp cần tiêu đề Content-Length hợp lệ');
        }
        const declaredLength = Number(rawLength.trim());
        if (!Number.isSafeInteger(declaredLength) || declaredLength < 1) {
          throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
        }
        if (declaredLength > socialVideoMaxBytes) {
          throw new DomainError('TOO_LARGE', 413, `Video vượt quá ${sizeText(socialVideoMaxBytes)}`);
        }
        const rawBody = c.req.raw.body;
        if (!rawBody) throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
        const rawFilename = c.req.query('filename');
        const filename = typeof rawFilename === 'string' && rawFilename.trim() ? rawFilename.trim().slice(0, 255) : 'video.mp4';
        const stored = await ingestSocialVideoStream({
          user,
          orgId,
          name: filename,
          source: streamPieces(rawBody as ReadableStream<Uint8Array>, mediaStallMs),
          declaredLength,
          maxBytes: socialVideoMaxBytes,
        });
        return c.json({ files: [stored] });
      }
      const body = await c.req.parseBody({ all: true });
      const files = ([] as unknown[]).concat(body.file ?? []).filter((f): f is File => f instanceof File);
      const purpose = await uploadPurposeFor(body.purpose, orgId);
      assertUploadPurposeRole(purpose, role, user);
      if (purpose === 'meeting_audio' || purpose === 'meeting_video') {
        throw new DomainError('STAGED_UPLOAD_REQUIRED', 400, 'Tệp phương tiện cuộc họp phải tải lên qua cơ chế phân đoạn (POST /api/files/uploads)');
      }
      const legalEntityId = uploadEntity(body.legalEntityId);
      if (files.length === 0) throw new DomainError('NO_FILE', 400, 'Chưa chọn tệp');
      if (files.length > MAX_FILES_PER_UPLOAD) throw new DomainError('TOO_MANY_FILES', 413, `Tối đa ${MAX_FILES_PER_UPLOAD} tệp mỗi lần`);
      const multipartSocialCap = Math.min(socialVideoMaxBytes, MULTIPART_SOCIAL_VIDEO_MAX_BYTES);
      const results = [];
      for (const file of files) {
        // With presigned uploads a document comes this way only up to DIRECT_UPLOAD_MAX_BYTES (#432); the SPA sends a
        // larger one as a staged upload. Social images and videos and import spreadsheets keep their own limits.
        if (purpose === 'document' && store.direct && file.size > DIRECT_UPLOAD_MAX_BYTES) {
          throw new DomainError('TOO_LARGE', 413, `${file.name} lớn hơn ${DIRECT_UPLOAD_MAX_BYTES / (1024 * 1024)} MB; máy chủ này nhận tệp lớn qua kho lưu trữ (POST /api/files/uploads)`);
        }
        // Multipart forms buffer in RAM, so Social videos over 100 MB must use raw streaming or staged upload (#414).
        if (file.size > (purpose === 'social' ? multipartSocialCap : MAX_UPLOAD_BYTES)) {
          throw new DomainError('TOO_LARGE', 413, `${file.name} vượt quá ${purpose === 'social' ? sizeText(multipartSocialCap) : '25 MB'}`);
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        results.push(await ingest(user, orgId, file.name, bytes, sha256Hex(bytes), purpose, legalEntityId));
      }
      return c.json({ files: results });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Staged presigned uploads (plan §7.6 steps 1 to 3), when the store supports them (STORAGE=s3).
  const direct = store.direct;
  const noDirect = () => new DomainError('NOT_FOUND', 404, 'Máy chủ nhận tệp trực tiếp; hãy dùng POST /api/files');
  // Each completion buffers the staged object (up to 25 MB) while it hashes and writes it, so this process runs at
  // most UPLOAD_COMPLETE_CONCURRENCY of them at once, and one user at most half of them (issue #223).
  const completes = deps.uploadCompletes ?? new ConcurrencyLimiter({ total: config.UPLOAD_COMPLETE_CONCURRENCY });

  // Step 1: a single-use grant and a presigned POST form for a random staging key, 5 minutes, 1 byte to maxBytes.
  app.post('/api/files/uploads', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    try {
      if (!direct) throw noDirect();
      const { user, orgId, role } = await uploader(c);
      const input = (await c.req.json().catch(() => null)) as { purpose?: unknown } | null;
      const purpose = await uploadPurposeFor(input?.purpose, orgId);
      assertUploadPurposeRole(purpose, role, user);
      const grant = await runtime.execute<{ uploadId: string; stagingKey: string; maxBytes: number }>('kernel.file.upload.begin', { purpose }, {
        actor: actorOf(user),
        orgId,
      });
      // A meeting's media grant is no larger than crove-media takes (#2989), and a Social grant respects SOCIAL_VIDEO_MAX_BYTES (#414).
      const grantBytes =
        purpose === 'meeting_audio' || purpose === 'meeting_video'
          ? Math.min(grant.maxBytes, meetingMediaCap(purpose === 'meeting_video' ? 'video' : 'audio'))
          : purpose === 'social'
            ? Math.min(grant.maxBytes, socialVideoMaxBytes)
            : grant.maxBytes;
      const form = await direct.presignUpload(grant.stagingKey, grantBytes);
      c.header('cache-control', 'private, no-store');
      return c.json({ uploadId: grant.uploadId, url: form.url, fields: form.fields, expiresAt: form.expiresAt.toISOString(), maxBytes: form.maxBytes });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Steps 2 and 3: claim the grant (once), stream the staged object through sha256 with the size cap, write those
  // exact bytes create-only to the org key, record the triple, and delete the staging object. The staging object is
  // never itself a file, and a write to the staging key after the claim is never read.
  //
  // The slot is taken after the (4 KB) body is read, so a slow body holds none, and before the claim: a completion
  // refused with 503 UPLOAD_BUSY leaves its grant unused, so the client retries the same upload after Retry-After.
  app.post('/api/files/uploads/:id/complete', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    try {
      if (!direct) throw noDirect();
      const { user, orgId, role } = await uploader(c);
      const input = (await c.req.json().catch(() => null)) as { filename?: unknown; purpose?: unknown; legalEntityId?: unknown } | null;
      const purpose = await uploadPurposeFor(input?.purpose, orgId);
      assertUploadPurposeRole(purpose, role, user);
      const legalEntityId = uploadEntity(input?.legalEntityId);
      const filename = typeof input?.filename === 'string' && input.filename.trim() ? input.filename.slice(0, 255) : 'chung-tu';
      const release = completes.tryAcquire(user.userId);
      if (!release) {
        c.header('retry-after', String(UPLOAD_BUSY_RETRY_SECONDS));
        throw new DomainError('UPLOAD_BUSY', 503, 'Máy chủ đang xử lý nhiều tệp; hãy thử lại sau vài giây');
      }
      if (purpose === 'meeting_audio' || purpose === 'meeting_video') {
        release();
        throw new DomainError('INVALID_PURPOSE', 400, 'Tệp phương tiện cuộc họp phải được ghi nhận qua kênh meetings để mã hóa đầu-cuối');
      }
      // A Social upload may be a video of up to SOCIAL_VIDEO_MAX_BYTES: it also takes a large slot, before the grant is used.
      const releaseLarge = purpose === 'social' ? large.tryAcquire(user.userId) : () => undefined;
      if (!releaseLarge) {
        release();
        throw busy(c);
      }
      try {
        const claim = await runtime.execute<{ stagingKey: string; maxBytes: number; purpose?: string }>(
          'kernel.file.upload.claim',
          { uploadId: c.req.param('id') },
          { actor: actorOf(user), orgId },
        );
        try {
          // Staged meeting media is sealed only by POST /api/meetings/:id/media: completing it here would store plaintext.
          // (Other purposes keep their old, lenient pairing of begin and complete.) The grant is used up by the claim, so
          // the refusal drops the staged object with the other refusals below (#2780).
          if (
            claim.purpose === 'meeting_audio' ||
            claim.purpose === 'meeting_video' ||
            ((claim.purpose === 'hr_evidence' ||
              purpose === 'hr_evidence' ||
              claim.purpose === 'hr_self_document' ||
              purpose === 'hr_self_document') &&
              claim.purpose !== purpose)
          ) {
            throw new DomainError('INVALID_PURPOSE', 400, 'Mục đích tệp không khớp với lượt đăng ký tải lên');
          }
          // Streamed Social completion (#414): inspect leading bytes via openStaged so MP4/MOV videos up to 500 MB
          // stream straight through StagedWrite without ever buffering the full video in RAM, while images/PDFs
          // remain bounded by MAX_UPLOAD_BYTES (25 MB) and flow through ingest() unchanged.
          if (purpose === 'social' && direct.openStaged) {
            const cap = Math.min(claim.maxBytes, socialVideoMaxBytes);
            const opened = await direct.openStaged(claim.stagingKey, cap).catch((error: unknown) => {
              if (error instanceof BlobNotFoundError) throw new DomainError('UPLOAD_MISSING', 409, 'Chưa nhận được tệp cho lượt tải lên này');
              throw error;
            });
            if (opened.size === 0) {
              const it = opened.chunks[Symbol.asyncIterator]();
              await it.return?.().catch(() => undefined);
              throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
            }
            const iterator = opened.chunks[Symbol.asyncIterator]();
            const leading: Uint8Array[] = [];
            let leadingBytes = 0;
            let done = false;
            try {
              while (leadingBytes < SOCIAL_VIDEO_SNIFF_MAX_BYTES) {
                const step = await iterator.next();
                if (step.done) {
                  done = true;
                  break;
                }
                if (step.value.byteLength === 0) continue;
                leading.push(step.value);
                leadingBytes += step.value.byteLength;
              }
            } catch (error) {
              await iterator.return?.().catch(() => undefined);
              throw error;
            }
            if (leadingBytes === 0) {
              await iterator.return?.().catch(() => undefined);
              throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
            }
            const head = Buffer.concat(leading);
            const isVideo = sniffVideo(head) !== null;
            if (isVideo) {
              const rest: AsyncIterable<Uint8Array> = {
                [Symbol.asyncIterator]: () => (done ? { next: async () => ({ done: true as const, value: undefined }), return: async () => ({ done: true as const, value: undefined }) } : iterator),
              };
              return c.json(
                await ingestSocialVideoStream({
                  user,
                  orgId,
                  name: filename,
                  source: rest,
                  declaredLength: opened.size,
                  maxBytes: cap,
                  leadingChunks: leading,
                }),
              );
            }
            // Non-video Social uploads (images and LinkedIn PDFs) are capped at MAX_UPLOAD_BYTES (25 MB).
            const nonVideoCap = Math.min(cap, MAX_UPLOAD_BYTES);
            if (opened.size > nonVideoCap || leadingBytes > nonVideoCap) {
              await iterator.return?.().catch(() => undefined);
              throw new DomainError('TOO_LARGE', 413, `${filename} vượt quá 25 MB`);
            }
            const parts: Uint8Array[] = [...leading];
            let total = leadingBytes;
            try {
              while (!done) {
                const step = await iterator.next();
                if (step.done) break;
                if (step.value.byteLength === 0) continue;
                total += step.value.byteLength;
                if (total > nonVideoCap) throw new DomainError('TOO_LARGE', 413, `${filename} vượt quá 25 MB`);
                parts.push(step.value);
              }
            } finally {
              await iterator.return?.().catch(() => undefined);
            }
            const bytes = new Uint8Array(total);
            let at = 0;
            for (const part of parts) {
              bytes.set(part, at);
              at += part.byteLength;
            }
            return c.json(await ingest(user, orgId, filename, bytes, sha256Hex(bytes), purpose, legalEntityId));
          }
          // A document is read up to 25 MB whatever its grant allowed.
          const staged = await direct.readStaged(claim.stagingKey, Math.min(claim.maxBytes, purpose === 'social' ? socialVideoMaxBytes : MAX_UPLOAD_BYTES)).catch((error: unknown) => {
            if (error instanceof BlobNotFoundError) throw new DomainError('UPLOAD_MISSING', 409, 'Chưa nhận được tệp cho lượt tải lên này');
            throw error;
          });
          if (staged.bytes.byteLength === 0) throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
          return c.json(await ingest(user, orgId, filename, staged.bytes, staged.sha256, purpose, legalEntityId));
        } finally {
          await store.delete(claim.stagingKey).catch((error: unknown) => console.error('[http] staging object not deleted', error));
        }
      } finally {
        releaseLarge();
        release();
      }
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/files/:id', async (c) => {
    try {
      const user = c.get('user');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const file = await runtime.query<{ filename: string; content_type: string; storage_key: string; generation: string | null; sha256: string; size_bytes: string; source: string }>(
        'kernel.file.get',
        { id: c.req.param('id') },
        { actor: actorOf(user), orgId },
      );
      if (file.source === 'meeting_audio' || file.source === 'meeting_video') {
        throw new DomainError('FORBIDDEN', 403, 'Tệp phương tiện cuộc họp không tải trực tiếp được; hãy nghe/xem qua giao diện cuộc họp');
      }
      const ref = { key: file.storage_key, generation: file.generation, sha256: file.sha256 };
      // With S3, a presigned GET of the exact version the row recorded (60 seconds, as an attachment), after the
      // same authorization as a streamed download. A generation that cannot be pinned streams, checked by sha256.
      const presigned = direct ? await direct.presignDownload(ref, { filename: file.filename, contentType: file.content_type }) : null;
      // ?link=1 answers with the URL instead of a redirect, so the app can fetch it without its Authorization and
      // org headers (a redirect would carry the custom header to the bucket and need a CORS preflight there).
      // url null: stream from this endpoint.
      if (c.req.query('link') === '1') {
        c.header('cache-control', 'private, no-store');
        return c.json({ url: presigned });
      }
      if (presigned) {
        return new Response(null, { status: 302, headers: { location: presigned, 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' } });
      }
      const isSignAttachment = file.source === 'sign_attachment';
      const isUserAvatar = file.source === 'user_avatar';
      const responseHeaders: Record<string, string> = {
        'content-type': file.content_type,
        'content-disposition': isSignAttachment
          ? `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`
          : `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        'content-security-policy': isSignAttachment || isUserAvatar
          ? "default-src 'none'; sandbox"
          : "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
      };
      // A file larger than a document (a Social video, #414) verifies its sha256 while streaming and streams directly
      // to the response without buffering the whole blob in RAM, holding a large slot until the stream finishes.
      const recordedSize = Number(file.size_bytes);
      if (recordedSize > MAX_UPLOAD_BYTES) {
        const releaseLarge = large.tryAcquire(user.userId);
        if (!releaseLarge) throw busy(c);
        try {
          const cap = Number.isSafeInteger(recordedSize) && recordedSize >= 0 ? recordedSize : undefined;
          const verified = await openVerified(store, ref, cap);
          responseHeaders['content-length'] = String(verified.size);
          return new Response(heldStream(verified.chunks, releaseLarge, verified.close), { headers: responseHeaders });
        } catch (error) {
          releaseLarge();
          throw error;
        }
      }
      const bytes = await readVerified(store, ref);
      return new Response(body(bytes), { headers: responseHeaders });
    } catch (error) {
      return problem(c, error);
    }
  });

  // The picture of an account waiting to be picked after a multi-account OAuth grant (#12694), for the member who made the grant, in its
  // org, while the selection is open. The browser never gets the platform's address (img-src allows no other host): the server downloads
  // the picture through the guarded avatar fetcher and answers verified raster bytes. Every other case is the same 404.
  app.get('/api/channels/oauth-selections/:selectionId/accounts/:externalAccountId/avatar', async (c) => {
    try {
      const user = c.get('user');
      const { orgId, role } = await resolveMembership(runtime, user, readOrgHeader(c));
      if (role !== 'owner' && role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kết nối được kênh');
      // Enforce org-scoped session revocation (ADR-0028 §4) before reading in-memory selection state.
      await runtime.query(STREAM_CHECK_QUERY, {}, { actor: actorOf(user), orgId });
      const selectionId = c.req.param('selectionId');
      const dataUrl = UUID_TEXT.test(selectionId)
        ? await oauthPendingSelections.avatar(
            { selectionId: selectionId.toLowerCase(), orgId, userId: user.userId, externalAccountId: c.req.param('externalAccountId') },
            deps.channels?.fetchChannelAvatar ?? fetchChannelAvatarDataUrl,
          )
        : null;
      const picture = dataUrl === null ? null : decodeAvatarDataUrl(dataUrl);
      if (!picture) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy ảnh đại diện');
      return new Response(body(picture.bytes), {
        headers: {
          'content-type': picture.contentType,
          'cache-control': 'private, max-age=300',
          vary: 'Origin, Authorization, X-Ludy-Org',
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
        },
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Isolated note attachments (#3561, docs/plan/notes-v2.md V2-5, owner decision A3, ADR-0037):
  // never touches ludy_kernel.file, refuses extension tokens (403), checks Origin on POST, streams <= 25 MiB,
  // and serves downloads with strict sandbox CSP, X-Content-Type-Options: nosniff, and safe Content-Disposition.
  const assertNoteUploadOrigin = assertUploadOrigin;

  app.post('/api/notes/:noteId/attachments', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('notes') || !(await requireAppOn(orgId, 'notes'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Ghi chú chưa được bật');
      }
      const attachment = await handleNoteAttachmentUpload({
        runtime,
        store,
        user,
        orgId,
        noteId: c.req.param('noteId'),
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json({ attachment }, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  // One file for an email draft (#14033, Refs #13355), up to 25 MB: /api/rpc takes 1 MB.
  app.post('/api/mail/drafts/:messageId/attachments', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertUploadOrigin(c);
      if (!runtime.installed('mail') || !(await requireAppOn(orgId, 'mail'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Email chưa được bật');
      }
      const attachment = await handleMailAttachmentUpload({
        runtime,
        store,
        user,
        orgId,
        messageId: c.req.param('messageId'),
        draftVersion: c.req.query('draftVersion'),
        req: c.req.raw,
        admitUploadBytes,
      });
      c.header('cache-control', 'private, no-store');
      return c.json({ attachment }, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/notes/attachments/:id', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('notes') || !(await requireAppOn(orgId, 'notes'))) {
        throw new DomainError('NOTE_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
      }
      return await handleNoteAttachmentDownload({
        runtime,
        store,
        user,
        orgId,
        attachmentId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Isolated project task attachments (Projects Software Core Slice 2, #6340, ADR-0064):
  // never touches ludy_kernel.file, refuses extension tokens (403), checks Origin on POST, streams <= 25 MiB,
  // and always serves downloads with Content-Disposition: attachment and strict sandbox CSP.
  app.post('/api/projects/:projectId/tasks/:projectTaskId/attachments', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
      }
      const attachment = await handleProjectTaskAttachmentUpload({
        runtime,
        store,
        user,
        orgId,
        projectId: c.req.param('projectId'),
        projectTaskId: c.req.param('projectTaskId'),
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json({ attachment }, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/attachments/:id', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('PROJECT_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
      }
      return await handleProjectTaskAttachmentDownload({
        runtime,
        store,
        user,
        orgId,
        attachmentId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Visual deliverable proofing revision uploads & downloads (#12078, Wave 38A Slice 1):
  // strictly enforces 4-MIME magic-byte allowlist (PNG/JPEG/WebP/PDF), <= 25 MiB cap,
  // refuses extension tokens (403), checks Origin on POST, and serves downloads with attachment CSP.
  app.post('/api/projects/:projectId/proofs/:proofId/revisions', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
      }
      const created = await handleProjectProofRevisionUpload({
        runtime,
        store,
        user,
        orgId,
        projectId: c.req.param('projectId'),
        proofId: c.req.param('proofId'),
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json(created, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/proofs/revisions/:id', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('PROJECT_PROOF_REVISION_NOT_FOUND', 404, 'Không tìm thấy phiên bản tệp của bản duyệt này');
      }
      return await handleProjectProofRevisionDownload({
        runtime,
        store,
        user,
        orgId,
        revisionId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Daily site log before/after photo uploads & downloads (#12328, Wave 39B Slice 1):
  // strictly enforces 3-MIME magic-byte allowlist (PNG/JPEG/WebP), <= 10 MiB cap,
  // refuses extension tokens (403), checks Origin on POST, and serves downloads with attachment CSP.
  app.post('/api/projects/:projectId/site-logs/:logId/photos', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
      }
      const created = await handleProjectSiteLogPhotoUpload({
        runtime,
        store,
        user,
        orgId,
        projectId: c.req.param('projectId'),
        siteLogId: c.req.param('logId'),
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json(created, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/site-logs/photos/:id', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('PROJECT_SITE_LOG_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh nhật ký công trường này');
      }
      return await handleProjectSiteLogPhotoDownload({
        runtime,
        store,
        user,
        orgId,
        photoId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Project punch-list site verification photo uploads & downloads (#12670, Wave 42B Slice 1):
  // strictly enforces 3-MIME magic-byte allowlist (PNG/JPEG/WebP), <= 10 MiB cap, EXIF stripping,
  // server-generated photoId/storageKey (no client-chosen keys), Origin check on POST, and attachment CSP on GET.
  app.post('/api/projects/:projectId/punch-items/:itemId/photos', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
      }
      const created = await handleProjectPunchItemPhotoUpload({
        runtime,
        store,
        user,
        orgId,
        projectId: c.req.param('projectId'),
        punchItemId: c.req.param('itemId'),
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json(created, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/punch-items/photos/:id', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('PROJECT_PUNCH_ITEM_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh nghiệm thu này');
      }
      return await handleProjectPunchItemPhotoDownload({
        runtime,
        store,
        user,
        orgId,
        photoId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Project equipment checkout condition photo uploads & downloads (#12912, Wave 43B Slice 1):
  // strictly enforces 3-MIME magic-byte allowlist (PNG/JPEG/WebP), <= 10 MiB cap, EXIF stripping,
  // server-generated photoId/storageKey (no client-chosen keys), Origin check on POST, and attachment CSP on GET.
  app.post('/api/projects/:projectId/equipment-checkouts/:checkoutId/photos', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
      }
      const created = await handleProjectEquipmentPhotoUpload({
        runtime,
        store,
        user,
        orgId,
        projectId: c.req.param('projectId'),
        checkoutId: c.req.param('checkoutId'),
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json(created, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/equipment-checkouts/photos/:id', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_PHOTO_NOT_FOUND',
          404,
          'Không tìm thấy ảnh tình trạng thiết bị này',
        );
      }
      return await handleProjectEquipmentPhotoDownload({
        runtime,
        store,
        user,
        orgId,
        photoId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Project drawing & document revision register uploads & downloads (#13028, Wave 44B Slice 1):
  // strictly enforces 4-MIME magic-byte allowlist (PDF/PNG/JPEG/WebP), <= 25 MiB cap, EXIF stripping
  // on raster images only (preserving PDF bytes intact), server-generated revisionId/storageKey,
  // Origin check on POST, and attachment CSP + nosniff on GET.
  app.post('/api/projects/:projectId/drawings/:drawingId/revisions', uploadSlot, async (c) => {
    c.header('x-drawing-upload-token-supported', '1');
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
      }
      const { result: created, replayed } = await handleProjectDrawingRevisionUpload({
        runtime,
        store,
        user,
        orgId,
        projectId: c.req.param('projectId'),
        drawingId: c.req.param('drawingId'),
        req: c.req.raw,
        onTokenChecked: () => {
          c.header('x-drawing-upload-token-checked', '1');
        },
      });
      c.header('cache-control', 'private, no-store');
      return c.json(created, replayed ? 200 : 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/drawings/revisions/:id', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError(
          'PROJECT_DRAWING_REVISION_NOT_FOUND',
          404,
          'Không tìm thấy phiên bản bản vẽ này',
        );
      }
      return await handleProjectDrawingRevisionDownload({
        runtime,
        store,
        user,
        orgId,
        revisionId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/portal/document-requests/:id/download', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('PORTAL_DOC_REQUEST_NOT_FOUND', 404, 'Không tìm thấy tài liệu này');
      }
      return await handleProjectPortalDocumentRequestDownload({
        runtime,
        store,
        user,
        orgId,
        requestId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/work-orders/attachments/:attachmentId', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
      }
      return await handleProjectWorkOrderAttachmentDownload({
        runtime,
        store,
        user,
        orgId,
        attachmentId: c.req.param('attachmentId'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Isolated per-message Project Comms attachments (#8340, Wave 17D Slice 2):
  // never touches ludy_kernel.file, refuses extension tokens (403), checks Origin on POST, streams <= 25 MiB,
  // and always serves downloads with Content-Disposition: attachment and strict sandbox CSP.
  app.post('/api/projects/:projectId/comms/threads/:threadId/messages/:messageId/attachments', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
      }
      const attachment = await handleProjectCommsAttachmentUpload({
        runtime,
        store,
        user,
        orgId,
        projectId: c.req.param('projectId'),
        threadId: c.req.param('threadId'),
        messageId: c.req.param('messageId'),
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json({ attachment }, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/projects/comms/attachments/:id', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('projects') || !(await requireAppOn(orgId, 'projects'))) {
        throw new DomainError('PROJECT_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
      }
      return await handleProjectCommsAttachmentDownload({
        runtime,
        store,
        user,
        orgId,
        attachmentId: c.req.param('id'),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // 1-step Evernote (.enex) and Todoist (.csv) importers (#3564, docs/plan/notes-v2.md V2-9, ADR-0037):
  // refuses extension tokens (403), enforces Origin check, notes app gate, bounded streaming, and BlobStore rollback.
  app.post('/api/notes/import/enex', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('notes') || !(await requireAppOn(orgId, 'notes'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Ghi chú chưa được bật');
      }
      const result = await handleEnexImportUpload({
        runtime,
        store,
        user,
        orgId,
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json(result, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.post('/api/notes/import/todoist', uploadSlot, async (c) => {
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('notes') || !(await requireAppOn(orgId, 'notes'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Ghi chú chưa được bật');
      }
      const result = await handleTodoistImportUpload({
        runtime,
        user,
        orgId,
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json(result, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  // Sandboxed HR CV PDF/DOCX extraction (#4446 Stage 5D, gate T12):
  // never parses raw bytes in the API process; stages to tmp/<orgId>/<sha256>, relays via outbox to crove-extract in worker,
  // and optionally passes extracted plain text to metered Ly draft proposal inside withAiScope.
  const hrCvAi = {
    reader: deps.conversationReader?.cvExtract ? { cvExtract: deps.conversationReader.cvExtract.bind(deps.conversationReader) } : null,
    budget: drafts,
    aiEnabled: deps.aiEnabled,
  };

  app.post('/api/hr/recruiting/cv-extract', uploadSlot, async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('hr') || !(await requireAppOn(orgId, 'hr'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Nhân sự chưa được bật');
      }
      const actor = actorOf(user);
      const res = await handleHrCvExtractUpload({
        runtime,
        store,
        user,
        orgId,
        req: c.req.raw,
        cvAi: hrCvAi,
        ...(deps.hrCvWaitMs !== undefined ? { waitMs: deps.hrCvWaitMs } : {}),
        runInAiScope: (fn) => (deps.aiMeter ? withAiScope({ orgId, meter: deps.aiMeter(actor) }, fn) : fn()),
      });
      return c.json(res, res.status === 'ready' ? 200 : 202);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/hr/recruiting/cv-extract/:jobId', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('hr') || !(await requireAppOn(orgId, 'hr'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Nhân sự chưa được bật');
      }
      const actor = actorOf(user);
      const openingId = c.req.query('openingId') || undefined;
      const legalEntityId = c.req.query('legalEntityId') || undefined;
      const lang = c.req.query('lang') === 'en' ? 'en' : 'vi';
      const useAi = c.req.query('useAi') !== 'false';
      const res = await handleHrCvExtractPoll({
        runtime,
        store,
        user,
        orgId,
        jobId: c.req.param('jobId'),
        ...(openingId ? { openingId } : {}),
        ...(legalEntityId ? { legalEntityId } : {}),
        lang,
        useAi,
        cvAi: hrCvAi,
        runInAiScope: (fn) => (deps.aiMeter ? withAiScope({ orgId, meter: deps.aiMeter(actor) }, fn) : fn()),
      });
      return c.json(res, res.status === 'ready' ? 200 : 202);
    } catch (error) {
      return problem(c, error);
    }
  });

  // Partner pitch deck & company profile multipart upload (PDF/PPTX <= 25 MiB, DOCX <= 10 MiB; #9552 Slice 2b).
  app.post('/api/crm/company-dossier/upload', uploadSlot, bodyLimit({ maxSize: CRM_DOSSIER_UPLOAD_MAX_BODY_BYTES }), async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('crm') || !(await requireAppOn(orgId, 'crm'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun CRM chưa được bật');
      }
      const actor = actorOf(user);
      const res = await handleCrmCompanyDossierUpload({
        runtime,
        orgId,
        actor,
        req: c.req.raw,
      });
      return c.json(res, 200);
    } catch (error) {
      return problem(c, error);
    }
  });

  // Sandboxed eSign .docx -> tagged A4 PDF relay (#4721, gate T12):
  // never parses .docx bytes in the API process; relays via outbox + worker crove-extract and ingests PDF strictly as actorOf(user).
  app.post('/api/sign/convert-docx', uploadSlot, async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const who = uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertNoteUploadOrigin(c);
      if (!runtime.installed('sign') || !(await requireAppOn(orgId, 'sign'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Ký số chưa được bật');
      }
      const res = await handleSignDocxConvertUpload({
        runtime,
        store,
        user,
        orgId,
        req: c.req.raw,
        ...(deps.signDocxWaitMs !== undefined ? { waitMs: deps.signDocxWaitMs } : {}),
        onRateLimited: (seconds) => c.header('retry-after', String(seconds)),
      });
      return c.json(res, res.status === 'completed' ? 200 : 202);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/sign/convert-docx/:jobId', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      if (!runtime.installed('sign') || !(await requireAppOn(orgId, 'sign'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Ký số chưa được bật');
      }
      const res = await handleSignDocxConvertPoll({
        runtime,
        store,
        user,
        orgId,
        jobId: c.req.param('jobId'),
        ...(c.req.query('filename') ? { filename: c.req.query('filename') } : {}),
      });
      return c.json(res, res.status === 'completed' ? 200 : 202);
    } catch (error) {
      return problem(c, error);
    }
  });

  // Sandboxed Meetings .docx transcript extraction relay (#7688, Slice 1, Gate T12).
  mountMeetingTranscriptExtractRoutes(app, {
    runtime,
    store,
    uploadSlot,
    uploaders,
    assertOrigin: assertNoteUploadOrigin,
    resolveOrg: (c, user) => resolveOrg(runtime, user, readOrgHeader(c)),
    requireAppOn,
    problem,
    ...(deps.meetingsTranscriptExtractWaitMs !== undefined ? { waitMs: deps.meetingsTranscriptExtractWaitMs } : {}),
  });

  // Sensitive-audited playback routes for encrypted meeting audio and video (#2576).
  const MEETING_STREAM_WINDOW_BYTES = 4 * 1024 * 1024;
  const mediaMeasurer = deps.mediaMeasurer ?? mediaMeasurerFor(config.MEDIA_URL, config.MEDIA_CALL_TIMEOUT_MS);
  const mediaExtractor = deps.mediaExtractor ?? mediaAudioExtractorFor(config.MEDIA_URL, config.MEDIA_CALL_TIMEOUT_MS);
  // The most bytes one meeting recording may have: the plan's limit, or the lower cap of this deployment's crove-media (#2989).
  const meetingMediaCap = (kind: 'audio' | 'video') => Math.min(kind === 'video' ? MAX_MEETING_VIDEO_BYTES : MAX_MEETING_AUDIO_BYTES, config.MEDIA_MAX_INPUT_BYTES ?? Number.POSITIVE_INFINITY);
  const PLAYBACK_AUDIT_WINDOW_MS = 10 * 60_000;
  const playbackAudited = new Map<string, number>();
  // What the two playback routes share (the bearer route and the ticket route, #2703): the range handling, the audit window,
  // the decryption and the response headers, so a ticket plays exactly what the bearer route plays. The caller has already
  // proved who the actor is; this runs the reader-checked media query as that actor on every request, ranges included.
  interface MeetingMediaServe {
    kind: 'audio' | 'video';
    actor: UserActor;
    orgId: string;
    meetingId: string;
    // Answer the headers a GET would, without reading or decrypting the body.
    headOnly?: boolean;
    // Added to every success answer.
    headers?: Record<string, string>;
    // The video file and key id a ticket was issued for: the media now named must be the same.
    expect?: { fileId: string; keyId: string };
    // Called once when the response is finished or was never started (a body read to the end, cancelled, or an error).
    onFinished?: () => void;
    // The caller holds its own concurrency limit, so the shared large-transfer slot is not taken.
    ownLimit?: boolean;
    // Run before every window after the first of a stream read without a Range: it throws to end the stream (a ticket past its
    // expiry, a revoked session), so a long answer does not outlive what let it start.
    recheck?: () => Promise<void>;
    // The answer for any error thrown on the way.
    fail: (error: unknown) => Response;
  }
  async function serveMeetingMedia(c: Context, p: MeetingMediaServe): Promise<Response> {
    const { kind, actor, orgId, meetingId } = p;
    if (!runtime.installed('meetings')) {
      p.onFinished?.();
      return c.notFound();
    }

    const slot = large && !p.ownLimit ? large.tryAcquire(actor.userId) : () => undefined;
    if (!slot) {
      p.onFinished?.();
      return p.fail(busy(c));
    }
    let finished = false;
    const releaseLarge = () => {
      if (finished) return;
      finished = true;
      slot();
      p.onFinished?.();
    };

    let dataKey: Buffer | null = null;
    let wrapSubkey: Buffer | null = null;
    let heldReturned = false;

    try {
      const rangeHeader = c.req.header('range');

      // The first request of a (member, meeting, kind) in a window is the audited sensitive read, whatever its Range; the
      // continuation ranges of the same playback then use the unaudited metadata read, so scrubbing writes one audit row.
      const auditKey = `${orgId}:${actor.userId}:${meetingId}:${kind}`;
      const now = Date.now();
      const auditedUntil = playbackAudited.get(auditKey);
      const continuation = auditedUntil !== undefined && auditedUntil > now;
      const queryName = continuation
        ? 'meetings.meeting.media_meta'
        : kind === 'audio'
          ? 'meetings.meeting.audio_read'
          : 'meetings.meeting.video_read';
      const queryInput = continuation ? { meetingId, kind } : { meetingId };
      const media = await runtime.query<{
        meetingId: string;
        fileId: string;
        storageKey: string;
        generation: string | null;
        sizeBytes: number;
        sha256: string;
        contentType: string;
        keyId: string;
        wrappedKey: Buffer;
      }>(queryName, queryInput, { actor, orgId });
      if (p.expect && (media.fileId !== p.expect.fileId || media.keyId !== p.expect.keyId)) {
        throw new DomainError('VIDEO_TICKET_INVALID', 401, 'The ticket is for another video');
      }
      // Marked only after the audited read succeeded, so a failed audit write cannot let the retry skip it.
      if (!continuation) {
        if (playbackAudited.size >= 10_000) for (const [k, until] of playbackAudited) if (until <= now) playbackAudited.delete(k);
        if (playbackAudited.size >= 10_000) playbackAudited.clear();
        playbackAudited.set(auditKey, now + PLAYBACK_AUDIT_WINDOW_MS);
      }

      const broker = deps.broker ?? createCredentialBroker(config);
      wrapSubkey = broker.deriveKey
        ? broker.deriveKey(media.keyId, 'crove.meetings.v1|wrap')
        : broker.derive && broker.keyId === media.keyId
          ? broker.derive('crove.meetings.v1|wrap')
          : null;
      if (!wrapSubkey) {
        throw new DomainError('MEDIA_KEY_UNAVAILABLE', 503, 'Media decryption key unavailable');
      }

      const binding: MediaKeyBinding = {
        orgId,
        meetingId: media.meetingId,
        kind,
        keyId: media.keyId,
      };
      dataKey = unwrapMediaKeyWithSubkey(media.wrappedKey, binding, wrapSubkey);

      const totalPlaintextLength = plaintextLengthFromCiphertextLength(media.sizeBytes);
      const maxCiphertextCap = (kind === 'video' ? MAX_MEETING_VIDEO_BYTES : MAX_MEETING_AUDIO_BYTES) + 2 * 1024 * 1024;
      const readCiphertextSlice = async (ctStart: number, ctEnd: number): Promise<Uint8Array> => {
        const sliceLen = ctEnd - ctStart + 1;
        return store.getRange
          ? store.getRange(media.storageKey, ctStart, ctEnd, media.generation, sliceLen)
          : (await store.get(media.storageKey, media.generation, Math.min(media.sizeBytes, maxCiphertextCap))).subarray(ctStart, ctEnd + 1);
      };

      const mediaHeaders: Record<string, string> = {
        'content-type': media.contentType,
        'accept-ranges': 'bytes',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cross-origin-resource-policy': 'same-site',
        'cache-control': 'private, no-store',
        ...p.headers,
      };

      if (p.headOnly) {
        return new Response(null, { status: 200, headers: { ...mediaHeaders, 'content-length': String(totalPlaintextLength) } });
      }

      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const spec = rangeHeader.slice(6).trim();
        let start: number;
        let end: number;

        if (spec.startsWith('-')) {
          const suffix = parseInt(spec.slice(1), 10);
          if (isNaN(suffix) || suffix <= 0 || totalPlaintextLength === 0) {
            return new Response(null, {
              status: 416,
              headers: { ...p.headers, 'content-range': `bytes */${totalPlaintextLength}`, 'x-content-type-options': 'nosniff' },
            });
          }
          start = Math.max(0, totalPlaintextLength - suffix);
          end = totalPlaintextLength - 1;
        } else {
          const parts = spec.split('-');
          start = parseInt(parts[0] ?? '', 10);
          end = parts[1] && parts[1].length > 0 ? parseInt(parts[1], 10) : totalPlaintextLength - 1;
          if (isNaN(start) || isNaN(end) || start < 0 || start > end || start >= totalPlaintextLength) {
            return new Response(null, {
              status: 416,
              headers: { ...p.headers, 'content-range': `bytes */${totalPlaintextLength}`, 'x-content-type-options': 'nosniff' },
            });
          }
          end = Math.min(end, totalPlaintextLength - 1);
        }

        end = Math.min(end, start + MEETING_STREAM_WINDOW_BYTES - 1);

        const map = mapPlaintextRangeToChunks(start, end, media.sizeBytes);
        const ctSlice = await readCiphertextSlice(map.ctStart, map.ctEnd);
        const decryptedChunks = decryptBlobChunks(
          Buffer.from(ctSlice),
          dataKey,
          { orgId, meetingId: media.meetingId, kind },
          map.firstChunk,
          map.lastChunk,
          map.totalChunks,
        );
        const chunk = decryptedChunks.subarray(map.offsetInFirstChunk, map.offsetInFirstChunk + map.requestedLength);

        heldReturned = true;
        return new Response(held(new Uint8Array(chunk), releaseLarge), {
          status: 206,
          headers: {
            ...mediaHeaders,
            'content-range': `bytes ${start}-${end}/${totalPlaintextLength}`,
            'content-length': String(chunk.length),
          },
        });
      }

      if (totalPlaintextLength === 0) {
        return new Response(new Uint8Array(0), {
          status: 200,
          headers: {
            ...mediaHeaders,
            'content-length': '0',
          },
        });
      }

      if (totalPlaintextLength <= MEETING_STREAM_WINDOW_BYTES) {
        const map = mapPlaintextRangeToChunks(0, totalPlaintextLength - 1, media.sizeBytes);
        const ctSlice = await readCiphertextSlice(map.ctStart, map.ctEnd);
        const decrypted = decryptBlobChunks(
          Buffer.from(ctSlice),
          dataKey,
          { orgId, meetingId: media.meetingId, kind },
          map.firstChunk,
          map.lastChunk,
          map.totalChunks,
        );

        heldReturned = true;
        return new Response(held(new Uint8Array(decrypted), releaseLarge), {
          status: 200,
          headers: {
            ...mediaHeaders,
            'content-length': String(decrypted.length),
          },
        });
      }

      // Stream unranged large files in bounded 4 MiB chunk windows so heap stays O(1).
      const streamDataKey = Buffer.from(dataKey);
      let streamOffset = 0;
      let streamReleased = false;
      // An idle stream (a client that stopped reading) is closed after 5 minutes; every pull restarts the clock, so a slow
      // link on a 2 GiB video is not cut off while it is still being read.
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanupStream = () => {
        if (streamReleased) return;
        streamReleased = true;
        if (idleTimer) clearTimeout(idleTimer);
        streamDataKey.fill(0);
        releaseLarge();
      };
      const armIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(cleanupStream, 5 * 60_000);
        idleTimer.unref();
      };
      armIdleTimer();

      const streamBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            armIdleTimer();
            // Each window first asks again whether the meeting and its key still exist: the query fails once the meeting or its
            // key is deleted, so the stream stops and the key copy is cleared. A reseal changes only the wrapping key id, not
            // the media key this stream holds, so the id is not compared. The file is compared: retention deletes the media
            // rows (#2579), so the segment or video the meeting names now may not be the object this stream reads.
            if (streamOffset > 0) {
              await p.recheck?.();
              const current = await runtime.query<{ fileId: string }>('meetings.meeting.media_meta', { meetingId, kind }, { actor, orgId });
              if (current.fileId !== media.fileId) throw new DomainError('MEDIA_REPLACED', 409, 'The meeting media changed while it was playing');
            }
            if (streamOffset >= totalPlaintextLength) {
              controller.close();
              cleanupStream();
              return;
            }
            const windowEnd = Math.min(totalPlaintextLength - 1, streamOffset + MEETING_STREAM_WINDOW_BYTES - 1);
            const map = mapPlaintextRangeToChunks(streamOffset, windowEnd, media.sizeBytes);
            const ctSlice = await readCiphertextSlice(map.ctStart, map.ctEnd);
            const decryptedWindow = decryptBlobChunks(
              Buffer.from(ctSlice),
              streamDataKey,
              { orgId, meetingId: media.meetingId, kind },
              map.firstChunk,
              map.lastChunk,
              map.totalChunks,
            );
            const slice = decryptedWindow.subarray(map.offsetInFirstChunk, map.offsetInFirstChunk + map.requestedLength);
            streamOffset = windowEnd + 1;
            controller.enqueue(new Uint8Array(slice));
            if (streamOffset >= totalPlaintextLength) {
              controller.close();
              cleanupStream();
            }
          } catch (err) {
            cleanupStream();
            controller.error(err);
          }
        },
        cancel() {
          cleanupStream();
        },
      });

      heldReturned = true;
      return new Response(streamBody, {
        status: 200,
        headers: {
          ...mediaHeaders,
          'content-length': String(totalPlaintextLength),
        },
      });
    } catch (error) {
      return p.fail(error);
    } finally {
      dataKey?.fill(0);
      wrapSubkey?.fill(0);
      if (!heldReturned) {
        releaseLarge();
      }
    }
  }

  async function streamMeetingMedia(c: Context, kind: 'audio' | 'video'): Promise<Response> {
    if (!runtime.installed('meetings')) return c.notFound();
    const user = c.get('user');
    let orgId: string;
    try {
      orgId = await resolveOrg(runtime, user, readOrgHeader(c));
    } catch (error) {
      return problem(c, error);
    }
    return serveMeetingMedia(c, { kind, actor: actorOf(user), orgId, meetingId: c.req.param('id') ?? '', fail: (error) => problem(c, error) });
  }

  app.get('/api/meetings/:id/audio', (c) => streamMeetingMedia(c, 'audio'));
  app.get('/api/meetings/:id/video', (c) => streamMeetingMedia(c, 'video'));

  // Everything that must hold before one byte of the body is read into memory: the module is on, the caller is the meeting's
  // recorder, a large-transfer slot is held (kept until the response is done) and the declared size is within the cap. A JSON
  // body (a staged upload's id) is tiny; a file larger than its cap is refused from the declared Content-Length, and the body
  // limit below stops a chunked one at the same cap, with at most two such transfers in the process at once.
  const META_BODY_MAX_BYTES = 16 * 1024;
  // What the media routes need of a meeting: whether the caller recorded it and whether it keeps video. An extension
  // token (#2582) reads it through the status query, which answers 404 for any meeting the token did not create and
  // returns no title, reader or content; the token's member is then the recorder, as the query checks.
  const meetingFacts = async (user: AuthUser, orgId: string, meetingId: string): Promise<{ isRecorder: boolean; keepVideo: boolean; liveNotes: boolean }> => {
    if (user.extension) {
      const status = await runtime.query<{ keepVideo: boolean; liveNotes: boolean }>('meetings.meeting.extension_status', { meetingId }, { actor: actorOf(user), orgId });
      return { isRecorder: true, keepVideo: status.keepVideo, liveNotes: status.liveNotes };
    }
    return runtime.query<{ isRecorder: boolean; keepVideo: boolean; liveNotes: boolean }>('meetings.meeting.get', { meetingId }, { actor: actorOf(user), orgId });
  };
  const mediaGate: MiddlewareHandler<{ Variables: { user: AuthUser; mediaBodyCap: number; videoSlotHeld: boolean } }> = async (c, next) => {
    let release: (() => void) | null = null;
    let releaseVideo: (() => void) | null = null;
    try {
      if (!runtime.installed('meetings')) throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      const user = c.get('user');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const meeting = await meetingFacts(user, orgId, c.req.param('id') ?? '');
      if (!meeting.isRecorder) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder may upload media');
      const json = (c.req.header('content-type') ?? '').includes('application/json');
      // The body cap comes from the declared kind (the `kind` query parameter) before one byte is read: audio is capped at 300 MB.
      // Without the parameter a meeting that keeps video is assumed to send video, and one that does not can only send audio.
      const hint = c.req.query('kind');
      if (hint !== undefined && hint !== 'audio' && hint !== 'video') throw new DomainError('BAD_REQUEST', 400, 'kind must be audio or video');
      const videoSize = !json && meeting.keepVideo && hint !== 'audio';
      // `extract=audio` (#3337): the file is a video whose audio alone is kept. It is sized and counted as a video (the video cap, the video transfer slot),
      // and refused before one byte is read when crove-media is not configured. The JSON shape (a staged upload) is capped by its own grant and takes the slot in the route.
      const extractFlag = c.req.query('extract');
      if (extractFlag !== undefined && extractFlag !== 'audio') throw new DomainError('BAD_REQUEST', 400, 'extract must be audio');
      const extract = extractFlag === 'audio';
      if (extract && hint === 'video') throw new DomainError('BAD_REQUEST', 400, 'extract=audio is only for kind audio');
      if (extract && !mediaExtractor.configured) throw mediaProbeUnavailable();
      const cap = json ? META_BODY_MAX_BYTES : meetingMediaCap(videoSize || extract ? 'video' : 'audio') + 1024 * 1024;
      // The raw body of the file (#2780) is sealed as it streams, so its size is declared up front: a body without a
      // Content-Length, or sent chunked, is refused before it is read (the body limit below would hold a chunked body whole to
      // count it, which is what streaming is for). Browsers send the length of a File they upload.
      const rawFile = /^(?:audio\/|video\/|application\/octet-stream)/i.test(c.req.header('content-type') ?? '');
      if (rawFile && (c.req.header('transfer-encoding') !== undefined || !/^\d+$/.test(c.req.header('content-length') ?? ''))) {
        throw new DomainError('BAD_REQUEST', 400, 'Tệp phải được gửi kèm Content-Length hợp lệ');
      }
      const declared = Number(c.req.header('content-length') ?? '0');
      if (!Number.isFinite(declared) || declared < 0) throw new DomainError('BAD_REQUEST', 400, 'Content-Length is not valid');
      if (declared > cap) {
        throw new DomainError('FILE_TOO_LARGE', 413, 'Tệp vượt quá giới hạn tối đa');
      }
      c.set('mediaBodyCap', cap);
      release = large.tryAcquire(user.userId);
      if (!release) throw busy(c);
      const takeVideoSlot = videoSize || (extract && !json);
      if (takeVideoSlot) {
        releaseVideo = videoTransfers.tryAcquire(user.userId);
        if (!releaseVideo) throw busy(c);
      }
      c.set('videoSlotHeld', takeVideoSlot);
    } catch (error) {
      release?.();
      return problem(c, error);
    }
    try {
      await next();
    } finally {
      release?.();
      releaseVideo?.();
    }
  };
  const mediaBodyLimit: MiddlewareHandler<{ Variables: { user: AuthUser; mediaBodyCap: number; videoSlotHeld: boolean } }> = (c, next) =>
    bodyLimit({ maxSize: c.get('mediaBodyCap') })(c, next);
  // Which import route a platform recording belongs to (C2, #3174 follow-up #3923): one with neither an audio nor a video file is the transcript's (POST /api/meetings/:id/transcript-import), every other is the
  // media route's. A request that names the wrong route is refused BEFORE the claim moves the row, so the row stays staged with its bytes for the right request (the app routes by the same rule). A row that is
  // not in the member's own list is left to the claim, which answers "not found".
  const refuseWrongImportRoute = async (user: AuthUser, orgId: string, recordingId: string, route: 'media' | 'transcript'): Promise<void> => {
    // The row by its id, whatever its age (the list holds only the newest 50, so a scan of it would miss an older row and let the wrong route claim it).
    const rows = await runtime.query<Array<{ id: string; hasAudio: boolean; hasVideo: boolean }>>('kernel.meeting_platform.recordings', { recordingId }, { actor: actorOf(user), orgId });
    const row = rows.find((r) => r.id === recordingId);
    if (!row) return;
    const transcriptOnly = !row.hasAudio && !row.hasVideo;
    if (route === 'media' && transcriptOnly) throw new DomainError('BAD_REQUEST', 400, 'Bản ghi này chỉ có bản chép lời, hãy nhập nó bằng bản chép lời');
    if (route === 'transcript' && !transcriptOnly) throw new DomainError('BAD_REQUEST', 400, 'Bản ghi này có âm thanh hoặc video, không nhập được bằng bản chép lời');
  };
  app.post('/api/meetings/:id/media', mediaGate, mediaBodyLimit, async (c) => {
    try {
      if (!runtime.installed('meetings')) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      }
      const user = c.get('user');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const meetingId = c.req.param('id');
      const release = completes.tryAcquire(user.userId);
      if (!release) throw busy(c);
      // `extract=audio` (#3337): the file is a video and only its audio is kept. The gate has checked the flag in the query; a multipart form may carry it as a field.
      let extract = c.req.query('extract') === 'audio';

      // Set by prepareKeys inside the try (a closure, so the compiler cannot see it): typed as what they may hold.
      let dataKey = null as Buffer | null;
      let wrapSubkey = null as Buffer | null;
      let stagingKeyToDelete: string | null = null;
      let releaseJsonVideo: (() => void) | null = null;
      // The platform recording this request claimed (C1, #3173): any failure after the claim fails that row with a short code.
      let claimedImportId: string | null = null;

      try {
        // The length of the recording is measured in crove-media after sealing, so without it nothing is read or stored (#2985).
        if (!mediaMeasurer.configured) throw mediaProbeUnavailable();
        if (extract && !mediaExtractor.configured) throw mediaProbeUnavailable();
        const contentTypeHeader = c.req.header('content-type') ?? '';
        let kind: 'audio' | 'video';
        // The plaintext as it arrives, sealed piece by piece below (#2780): never held whole, and its declared length is checked.
        let source: AsyncIterable<Uint8Array>;
        let stagedRead = false;
        let declaredLength: number;
        // Why the recording stopped without the recorder's click, when the client says so (A1, #3159): a code from a fixed list in the
        // JSON body, the form or the query, whichever carries the file. Anything else is refused; absent means the recorder stopped it.
        let stopReason: RecordingStopReason | undefined;
        const readStopReason = (value: unknown): RecordingStopReason | undefined => {
          if (value === undefined || value === null || value === '') return undefined;
          if (typeof value === 'string' && (RECORDING_STOP_REASONS as readonly string[]).includes(value)) return value as RecordingStopReason;
          throw new DomainError('BAD_REQUEST', 400, 'stopReason is not a known code');
        };

        const verifyRecorderAndKind = async (mediaKind: 'audio' | 'video') => {
          const meeting = await meetingFacts(user, orgId, meetingId);
          if (!meeting.isRecorder) {
            throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder may upload media');
          }
          if (mediaKind === 'video' && !meeting.keepVideo) {
            throw new DomainError('VIDEO_NOT_ENABLED', 400, 'Video retention is disabled for this meeting');
          }
        };

        // The key is checked before anything is opened or stored, so a 503 leaves no orphaned blob and no open staged read.
        let keys = undefined as { keyId: string; wrappedKey: Buffer; binding: BlobMediaBinding } | undefined;
        const prepareKeys = (mediaKind: 'audio' | 'video') => {
          dataKey = generateMediaDataKey();
          const binding: BlobMediaBinding = { orgId, meetingId, kind: mediaKind };
          const broker = deps.broker ?? createCredentialBroker(config);
          const keyId = broker.keyId;
          if (!keyId || (!broker.derive && !broker.deriveKey)) {
            throw new DomainError('MEDIA_KEY_UNAVAILABLE', 503, 'Media encryption key unavailable');
          }
          wrapSubkey = broker.deriveKey
            ? broker.deriveKey(keyId, 'crove.meetings.v1|wrap')
            : broker.derive && broker.keyId === keyId
              ? broker.derive('crove.meetings.v1|wrap')
              : null;
          if (!wrapSubkey) {
            throw new DomainError('MEDIA_KEY_UNAVAILABLE', 503, 'Media encryption key derivation failed');
          }
          const keyBinding: MediaKeyBinding = { ...binding, keyId };
          keys = { keyId, binding, wrappedKey: wrapMediaKeyWithSubkey(dataKey, keyBinding, wrapSubkey) };
        };

        if (contentTypeHeader.includes('application/json')) {
          const body = (await c.req.json().catch(() => null)) as {
            uploadId?: unknown;
            importId?: unknown;
            kind?: unknown;
            lengthSeconds?: unknown;
            stopReason?: unknown;
          } | null;
          // Exactly one of uploadId (a presigned upload) and importId (a recording a meeting platform finished, C1 #3173; audio only).
          if (!body || (typeof body.uploadId === 'string') === (typeof body.importId === 'string') || (body.kind !== 'audio' && body.kind !== 'video')) {
            throw new DomainError('BAD_REQUEST', 400, 'Exactly one of uploadId and importId, and kind (audio|video), required');
          }
          if (typeof body.importId === 'string' && (body.kind !== 'audio' || !UUID_TEXT.test(body.importId))) {
            throw new DomainError('BAD_REQUEST', 400, 'importId must be a uuid and kind must be audio');
          }
          kind = body.kind;
          stopReason = readStopReason(body.stopReason);
          if (extract && (kind !== 'audio' || typeof body.importId === 'string')) {
            throw new DomainError('BAD_REQUEST', 400, 'extract=audio is only for an uploaded file of kind audio, not a platform import');
          }
          if (kind === 'video' || extract) {
            // The staged bytes are read whole into memory: one video transfer per process (a multipart one took its slot in the gate).
            releaseJsonVideo = videoTransfers.tryAcquire(user.userId);
            if (!releaseJsonVideo) throw busy(c);
          }
          // The client's lengthSeconds is a hint at most and never stored: the sandbox measures the length (#2985).
          if (body.lengthSeconds !== undefined) {
            if (typeof body.lengthSeconds !== 'number' || !Number.isInteger(body.lengthSeconds) || body.lengthSeconds <= 0) {
              throw new DomainError('BAD_REQUEST', 400, 'lengthSeconds must be a positive integer');
            }
          }

          await verifyRecorderAndKind(kind);

          let claim: { stagingKey: string; cap: number };
          if (typeof body.importId === 'string') {
            await refuseWrongImportRoute(user, orgId, body.importId, 'media');
            // The worker staged the bytes; this request takes them, then seals and records them like an upload (the row is the member's own: another's is answered as absent).
            // The claim names this route's meeting, so a recording begun for another meeting is refused before the row moves (it never ends up claimed by a request it cannot serve).
            const imported = await runtime.execute<{ stagingKey: string; meetingId: string }>(
              'kernel.meeting_platform.import.claim',
              { recordingId: body.importId, meetingId },
              { actor: actorOf(user), orgId },
            );
            claimedImportId = body.importId;
            stagingKeyToDelete = imported.stagingKey;
            if (imported.meetingId !== meetingId) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bản ghi này');
            // The job already held the file to the same audio cap (MEETING_PLATFORM_IMPORT_MAX_BYTES); a later extraction of audio from a video can change its size, so the cap is the upload's own.
            claim = { stagingKey: imported.stagingKey, cap: meetingMediaCap('audio') };
          } else {
            const uploaded = await runtime.execute<{ stagingKey: string; maxBytes: number; purpose?: string }>(
              'kernel.file.upload.claim',
              { uploadId: body.uploadId },
              { actor: actorOf(user), orgId },
            );
            stagingKeyToDelete = uploaded.stagingKey;

            // A video whose audio is extracted (#3337) is staged for video (the grant of meeting_audio is capped at the audio size, which a video exceeds): either purpose fits there.
            const purposeFits = extract ? uploaded.purpose === 'meeting_video' || uploaded.purpose === 'meeting_audio' : uploaded.purpose === (kind === 'audio' ? 'meeting_audio' : 'meeting_video');
            if (!purposeFits) {
              throw new DomainError('INVALID_PURPOSE', 400, 'Mục đích tệp không khớp với lượt đăng ký tải lên');
            }
            claim = { stagingKey: uploaded.stagingKey, cap: Math.min(uploaded.maxBytes, meetingMediaCap(extract ? 'video' : kind)) };
          }

          prepareKeys(kind);
          const missing = (error: unknown): never => {
            if (error instanceof BlobNotFoundError) throw new DomainError('UPLOAD_MISSING', 409, 'Chưa nhận được tệp cho lượt tải lên này');
            throw error;
          };
          const cap = claim.cap;
          if (direct?.openStaged) {
            // Streamed from the bucket: the declared size is checked against the cap before a byte is read.
            const opened = await direct.openStaged(claim.stagingKey, cap).catch(missing);
            stagedRead = true;
            source = opened.chunks;
            declaredLength = opened.size;
          } else {
            const bytes = direct ? (await direct.readStaged(claim.stagingKey, cap).catch(missing)).bytes : await store.get(claim.stagingKey, null, cap).catch(missing);
            source = onepiece(bytes);
            declaredLength = bytes.byteLength;
          }
        } else if (contentTypeHeader.includes('multipart/form-data')) {
          const formData = await c.req.formData().catch(() => null);
          if (!formData) throw new DomainError('BAD_REQUEST', 400, 'Invalid form data');
          const kindVal = formData.get('kind');
          if (kindVal !== 'audio' && kindVal !== 'video') {
            throw new DomainError('BAD_REQUEST', 400, 'kind must be audio or video');
          }
          kind = kindVal;
          stopReason = readStopReason(formData.get('stopReason'));
          const extractField = formData.get('extract');
          if (extractField !== null && extractField !== '') {
            if (extractField !== 'audio') throw new DomainError('BAD_REQUEST', 400, 'extract must be audio');
            extract = true;
          }
          if (extract) {
            if (kind !== 'audio') throw new DomainError('BAD_REQUEST', 400, 'extract=audio is only for kind audio');
            // A form field is read with the form, so only now: a deployment without crove-media refuses here (the query flag is refused before the body).
            if (!mediaExtractor.configured) throw mediaProbeUnavailable();
            // The gate took the slot when the query said so; a form field alone takes it here. A form is held whole by its parser: a large video goes as the raw body.
            if (!c.get('videoSlotHeld')) {
              releaseJsonVideo = videoTransfers.tryAcquire(user.userId);
              if (!releaseJsonVideo) throw busy(c);
            }
          }
          const kindHint = c.req.query('kind');
          if (kindHint !== undefined && kindHint !== kind) throw new DomainError('BAD_REQUEST', 400, 'kind does not match the declared kind');
          await verifyRecorderAndKind(kind);

          const fileVal = formData.get('file');
          if (!fileVal || !(fileVal instanceof Blob)) {
            throw new DomainError('NO_FILE', 400, 'Tệp tải lên không hợp lệ');
          }
          const maxBytes = meetingMediaCap(extract ? 'video' : kind);
          if (fileVal.size > maxBytes) {
            throw new DomainError('FILE_TOO_LARGE', 413, `Tệp vượt quá giới hạn tối đa (${sizeText(maxBytes)})`);
          }
          const lengthVal = formData.get('lengthSeconds');
          if (typeof lengthVal === 'string' && lengthVal.trim().length > 0) {
            const parsedLen = Number(lengthVal.trim());
            if (!Number.isInteger(parsedLen) || parsedLen <= 0) {
              throw new DomainError('BAD_REQUEST', 400, 'lengthSeconds must be a positive integer');
            }
          }
          prepareKeys(kind);
          // The form was parsed whole by the body reader (use the raw body below for a large file); the sealing still streams.
          source = streamPieces(fileVal.stream() as ReadableStream<Uint8Array>);
          declaredLength = fileVal.size;
        } else if (/^(?:audio\/|video\/|application\/octet-stream)/i.test(contentTypeHeader)) {
          // The raw body of the file (#2780): sealed as it arrives, so a large recording is never held. The kind and the
          // length come in the query, because the body is the file and nothing else; the gate capped it by the same kind.
          const kindVal = c.req.query('kind');
          if (kindVal !== 'audio' && kindVal !== 'video') throw new DomainError('BAD_REQUEST', 400, 'kind must be audio or video');
          kind = kindVal;
          if (extract && kind !== 'audio') throw new DomainError('BAD_REQUEST', 400, 'extract=audio is only for kind audio');
          stopReason = readStopReason(c.req.query('stopReason'));
          await verifyRecorderAndKind(kind);
          const lengthVal = c.req.query('lengthSeconds');
          if (lengthVal !== undefined) {
            const parsedLen = Number(lengthVal.trim());
            if (lengthVal.trim() === '' || !Number.isInteger(parsedLen) || parsedLen <= 0) {
              throw new DomainError('BAD_REQUEST', 400, 'lengthSeconds must be a positive integer');
            }
          }
          const rawBody = c.req.raw.body;
          if (!rawBody) throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
          prepareKeys(kind);
          // A body that stops arriving for mediaStallMs is cancelled and refused, which frees the video slot: a large upload may
          // take long, but never silently.
          source = streamPieces(rawBody as ReadableStream<Uint8Array>, mediaStallMs);
          // The gate required a Content-Length; the sealing refuses a body that ends short of it or runs past it.
          declaredLength = Number(c.req.header('content-length'));
        } else {
          throw new DomainError('BAD_REQUEST', 400, 'Content-Type must be application/json, multipart/form-data or the file itself (audio/*, video/*, application/octet-stream)');
        }

        if (!keys || !dataKey) throw new Error('media keys were not prepared');
        const { keyId, wrappedKey, binding } = keys;

        // The org's daily upload cap (#7253, #7263, #7256) before anything is written, and before a video is sealed for its audio to be extracted:
        // the bytes counted are the ones the member uploaded (the video when audio is extracted from it), including extension and desktop token uploads.
        // Platform imports (importId) are server-fetched recordings already bounded by MEETING_PLATFORM_IMPORT_MAX_BYTES and connection quotas, so they
        // are not counted against member uploads (and never fail as claim_failed for it).
        if (!claimedImportId) {
          try {
            if (!Number.isSafeInteger(declaredLength) || declaredLength < 1) throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
            await admitUploadBytes(user, orgId, declaredLength);
          } catch (error) {
            // A staged read is open on a connection: an unstarted generator never runs its own cleanup, so start it and close it.
            if (stagedRead) {
              const open = source[Symbol.asyncIterator]();
              await open.next().catch(() => undefined);
              await open.return?.(undefined as never).catch(() => undefined);
            }
            throw error;
          }
        }

        // The video of an `extract=audio` upload is sealed under a throwaway key, streamed to crove-media and deleted; what is sealed below, and recorded,
        // is only the Opus audio it returned (audio cap, audio container, measured like any audio): the video is never stored (#3337).
        if (extract) {
          const extracted = await extractAudioFromVideo({
            source,
            expectedLength: declaredLength,
            maxBytes: meetingMediaCap('video'),
            store,
            orgId,
            meetingId,
            extractor: mediaExtractor,
          });
          source = onepiece(extracted.audio);
          declaredLength = extracted.audio.length;
        }

        // Sealed as it streams: the container is sniffed from the first bytes, the cap is counted as the bytes arrive, and the
        // ciphertext goes to the store's streamed write, which hashes it and stores it under its content address.
        const sealed = await sealMedia({
          source,
          expectedLength: declaredLength,
          kind,
          dataKey,
          binding,
          maxBytes: meetingMediaCap(kind),
          store,
          orgId,
        });
        const { key: storageKey, generation, sha256, contentType: sniffedContentType } = sealed;

        // The sandbox measures the sealed media (read back and decrypted a window at a time, never held whole or written out). It
        // refuses a file it cannot read, one that is too long, or when it is down; the sealed bytes then have no row, so drop them.
        let measuredSeconds: number;
        try {
          measuredSeconds = await mediaMeasurer.measure(
            kind,
            decryptedWindows(store, { storageKey, generation, sizeBytes: sealed.size }, dataKey, binding),
          );
        } catch (error) {
          if (sealed.created) await store.delete(storageKey).catch((err) => console.error('[http] meeting media cleanup failed', err));
          throw error;
        }

        let result: { fileId: string };
        try {
          result = await runtime.execute<{ fileId: string }>(
            'meetings.media.record',
            {
              meetingId,
              kind,
              keyId,
              wrappedKeyHex: wrappedKey.toString('hex'),
              storageKey,
              generation,
              sizeBytes: sealed.size,
              sha256,
              contentType: sniffedContentType,
              lengthSeconds: measuredSeconds,
              ...(stopReason !== undefined ? { stopReason } : {}),
            },
            { actor: actorOf(user), orgId },
          );
        } catch (error) {
          // The record was refused (a second upload of the kind, a lost race): the sealed bytes have no row, so drop them.
          if (sealed.created) await store.delete(storageKey).catch((err) => console.error('[http] meeting media cleanup failed', err));
          throw error;
        }

        return c.json(result);
      } catch (error) {
        // A claimed platform recording that did not become the meeting's media fails with a short code the member can read (never the error's own text), best effort.
        if (claimedImportId) {
          const code = (error as { code?: unknown } | null)?.code;
          const failure = code === 'FILE_TOO_LARGE' ? 'too_large' : code === 'MEDIA_TOO_LONG' ? 'too_long' : code === 'INVALID_MEDIA_CONTAINER' || code === 'MEDIA_PROBE_FAILED' || code === 'NO_FILE' ? 'invalid_media' : 'claim_failed';
          await runtime
            .execute('kernel.meeting_platform.import.claim_failed', { recordingId: claimedImportId, code: failure }, { actor: actorOf(user), orgId })
            .catch((err) => console.error('[http] meeting import failure not recorded', err));
        }
        throw error;
      } finally {
        if (stagingKeyToDelete) {
          await store.delete(stagingKeyToDelete).catch((err) => console.error('[http] meeting staging deletion failed', err));
        }
        releaseJsonVideo?.();
        dataKey?.fill(0);
        wrapSubkey?.fill(0);
        release();
      }
    } catch (error) {
      return problem(c, error);
    }
  });

  // The member's request that finishes a TRANSCRIPT-ONLY import (C2, #3174). The worker's job staged the platform's own transcript as JSON under the recording's staging key (meetings-import.ts); this request, like
  // the media route does for audio, claims the row (the member's own, begun for THIS meeting), reads the staged lines back under a size cap, bounds them again with the command's own schema (the bytes are tainted
  // input, whoever wrote them) and runs meetings.import.take_transcript as the recorder, which writes them as the recorder's tainted draft labelled with the platform and ends the meeting. The staged bytes are deleted
  // in every outcome; a failure after the claim fails the row with a short code. No audio is made, no model is called, and only the recorder may do this (as for media).
  app.post('/api/meetings/:id/transcript-import', bodyLimit({ maxSize: 1024 }), async (c) => {
    try {
      if (!runtime.installed('meetings')) throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      const user = c.get('user');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const meetingId = c.req.param('id') ?? '';
      const body = (await c.req.json().catch(() => null)) as { importId?: unknown } | null;
      if (!UUID_TEXT.test(meetingId) || !body || typeof body.importId !== 'string' || !UUID_TEXT.test(body.importId)) {
        throw new DomainError('BAD_REQUEST', 400, 'importId must be a uuid');
      }
      const importId = body.importId;
      const release = completes.tryAcquire(user.userId);
      if (!release) throw busy(c);
      let claimedImportId: string | null = null;
      let stagingKeyToDelete: string | null = null;
      try {
        const meeting = await meetingFacts(user, orgId, meetingId);
        if (!meeting.isRecorder) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder may import a transcript');
        await refuseWrongImportRoute(user, orgId, importId, 'transcript');
        // The claim names this route's meeting, so a recording begun for another meeting is refused before the row moves.
        const imported = await runtime.execute<{ stagingKey: string; meetingId: string }>(
          'kernel.meeting_platform.import.claim',
          { recordingId: importId, meetingId },
          { actor: actorOf(user), orgId },
        );
        claimedImportId = importId;
        stagingKeyToDelete = imported.stagingKey;
        if (imported.meetingId !== meetingId) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bản ghi này');
        const missing = (error: unknown): never => {
          if (error instanceof BlobNotFoundError) throw new DomainError('UPLOAD_MISSING', 409, 'Chưa nhận được tệp cho lượt tải lên này');
          throw error;
        };
        const bytes = direct
          ? (await direct.readStaged(imported.stagingKey, MEETING_PLATFORM_TRANSCRIPT_MAX_BYTES).catch(missing)).bytes
          : await store.get(imported.stagingKey, null, MEETING_PLATFORM_TRANSCRIPT_MAX_BYTES).catch(missing);
        let staged: unknown;
        try {
          staged = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          throw new DomainError('BAD_REQUEST', 400, 'Bản chép lời đã lưu không đọc được');
        }
        const lines = typeof staged === 'object' && staged !== null ? (staged as { segments?: unknown }).segments : undefined;
        // The worker's job marks a transcript it had to cut (#3922); only a literal true counts, anything else is a whole transcript.
        const cut = typeof staged === 'object' && staged !== null && (staged as { truncated?: unknown }).truncated === true;
        const input = zMeetingTranscriptImport.safeParse({ meetingId, segments: lines, platformCut: cut });
        if (!input.success) throw new DomainError('BAD_REQUEST', 400, 'Bản chép lời đã lưu không hợp lệ');
        const result = await runtime.execute('meetings.import.take_transcript', input.data, { actor: actorOf(user), orgId });
        return c.json(result);
      } catch (error) {
        // A claimed recording whose transcript was not taken fails with a short code the member can read (never the error's own text), best effort.
        if (claimedImportId) {
          await runtime
            .execute('kernel.meeting_platform.import.claim_failed', { recordingId: claimedImportId, code: 'claim_failed' }, { actor: actorOf(user), orgId })
            .catch((err) => console.error('[http] meeting import failure not recorded', err));
        }
        throw error;
      } finally {
        if (stagingKeyToDelete) await store.delete(stagingKeyToDelete).catch((err) => console.error('[http] meeting staging deletion failed', err));
        release();
      }
    } catch (error) {
      return problem(c, error);
    }
  });

  // A piece of about 15 seconds of the recording, sent while a live-notes meeting runs (ADR-0052 L4a, #3109). The route does what meetings.media.record's upload
  // does for a whole file: it seals the bytes under a data key of their own (bound to the meeting and to the piece's place, live:<seq>) and stores the ciphertext;
  // meetings.live.chunk then records it, as the recorder and only for a meeting that opted in. Nothing of the audio is kept in clear, and the final upload of the
  // recording is the authoritative audio: a piece that fails (here or in the command) is dropped and never touches it. The whole body (at most one MiB) is read
  // after the gate has said the meeting takes live pieces, so a meeting that did not opt in costs no bytes.
  const liveChunks = new ConcurrencyLimiter({ total: 8, perKey: 2 });
  // The meeting bot sends one piece at a time per session (a second in flight is a retry racing its own first, answered busy).
  const botLiveChunks = new ConcurrencyLimiter({ total: 8, perKey: BOT_PIECES_IN_FLIGHT_PER_SESSION });
  // Reads, seals and records one piece for `command` (meetings.live.chunk for the recorder's own extension or app, meetings.bot.chunk for the meeting bot) as `actor`: the same body, size and stall limits and the same sealing for both.
  // `key` limits the pieces in flight per sender. The caller has already said who may send a piece for this meeting.
  async function takeLivePiece(
    c: Context,
    { actor, orgId, meetingId, command, key, limiter, refusal, arrivedAt: arrivedAtOf, admit }: {
      // When the request came in on this process's monotonic clock, when the caller took it earlier than this function (the bot route does, before it reads the session).
      arrivedAt?: number;
      actor: UserActor;
      orgId: string;
      meetingId: string;
      command: 'meetings.live.chunk' | 'meetings.bot.chunk';
      key: string;
      limiter: ConcurrencyLimiter;
      // The caller's own answer to a refusal the command raised (the bot answers one body for every 401), or null to answer as every route does.
      refusal?: (error: unknown) => Response | null;
      // Per-org daily upload cap (#7263, #7256), asked before the sealed blob is written for member sessions and extension/desktop tokens.
      admit?: (sizeBytes: number) => Promise<unknown>;
    },
  ): Promise<Response> {
    let release: (() => void) | null = null;
    // When the request came in, on this process's monotonic clock: the notice gate of a bot's piece adds the time the kernel itself spends before it (body, sealing, store, locks) to what the bot said (#7098).
    const arrivedAt = arrivedAtOf ?? performance.now();
    try {
      const seqText = c.req.query('seq') ?? '';
      const lengthText = c.req.query('lengthSeconds') ?? '';
      if (!/^\d{1,3}$/.test(seqText) || !/^\d{1,3}$/.test(lengthText)) throw new DomainError('BAD_REQUEST', 400, 'seq and lengthSeconds must be whole numbers');
      const seq = Number(seqText);
      const lengthSeconds = Number(lengthText);
      // The meeting bot also says how long before this call the audio of the piece began (the kernel's notice gate reads it; the extension's and the app's pieces carry no such claim).
      let startedAgoMs: number | undefined;
      if (command === 'meetings.bot.chunk') {
        const startedText = c.req.query('startedAgoMs') ?? '';
        if (!/^\d{1,9}$/.test(startedText)) throw new DomainError('BAD_REQUEST', 400, 'startedAgoMs must be a whole number');
        startedAgoMs = Number(startedText);
      }
      if (seq >= LIVE_CHUNK_MAX_COUNT || lengthSeconds < 1 || lengthSeconds > LIVE_CHUNK_MAX_SECONDS) throw new DomainError('BAD_REQUEST', 400, 'seq or lengthSeconds is out of range');
      if (!/^(?:audio\/|application\/octet-stream)/i.test(c.req.header('content-type') ?? '')) {
        throw new DomainError('BAD_REQUEST', 400, 'Content-Type must be audio/* or application/octet-stream');
      }
      // The declared size is checked before one byte is read, and the body limit stops a body that lies about it.
      const declared = c.req.header('content-length') ?? '';
      if (c.req.header('transfer-encoding') !== undefined || !/^\d+$/.test(declared)) throw new DomainError('BAD_REQUEST', 400, 'Tệp phải được gửi kèm Content-Length hợp lệ');
      if (Number(declared) < 1) throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
      if (Number(declared) > LIVE_CHUNK_MAX_BYTES) throw new DomainError('FILE_TOO_LARGE', 413, 'Tệp vượt quá giới hạn tối đa');
      release = limiter.tryAcquire(key);
      if (!release) throw busy(c);
      // Read with a count and a stall timeout, so a body that is longer than it said, or stops arriving, is refused and never held.
      const rawBody = c.req.raw.body;
      if (!rawBody) throw new DomainError('NO_FILE', 400, 'Tệp rỗng');
      const pieces: Uint8Array[] = [];
      let received = 0;
      for await (const piece of streamPieces(rawBody as ReadableStream<Uint8Array>, mediaStallMs)) {
        received += piece.byteLength;
        if (received > LIVE_CHUNK_MAX_BYTES) throw new DomainError('FILE_TOO_LARGE', 413, 'Tệp vượt quá giới hạn tối đa');
        pieces.push(piece);
      }
      if (received !== Number(declared)) throw new DomainError('BAD_REQUEST', 400, 'Tệp có kích thước không khớp với Content-Length');
      const bytes = Buffer.concat(pieces);
      if (admit) await admit(bytes.byteLength);

      const broker = deps.broker ?? createCredentialBroker(config);
      const keyId = broker.keyId;
      if (!keyId || (!broker.derive && !broker.deriveKey)) throw new DomainError('MEDIA_KEY_UNAVAILABLE', 503, 'Media encryption key unavailable');
      const wrapSubkey = broker.deriveKey
        ? broker.deriveKey(keyId, 'crove.meetings.v1|wrap')
        : broker.derive && broker.keyId === keyId
          ? broker.derive('crove.meetings.v1|wrap')
          : null;
      if (!wrapSubkey) throw new DomainError('MEDIA_KEY_UNAVAILABLE', 503, 'Media encryption key derivation failed');
      const dataKey = generateMediaDataKey();
      try {
        const binding: BlobMediaBinding = { orgId, meetingId, kind: `live:${seq}` };
        const wrappedKey = wrapMediaKeyWithSubkey(dataKey, { ...binding, keyId }, wrapSubkey);
        const sealed = await sealMedia({ source: onepiece(bytes), expectedLength: bytes.byteLength, kind: 'audio', dataKey, binding, maxBytes: LIVE_CHUNK_MAX_BYTES, store, orgId, opaque: seq > 0 });
        let recorded: { duplicate: boolean };
        try {
          recorded = await runtime.execute<{ duplicate: boolean }>(
            command,
            {
              meetingId,
              seq,
              keyId,
              wrappedKeyHex: wrappedKey.toString('hex'),
              storageKey: sealed.key,
              generation: sealed.generation,
              sizeBytes: sealed.size,
              sha256: sealed.sha256,
              contentType: sealed.contentType,
              lengthSeconds,
              ...(startedAgoMs !== undefined ? { startedAgoMs, receivedAtMs: arrivedAt } : {}),
            },
            { actor, orgId },
          );
        } catch (error) {
          // Refused (a closed recording, no opt-in, a limit): the sealed bytes have no row, so drop them.
          if (sealed.created) await store.delete(sealed.key).catch((err) => console.error('[http] live chunk cleanup failed', err));
          throw error;
        }
        // A retry of a piece already kept: the first one stands, and the object this retry just stored has no row.
        if (recorded.duplicate && sealed.created) await store.delete(sealed.key).catch((err) => console.error('[http] live chunk cleanup failed', err));
        return c.json({ meetingId, seq, duplicate: recorded.duplicate });
      } finally {
        dataKey.fill(0);
        wrapSubkey.fill(0);
      }
    } catch (error) {
      return refusal?.(error) ?? problem(c, error);
    } finally {
      release?.();
    }
  }
  app.post('/api/meetings/:id/live-chunk', async (c) => {
    try {
      if (!runtime.installed('meetings')) throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      const user = c.get('user');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const meetingId = c.req.param('id') ?? '';
      const meeting = await meetingFacts(user, orgId, meetingId);
      if (!meeting.isRecorder) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder may send live notes audio');
      // Extension audio-only captures stream chunks by default for fast finalize even when live notes are unchecked (#13450).
      if (!meeting.liveNotes && !(user.extension && !meeting.keepVideo)) {
        throw new DomainError('LIVE_NOTES_NOT_ENABLED', 409, 'Live notes were not turned on for this meeting');
      }
      return await takeLivePiece(c, {
        actor: actorOf(user),
        orgId,
        meetingId,
        command: 'meetings.live.chunk',
        key: user.userId,
        limiter: liveChunks,
        admit: (sizeBytes: number) => admitUploadBytes(user, orgId, sizeBytes),
      });
    } catch (error) {
      return problem(c, error);
    }
  });

  // Join the live pieces of a recording into its audio (ADR-0052 L4a, #3126, #13450): either the app's recovery click after the piece window passes,
  // or the extension's fast post-call finalize (`{ finalize: true, stopReason? }`) on stop/tab_closed for a meeting its own token created. Wrapped piece
  // keys stay strictly inside this server handler; only MeetingLiveAssembled (meetingId, fileId, pieces, missing, lengthSeconds) is returned.
  const LIVE_ASSEMBLE_BODY_MAX_BYTES = 4096;
  const liveAssembles = new ConcurrencyLimiter({ total: 2, perKey: 1 });
  app.post('/api/meetings/:id/live-assemble', bodyLimit({ maxSize: LIVE_ASSEMBLE_BODY_MAX_BYTES }), async (c) => {
    let release: (() => void) | null = null;
    try {
      if (!runtime.installed('meetings')) throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      const user = c.get('user');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const meetingId = c.req.param('id') ?? '';
      const rawText = (await c.req.text()).trim();
      let finalize: boolean | undefined;
      let stopReason: RecordingStopReason | undefined;
      let expectedLengthSeconds: number | undefined;
      if (rawText.length > 0) {
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          throw new DomainError('BAD_REQUEST', 400, 'Invalid JSON body');
        }
        if (parsedBody === null || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
          throw new DomainError('BAD_REQUEST', 400, 'Live assemble options must be a JSON object');
        }
        const obj = parsedBody as Record<string, unknown>;
        for (const key of Object.keys(obj)) {
          if (key !== 'finalize' && key !== 'stopReason' && key !== 'expectedLengthSeconds') {
            throw new DomainError('BAD_REQUEST', 400, 'Unexpected field in live assemble options');
          }
        }
        if (obj.finalize !== undefined) {
          if (typeof obj.finalize !== 'boolean') {
            throw new DomainError('BAD_REQUEST', 400, 'finalize must be a boolean');
          }
          finalize = obj.finalize;
        }
        if (obj.stopReason !== undefined) {
          const checked = zRecordingStopReason.safeParse(obj.stopReason);
          if (!checked.success) {
            throw new DomainError('BAD_REQUEST', 400, 'Invalid stopReason');
          }
          stopReason = checked.data;
        }
        if (obj.expectedLengthSeconds !== undefined) {
          if (
            typeof obj.expectedLengthSeconds !== 'number' ||
            !Number.isInteger(obj.expectedLengthSeconds) ||
            obj.expectedLengthSeconds < 0 ||
            obj.expectedLengthSeconds > LIVE_CHUNK_WINDOW_SECONDS
          ) {
            throw new DomainError('BAD_REQUEST', 400, 'expectedLengthSeconds must be a valid non-negative integer');
          }
          expectedLengthSeconds = obj.expectedLengthSeconds;
        }
      }
      const meeting = await meetingFacts(user, orgId, meetingId);
      if (!meeting.isRecorder) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can join its live pieces');
      release = liveAssembles.tryAcquire(user.userId);
      if (!release) throw busy(c);
      const result = await assembleLivePieces(
        { runtime, store, broker: deps.broker ?? createCredentialBroker(config), measurer: mediaMeasurer, maxBytes: meetingMediaCap('audio') },
        {
          actor: actorOf(user),
          orgId,
          meetingId,
          ...(finalize !== undefined ? { finalize } : {}),
          ...(stopReason !== undefined ? { stopReason } : {}),
          ...(expectedLengthSeconds !== undefined ? { expectedLengthSeconds } : {}),
        },
      );
      return c.json(result);
    } catch (error) {
      return problem(c, error);
    } finally {
      release?.();
    }
  });

  // A customer's attachment of a conversation message (CV5c #2357, #9833): serves one stored image, voice note, video,
  // or PDF/OOXML document to the member who may read its thread (row policy + erased-party check in kernel.conversation.attachment_get).
  // Byte signatures are re-checked on read (never trusting stored metadata alone), documents are always served as
  // Content-Disposition: attachment (never inline), strict nosniff + sandbox CSP headers apply to every response,
  // large blobs (> 2 MiB) stream via openVerified (#414), and Range requests serve 206/416 for audio/video playback.
  const CONVERSATION_ATTACHMENT_STREAM_THRESHOLD = 2 * 1024 * 1024;
  const CONVERSATION_ATTACHMENT_RANGE_WINDOW = 2 * 1024 * 1024;
  const CONVERSATION_ATTACHMENT_HEAD_BYTES = 64;
  const CONVERSATION_ATTACHMENT_EXT: Record<ConversationAttachmentType, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/wav': 'wav',
    'audio/webm': 'webm',
    'audio/amr': 'amr',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/3gpp': '3gp',
    'application/pdf': 'pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  };
  const CONVERSATION_ALLOWED_EXTS: Record<ConversationAttachmentType, readonly string[]> = {
    'image/jpeg': ['jpg', 'jpeg'],
    'image/png': ['png'],
    'image/webp': ['webp'],
    'image/gif': ['gif'],
    'audio/ogg': ['ogg', 'oga', 'opus'],
    'audio/mpeg': ['mp3'],
    'audio/mp4': ['m4a', 'mp4'],
    'audio/aac': ['aac'],
    'audio/wav': ['wav'],
    'audio/webm': ['webm'],
    'audio/amr': ['amr'],
    'video/mp4': ['mp4', 'm4v'],
    'video/webm': ['webm'],
    'video/quicktime': ['mov'],
    'video/3gpp': ['3gp', '3gpp'],
    'application/pdf': ['pdf'],
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  };
  const conversationAttachmentDisposition = (
    mediaKind: ConversationAttachmentKind,
    contentType: ConversationAttachmentType,
    fileName: string | null,
    forceDownload: boolean,
  ): string => {
    const ext = CONVERSATION_ATTACHMENT_EXT[contentType];
    if (!forceDownload && mediaKind === 'image' && !fileName) {
      return `inline; filename="image.${ext}"`;
    }
    // Strip control, zero-width, and Unicode bidirectional override characters before sanitizing.
    // oxlint-disable-next-line no-control-regex
    const stripped = fileName ? fileName.replaceAll(/[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, ' ').trim() : '';
    const base = stripped !== '' ? sanitizeAttachmentFilename(stripped, contentType) : `${mediaKind}.${ext}`;
    const extMatch = /\.([a-z0-9]{1,10})$/i.exec(base);
    const actualExt = extMatch?.[1]?.toLowerCase() ?? '';
    const allowed = CONVERSATION_ALLOWED_EXTS[contentType];
    const safeName = actualExt !== '' && allowed.includes(actualExt) ? base : `${base}.${ext}`;
    return formatAttachmentContentDisposition(safeName, forceDownload ? 'attachment' : 'inline');
  };
  const parseAttachmentRange = (header: string, totalSize: number): { start: number; end: number } | null => {
    if (!header.startsWith('bytes=') || totalSize <= 0) return null;
    const spec = header.slice(6).trim();
    if (!spec || spec.includes(',')) return null;
    if (spec.startsWith('-')) {
      const suffixText = spec.slice(1);
      if (!/^\d+$/.test(suffixText)) return null;
      const suffix = Number(suffixText);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
      return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
    }
    const match = /^(\d+)-(\d*)$/.exec(spec);
    if (!match) return null;
    const start = Number(match[1]);
    const rawEnd = match[2] ? Number(match[2]) : totalSize - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || start < 0 || start > rawEnd || start >= totalSize) {
      return null;
    }
    return { start, end: Math.min(rawEnd, totalSize - 1) };
  };

  app.post('/api/conversations/:id/outbound-attachments', uploadSlot, async (c) => {
    try {
      assertUploadOrigin(c);
      const who = uploaders.get(c);
      if (!who) throw new DomainError('UNAUTHORIZED', 401, 'Bạn cần đăng nhập');
      const created = await handleConversationOutboundAttachmentUpload({
        runtime,
        store,
        user: who.user,
        orgId: who.orgId,
        conversationId: c.req.param('id'),
        req: c.req.raw,
      });
      c.header('cache-control', 'private, no-store');
      return c.json(created, 201);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.delete('/api/conversations/:id/outbound-attachments/:attachmentId', async (c) => {
    try {
      assertUploadOrigin(c);
      const user = c.get('user');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const result = await handleConversationOutboundAttachmentDelete({
        runtime,
        user,
        orgId,
        conversationId: c.req.param('id'),
        attachmentId: c.req.param('attachmentId'),
      });
      return c.json(result, 200);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/conversations/attachments/:id', async (c) => {
    try {
      const user = c.get('user');
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const file = await runtime.query<{
        id: string;
        mediaKind: ConversationAttachmentKind;
        contentType: ConversationAttachmentType;
        fileName: string | null;
        sizeBytes: number;
        sha256: string;
        generation: string;
        storageKey: string;
      }>(
        'kernel.conversation.attachment_get',
        { attachmentId: c.req.param('id') },
        { actor: actorOf(user), orgId },
      );
      const maxCap = conversationAttachmentMaxBytes(file.mediaKind);
      if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes <= 0 || file.sizeBytes > maxCap) {
        throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
      }
      const ref = { key: file.storageKey, generation: file.generation, sha256: file.sha256 };
      const forceDownload = file.mediaKind === 'file' || c.req.query('download') === '1';
      // Limit HTTP Range requests to audio/video playback so documents always stream through SHA-256-verified openVerified.
      const supportsRange = file.mediaKind === 'audio' || file.mediaKind === 'video';
      const baseHeaders: Record<string, string> = {
        'content-type': file.contentType,
        'content-disposition': conversationAttachmentDisposition(file.mediaKind, file.contentType, file.fileName, forceDownload),
        'accept-ranges': supportsRange ? 'bytes' : 'none',
        'content-security-policy': "default-src 'none'; sandbox",
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-site',
        'cache-control': 'private, no-store',
      };

      const headLen = Math.min(CONVERSATION_ATTACHMENT_HEAD_BYTES, file.sizeBytes);
      if (c.req.method === 'HEAD') {
        if (file.sizeBytes <= CONVERSATION_ATTACHMENT_STREAM_THRESHOLD) {
          const bytes = await readVerified(store, ref, file.sizeBytes);
          if (sniffConversationAttachment(bytes, file.mediaKind) !== file.contentType) {
            throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
          }
        } else if (store.getRange) {
          const head = await store.getRange(file.storageKey, 0, headLen - 1, file.generation, headLen);
          if (head.byteLength < headLen || !matchesConversationAttachmentSignature(head, file.contentType)) {
            throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
          }
        } else {
          const releaseLarge = large.tryAcquire(user.userId);
          if (!releaseLarge) throw busy(c);
          try {
            const bytes = await readVerified(store, ref, file.sizeBytes);
            if (sniffConversationAttachment(bytes, file.mediaKind) !== file.contentType) {
              throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
            }
          } finally {
            releaseLarge();
          }
        }
        return new Response(null, { status: 200, headers: { ...baseHeaders, 'content-length': String(file.sizeBytes) } });
      }

      const rangeHeader = c.req.header('range');
      if (supportsRange && rangeHeader) {
        const parsed = parseAttachmentRange(rangeHeader, file.sizeBytes);
        if (!parsed) {
          return new Response(null, {
            status: 416,
            headers: {
              'content-range': `bytes */${file.sizeBytes}`,
              'x-content-type-options': 'nosniff',
              'cache-control': 'private, no-store',
            },
          });
        }
        const start = parsed.start;
        const end = Math.min(parsed.end, start + CONVERSATION_ATTACHMENT_RANGE_WINDOW - 1);
        const sliceLen = end - start + 1;
        let slice: Uint8Array;
        if (file.sizeBytes <= CONVERSATION_ATTACHMENT_STREAM_THRESHOLD) {
          const bytes = await readVerified(store, ref, file.sizeBytes);
          if (sniffConversationAttachment(bytes, file.mediaKind) !== file.contentType) {
            throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
          }
          slice = bytes.subarray(start, end + 1);
        } else if (store.getRange) {
          const releaseLarge = large.tryAcquire(user.userId);
          if (!releaseLarge) throw busy(c);
          try {
            slice = await store.getRange(file.storageKey, start, end, file.generation, sliceLen);
            if (slice.byteLength !== sliceLen) {
              throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
            }
            const head =
              start === 0 && slice.byteLength >= headLen
                ? slice.subarray(0, headLen)
                : await store.getRange(file.storageKey, 0, headLen - 1, file.generation, headLen);
            if (head.byteLength < headLen || !matchesConversationAttachmentSignature(head, file.contentType)) {
              throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
            }
          } finally {
            releaseLarge();
          }
        } else {
          const releaseLarge = large.tryAcquire(user.userId);
          if (!releaseLarge) throw busy(c);
          try {
            const bytes = await readVerified(store, ref, file.sizeBytes);
            if (sniffConversationAttachment(bytes, file.mediaKind) !== file.contentType) {
              throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
            }
            slice = bytes.subarray(start, end + 1);
          } finally {
            releaseLarge();
          }
        }
        return new Response(body(slice), {
          status: 206,
          headers: {
            ...baseHeaders,
            'content-range': `bytes ${start}-${start + slice.byteLength - 1}/${file.sizeBytes}`,
            'content-length': String(slice.byteLength),
          },
        });
      }

      if (file.sizeBytes <= CONVERSATION_ATTACHMENT_STREAM_THRESHOLD) {
        const bytes = await readVerified(store, ref, file.sizeBytes);
        if (sniffConversationAttachment(bytes, file.mediaKind) !== file.contentType) {
          throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
        }
        return new Response(body(bytes), {
          headers: { ...baseHeaders, 'content-length': String(bytes.byteLength) },
        });
      }

      const releaseLarge = large.tryAcquire(user.userId);
      if (!releaseLarge) throw busy(c);
      let verified: Awaited<ReturnType<typeof openVerified>> | null = null;
      let it: AsyncIterator<Uint8Array> | null = null;
      try {
        verified = await openVerified(store, ref, file.sizeBytes);
        it = verified.chunks[Symbol.asyncIterator]();
        const leading: Uint8Array[] = [];
        let collected = 0;
        while (collected < headLen) {
          const next = await it.next();
          if (next.done) break;
          if (next.value.byteLength === 0) continue;
          leading.push(next.value);
          collected += next.value.byteLength;
        }
        const head = new Uint8Array(Math.min(collected, headLen));
        let offset = 0;
        for (const chunk of leading) {
          const take = Math.min(chunk.byteLength, head.byteLength - offset);
          if (take <= 0) break;
          head.set(chunk.subarray(0, take), offset);
          offset += take;
        }
        if (!matchesConversationAttachmentSignature(head, file.contentType)) {
          throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
        }
        const activeIt = it;
        const activeVerified = verified;
        async function* prefixedChunks(): AsyncGenerator<Uint8Array> {
          for (const chunk of leading) yield chunk;
          for (;;) {
            const next = await activeIt.next();
            if (next.done) break;
            if (next.value.byteLength > 0) yield next.value;
          }
        }
        const closeAll = async (): Promise<void> => {
          await Promise.allSettled([
            activeVerified.close().catch(() => undefined),
            Promise.resolve(activeIt.return?.()).catch(() => undefined),
          ]);
        };
        return new Response(heldStream(prefixedChunks(), releaseLarge, closeAll), {
          headers: { ...baseHeaders, 'content-length': String(activeVerified.size) },
        });
      } catch (error) {
        await it?.return?.().catch(() => undefined);
        await verified?.close().catch(() => undefined);
        releaseLarge();
        throw error;
      }
    } catch (error) {
      return problem(c, error);
    }
  });

  // A bounded number of exports at once in this process (#2121): each holds up to 50,000 rows and its finished file. A
  // full limiter refuses at once (nothing queues up in memory) with 503 and Retry-After, and the person clicks again.
  // One user may hold two slots, so the buttons of one page (the journal has four) do not refuse each other. The slot
  // is held until the handler is done, the audit row included.
  const exportSlots = deps.exports ?? new ConcurrencyLimiter({ total: config.EXPORT_CONCURRENCY, perKey: Math.min(2, config.EXPORT_CONCURRENCY) });
  if (runtime.installed('sign')) {
    registerSignDossierRoutes(app, {
      runtime,
      store,
      exportSlots,
      requireAppOn,
      brandName: config.BRAND_NAME,
      problem,
      held: (bytes, release, c) => releaseOnResponseClose(bytes, release, c),
    });
  }
  // The org export's owner-run tables (#2676) take a slot too, held until their response has ended.

  // A quote as a PDF (issue #2695, plan docs/plan/crm-quotes.md step Q3): the same quote a member reads on screen, in the org's own words and the
  // seller's and buyer's own records, for anyone who may read quotes. It is read only (no row is audited, as for `crm.quote.get`), and the bytes are the
  // same every time for the same quote on the same day (an expired quote says so). A bad or another org's id answers as a missing quote. Each member may take 30 a minute: the writer is
  // quick, but it runs on the API's own thread.
  if (runtime.installed('crm')) {
    const quotePdfLimit = new RateLimiter({ perMinute: QUOTE_PDFS_PER_MINUTE });
    app.get('/api/crm/quotes/:id/pdf', async (c) => {
      try {
        const user = c.get('user');
        const decision = quotePdfLimit.take(user.userId);
        if (!decision.allowed) {
          c.header('retry-after', String(decision.retryAfterSeconds));
          throw new DomainError('RATE_LIMITED', 429, 'Bạn tải quá nhiều bản PDF; hãy thử lại sau ít phút');
        }
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const { logoFile, ...document } = await runtime.query<QuoteDocumentData>('crm.quote.document', { quoteId: c.req.param('id') }, { actor: actorOf(user), orgId });
        // The letterhead's logo (#2814): read from the store and checked, then by the writer's own reader; a logo that cannot be read leaves it out and never fails the document.
        let logo = null;
        if (logoFile) {
          try {
            const file = await readLogoFile(store, logoFile);
            logo = file ? readLogoImage(file.bytes, file.contentType) : null;
          } catch (error) {
            if (error instanceof BlobIntegrityError) opsAlert('[http] ALERT evidence integrity: a stored file does not match its recorded sha256', error);
            else console.warn('[quote-pdf] logo left out:', error instanceof Error ? error.message : error);
          }
        }
        const bytes = renderQuotePdf({ ...document, logo });
        // The number is the org's own text: only what a filename can safely hold goes into it.
        const named = (document.quote.number ?? '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'bao-gia', named || 'nhap', ORG_SLUG], 'pdf'),
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // Finance routes exist only when the finance module is installed (CROVE_MODULES); otherwise they are 404 below.
  if (runtime.installed('finance')) {
    // The legal entity whose books an export is of (#1280): ?legalEntityId=<uuid>, as in zLegalEntityChoice; omitted,
    // the entity resolved for the caller. The queries check it (a malformed id is refused by their input schema, an
    // entity the caller may not see answers LEGAL_ENTITY_NOT_ALLOWED), and the export's audit row records it.
    const entityQuery = (c: { req: { query: (name: string) => string | undefined } }): { legalEntityId?: string } => {
      const id = c.req.query('legalEntityId');
      return id ? { legalEntityId: id } : {};
    };
    const assertExportLifecycleAllowed = async (
      direction: 'purchase' | 'sale',
      vouchers: ReadonlyArray<{ sourceId: string }>,
      entity: { legalEntityId?: string },
      actor: ReturnType<typeof actorOf>,
      orgId: string,
    ): Promise<void> => {
      if (vouchers.length === 0) return;
      await runtime.query(
        'finance.einvoice_lifecycle.assert_export_allowed',
        { ...entity, direction, documentIds: vouchers.map((v) => v.sourceId) },
        { actor, orgId },
      );
    };
    app.use('/api/export/*', async (c, next) => {
      const release = exportSlots.tryAcquire(c.get('user').userId);
      if (!release) {
        c.header('retry-after', String(EXPORT_BUSY_RETRY_SECONDS));
        return problem(c, new DomainError('EXPORT_BUSY', 503, 'Đang có nhiều lượt xuất sổ sách; hãy thử lại sau vài giây'));
      }
      try {
        await next();
      } finally {
        release();
      }
    });
    app.get('/api/export/journal.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const range = { from: c.req.query('from') || undefined, to: c.req.query('to') || undefined, limit: JOURNAL_EXPORT_LIMIT, ...entityQuery(c) };
        const entries = await runtime.query<JournalEntryView[]>('finance.journal.list', range, {
          actor: actorOf(user),
          orgId,
        });
        if (entries.length >= JOURNAL_EXPORT_LIMIT) {
          throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều bút toán để xuất một lần; hãy chọn khoảng ngày ngắn hơn');
        }
        const bytes = await buildJournalWorkbook([...entries].reverse(), orgSlug ?? '', config.BRAND_NAME);
        // The export's audit row (counts only), for the weekly usage report (issue #311). No row, no download.
        await runtime.execute('finance.journal.export', { from: range.from, to: range.to, entries: entries.length, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'but-toan', ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    const loadCatalogIndexForExport = async (actor: ReturnType<typeof actorOf>, orgId: string, entity: { legalEntityId?: string }): Promise<MisaCatalogCodeIndex | undefined> => {
      const slots = await runtime.query<Array<{ catalogSlot: MisaCatalogSlot; entries: MisaCatalogEntry[] }>>(
        'finance.misa_master_catalog.list',
        { ...entity, slots: ['partners', 'items', 'units', 'accounts'] },
        { actor, orgId },
      );
      if (slots.length === 0) return undefined;
      const store = {
        partners: [...EMPTY_MISA_CATALOG_STORE.partners],
        items: [...EMPTY_MISA_CATALOG_STORE.items],
        units: [...EMPTY_MISA_CATALOG_STORE.units],
        accounts: [...EMPTY_MISA_CATALOG_STORE.accounts],
        general_ledger: [...EMPTY_MISA_CATALOG_STORE.general_ledger],
      };
      for (const s of slots) store[s.catalogSlot] = s.entries;
      return buildMisaCatalogCodeIndex(store);
    };

    // Purchase vouchers in the MISA SME import template (issue #317), same roles, range and audit as the journal
    // export above. Lines on a stock account (152, 153, 156) are left out: they go to the goods purchase file below
    // (#1398), and the audit row says so. `entries` counts the vouchers with a line in the file.
    app.get('/api/export/misa/purchases.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const entity = entityQuery(c);
        const range = { from: c.req.query('from') || undefined, to: c.req.query('to') || undefined, limit: JOURNAL_EXPORT_LIMIT, ...entity };
        const vouchers = await runtime.query<PurchaseVoucher[]>('finance.vouchers.purchases', range, { actor: actorOf(user), orgId });
        if (vouchers.length >= JOURNAL_EXPORT_LIMIT) {
          throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều chứng từ để xuất một lần; hãy chọn khoảng ngày ngắn hơn');
        }
        const servicePairs = vouchers
          .map((voucher) => ({ voucher, rows: servicePurchaseRows(voucher) }))
          .filter((pair) => pair.rows.length > 0);
        await assertExportLifecycleAllowed('purchase', servicePairs.map((pair) => pair.voucher), entity, actorOf(user), orgId);
        const perVoucher = servicePairs.map((pair) => pair.rows);
        const catalogIndex = await loadCatalogIndexForExport(actorOf(user), orgId, entity);
        const template = applyMisaCatalogToTemplate(MISA_SME_PURCHASE_SERVICE, catalogIndex, {
          party: (r) => r.voucher.vendor,
          itemDescription: (r) => r.line.description,
          unit: (r) => r.line.unit,
        });
        const bytes = await buildMisaWorkbook(template, perVoucher.flat(), config.BRAND_NAME);
        await runtime.execute(
          'finance.journal.export',
          { from: range.from, to: range.to, ...entityQuery(c), entries: perVoucher.length, format: 'misa_sme_purchases', stockLines: 'excluded' },
          { actor: actorOf(user), orgId },
        );
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'misa-mua-dich-vu', ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // Purchase lines on a stock account (152, 153, 156) in MISA SME's goods purchase template (#1398), with the org's
    // MISA item and warehouse codes (Settings), same roles, range and audit as the purchase export. An invoice that
    // also has other lines has those in the services file above, under another voucher number.
    app.get('/api/export/misa/goods-purchases.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const range = { from: c.req.query('from') || undefined, to: c.req.query('to') || undefined, limit: JOURNAL_EXPORT_LIMIT, ...entityQuery(c) };
        const vouchers = await runtime.query<PurchaseVoucher[]>('finance.vouchers.purchases', range, { actor: actorOf(user), orgId });
        if (vouchers.length >= JOURNAL_EXPORT_LIMIT) {
          throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều chứng từ để xuất một lần; hãy chọn khoảng ngày ngắn hơn');
        }
        const codes = await runtime.query<MisaGoodsCode[]>('finance.misa_goods_codes.list', {}, { actor: actorOf(user), orgId });
        // The chart's parent chain, along which a sub-account without codes takes its parent's.
        const chart = await runtime.query<Array<{ code: string; parentCode: string | null }>>('finance.accounts.list', {}, { actor: actorOf(user), orgId });
        const parents = accountParents(chart);
        const goodsPairs = vouchers
          .map((voucher) => ({ voucher, rows: goodsPurchaseRows(voucher, codes, parents) }))
          .filter((pair) => pair.rows.length > 0);
        await assertExportLifecycleAllowed('purchase', goodsPairs.map((pair) => pair.voucher), entityQuery(c), actorOf(user), orgId);
        const perVoucher = goodsPairs.map((pair) => pair.rows);
        const catalogIndex = await loadCatalogIndexForExport(actorOf(user), orgId, entityQuery(c));
        const goodsTemplate = applyMisaCatalogToTemplate(MISA_SME_PURCHASE_GOODS, catalogIndex, {
          party: (r) => r.voucher.vendor,
          itemDescription: (r) => r.line.description,
          itemCodeHint: (r) => r.goods.itemCode,
          unit: (r) => r.line.unit,
        });
        const bytes = await buildMisaWorkbook(goodsTemplate, perVoucher.flat(), config.BRAND_NAME);
        await runtime.execute(
          'finance.journal.export',
          { from: range.from, to: range.to, ...entityQuery(c), entries: perVoucher.length, format: 'misa_sme_goods_purchases' },
          { actor: actorOf(user), orgId },
        );
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'misa-mua-hang-nhap-kho', ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // Sales vouchers in the MISA SME import template (issue #313), same roles, range and audit as the purchase export.
    app.get('/api/export/misa/sales.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const range = { from: c.req.query('from') || undefined, to: c.req.query('to') || undefined, limit: JOURNAL_EXPORT_LIMIT, ...entityQuery(c) };
        const vouchers = await runtime.query<SalesVoucher[]>('finance.vouchers.sales', range, { actor: actorOf(user), orgId });
        if (vouchers.length >= JOURNAL_EXPORT_LIMIT) {
          throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều chứng từ để xuất một lần; hãy chọn khoảng ngày ngắn hơn');
        }
        await assertExportLifecycleAllowed('sale', vouchers, entityQuery(c), actorOf(user), orgId);
        const catalogIndex = await loadCatalogIndexForExport(actorOf(user), orgId, entityQuery(c));
        const salesTemplate = applyMisaCatalogToTemplate(MISA_SME_SALES, catalogIndex, {
          party: (r) => r.voucher.customer,
          itemDescription: (r) => r.line.description,
          unit: (r) => r.line.unit,
        });
        const bytes = await buildMisaWorkbook(salesTemplate, vouchers.flatMap(salesRows), config.BRAND_NAME);
        await runtime.execute(
          'finance.journal.export',
          { from: range.from, to: range.to, ...entityQuery(c), entries: vouchers.length, format: 'misa_sme_sales' },
          { actor: actorOf(user), orgId },
        );
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'misa-ban-hang', ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // Cash and bank receipts and payments in MISA SME's "Phiếu thu", "Phiếu chi", "Chứng từ thu tiền" (giấy báo Có) and
    // "Chứng từ Chi tiền gửi" (giấy báo Nợ) templates (#657), one file per voucher type (MISA imports one type per file),
    // same roles, range and audit as the purchase export.
    const cashExports = [
      { path: '/api/export/misa/receipts.xlsx', type: 'cash_receipt', template: MISA_SME_CASH_RECEIPT, format: 'misa_sme_cash_receipts', name: 'misa-phieu-thu' },
      { path: '/api/export/misa/payments.xlsx', type: 'cash_payment', template: MISA_SME_CASH_PAYMENT, format: 'misa_sme_cash_payments', name: 'misa-phieu-chi' },
      { path: '/api/export/misa/bank-receipts.xlsx', type: 'bank_credit', template: MISA_SME_BANK_CREDIT, format: 'misa_sme_bank_credits', name: 'misa-bao-co' },
      { path: '/api/export/misa/bank-payments.xlsx', type: 'bank_debit', template: MISA_SME_BANK_DEBIT, format: 'misa_sme_bank_debits', name: 'misa-bao-no' },
    ] as const;
    for (const cash of cashExports) {
      app.get(cash.path, async (c) => {
        try {
          const user = c.get('user');
          const orgSlug = readOrgHeader(c);
          const orgId = await resolveOrg(runtime, user, orgSlug);
          const range = { from: c.req.query('from') || undefined, to: c.req.query('to') || undefined, limit: JOURNAL_EXPORT_LIMIT, ...entityQuery(c) };
          const vouchers = await runtime.query<CashVoucher[]>('finance.vouchers.cash', { ...range, type: cash.type }, { actor: actorOf(user), orgId });
          if (vouchers.length >= JOURNAL_EXPORT_LIMIT) {
            throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều chứng từ để xuất một lần; hãy chọn khoảng ngày ngắn hơn');
          }
          const catalogIndex = await loadCatalogIndexForExport(actorOf(user), orgId, entityQuery(c));
          const cashTemplate = applyMisaCatalogToTemplate(cash.template, catalogIndex, {
            party: (r) => r.voucher.party,
          });
          const bytes = await buildMisaWorkbook(cashTemplate, vouchers.flatMap(cashRows), config.BRAND_NAME);
          await runtime.execute(
            'finance.journal.export',
            { from: range.from, to: range.to, ...entityQuery(c), entries: vouchers.length, format: cash.format },
            { actor: actorOf(user), orgId },
          );
          return new Response(body(bytes), {
            headers: {
              'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), cash.name, ORG_SLUG], 'xlsx'),
              'cache-control': 'private, no-store',
            },
          });
        } catch (error) {
          return problem(c, error);
        }
      });
    }

    // Custom Excel export templates & built-in presets (MISA SME, Fast Accounting, Bravo; Wave 66c, #7990).
    app.get('/api/export/custom.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const templateId = c.req.query('templateId')?.trim() || '';
        const presetParam = c.req.query('preset')?.trim() || '';
        const voucherKindParam = c.req.query('voucherKind')?.trim() || '';
        const cashTypeParam = c.req.query('cashType')?.trim() || undefined;
        const requestedEntity = entityQuery(c);
        const baseRange = { from: c.req.query('from') || undefined, to: c.req.query('to') || undefined, limit: JOURNAL_EXPORT_LIMIT };

        let voucherKind: 'purchase' | 'sale' | 'cash';
        let fileTag: string;
        let effectiveEntity: { legalEntityId?: string } = requestedEntity;
        let customTemplate: { sheetName: string; dateFormat: 'DD/MM/YYYY' | 'YYYY-MM-DD'; columns: Array<{ header: string; fieldKey: string; staticValue?: string | undefined }> } | null = null;
        let presetId: ExportTemplateBuiltinId | null = null;

        if (templateId) {
          const loaded = await runtime.query<{
            id: string;
            legalEntityId: string;
            name: string;
            voucherKind: 'purchase' | 'sale' | 'cash';
            sheetName: string;
            dateFormat: 'DD/MM/YYYY' | 'YYYY-MM-DD';
            columns: Array<{ header: string; fieldKey: string; staticValue?: string | undefined }>;
          }>('finance.export_template.get', { id: templateId }, { actor, orgId });
          // Ensure a template belonging to Entity A can never export Entity B's vouchers.
          if (requestedEntity.legalEntityId && loaded.legalEntityId !== requestedEntity.legalEntityId) {
            throw new DomainError('EXPORT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu xuất Excel này');
          }
          effectiveEntity = { legalEntityId: loaded.legalEntityId };
          voucherKind = loaded.voucherKind;
          customTemplate = loaded;
          fileTag = `template-${voucherKind}`;
        } else if (isBuiltinExportPresetId(presetParam) && (voucherKindParam === 'purchase' || voucherKindParam === 'sale' || voucherKindParam === 'cash')) {
          presetId = presetParam;
          voucherKind = voucherKindParam;
          fileTag = `${presetParam}-${voucherKind}`;
        } else {
          throw new DomainError('EXPORT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu xuất Excel này');
        }
        const range = { ...baseRange, ...effectiveEntity };
        const needsCatalogIndex = (rowCount: number) =>
          rowCount > 0 &&
          (presetId !== null ||
            Boolean(
              customTemplate?.columns.some(
                (col) =>
                  col.fieldKey === 'party.code' ||
                  col.fieldKey === 'line.itemCode' ||
                  col.fieldKey === 'line.unit',
              ),
            ));

        let bytes: Uint8Array;
        let entryCount = 0;
        if (voucherKind === 'purchase') {
          const vouchers = await runtime.query<PurchaseVoucher[]>('finance.vouchers.purchases', range, { actor, orgId });
          if (vouchers.length >= JOURNAL_EXPORT_LIMIT) {
            throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều chứng từ để xuất một lần; hãy chọn khoảng ngày ngắn hơn');
          }
          const toPurchaseRows =
            presetId === 'smart_pro' || presetId === 'easybooks' ? purchaseRows : servicePurchaseRows;
          const purchasePairs = vouchers
            .map((voucher) => ({ voucher, rows: toPurchaseRows(voucher) }))
            .filter((pair) => pair.rows.length > 0);
          await assertExportLifecycleAllowed('purchase', purchasePairs.map((pair) => pair.voucher), effectiveEntity, actor, orgId);
          const rows = purchasePairs.flatMap((pair) => pair.rows);
          const catalogIndex = needsCatalogIndex(rows.length)
            ? await loadCatalogIndexForExport(actor, orgId, effectiveEntity)
            : undefined;
          entryCount = vouchers.length;
          bytes = presetId
            ? await buildPresetExportWorkbook(presetId, 'purchase', rows, config.BRAND_NAME, catalogIndex)
            : await buildCustomExportWorkbook(customTemplate as Parameters<typeof buildCustomExportWorkbook>[0], rows, resolvePurchaseField, config.BRAND_NAME, catalogIndex);
        } else if (voucherKind === 'sale') {
          const vouchers = await runtime.query<SalesVoucher[]>('finance.vouchers.sales', range, { actor, orgId });
          if (vouchers.length >= JOURNAL_EXPORT_LIMIT) {
            throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều chứng từ để xuất một lần; hãy chọn khoảng ngày ngắn hơn');
          }
          await assertExportLifecycleAllowed('sale', vouchers, effectiveEntity, actor, orgId);
          const rows = vouchers.flatMap(salesRows);
          const catalogIndex = needsCatalogIndex(rows.length)
            ? await loadCatalogIndexForExport(actor, orgId, effectiveEntity)
            : undefined;
          entryCount = vouchers.length;
          bytes = presetId
            ? await buildPresetExportWorkbook(presetId, 'sale', rows, config.BRAND_NAME, catalogIndex)
            : await buildCustomExportWorkbook(customTemplate as Parameters<typeof buildCustomExportWorkbook>[0], rows, resolveSalesField, config.BRAND_NAME, catalogIndex);
        } else {
          let cashTypes: readonly VoucherType[];
          if (cashTypeParam) {
            if (!(VOUCHER_TYPES as readonly string[]).includes(cashTypeParam)) {
              throw new DomainError('VALIDATION', 400, 'Loại phiếu thu chi không hợp lệ');
            }
            cashTypes = [cashTypeParam as VoucherType];
          } else {
            cashTypes = VOUCHER_TYPES;
          }
          const vouchers: CashVoucher[] = [];
          for (const type of cashTypes) {
            const remaining = JOURNAL_EXPORT_LIMIT - vouchers.length;
            const batch = await runtime.query<CashVoucher[]>(
              'finance.vouchers.cash',
              { ...range, type, limit: remaining },
              { actor, orgId },
            );
            vouchers.push(...batch);
            if (vouchers.length >= JOURNAL_EXPORT_LIMIT) {
              throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều chứng từ để xuất một lần; hãy chọn khoảng ngày ngắn hơn');
            }
          }
          vouchers.sort((a, b) => a.date.localeCompare(b.date) || a.code.localeCompare(b.code) || a.sourceId.localeCompare(b.sourceId));
          const rows = vouchers.flatMap(cashRows);
          const catalogIndex = needsCatalogIndex(rows.length)
            ? await loadCatalogIndexForExport(actor, orgId, effectiveEntity)
            : undefined;
          entryCount = vouchers.length;
          bytes = presetId
            ? await buildPresetExportWorkbook(presetId, 'cash', rows, config.BRAND_NAME, catalogIndex)
            : await buildCustomExportWorkbook(customTemplate as Parameters<typeof buildCustomExportWorkbook>[0], rows, resolveCashField, config.BRAND_NAME, catalogIndex);
        }

        await runtime.execute(
          'finance.journal.export',
          { from: range.from, to: range.to, ...effectiveEntity, entries: entryCount, format: 'custom_template' },
          { actor, orgId },
        );
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), fileTag, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // VAT working of one month or quarter (issue #316), ?period=2026-09 or ?period=2026-Q3. The query checks the
    // period (422 otherwise) and the roles, so the file name below only ever holds a valid period.
    app.get('/api/export/vat.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const period = c.req.query('period') ?? '';
        const report = await runtime.query<VatReport>('finance.vat.period', { period, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        const bytes = await buildVatWorkbook(report, orgSlug ?? '', config.BRAND_NAME);
        // The export's audit row (period and invoice count only, the supplementary sales included as the file lists them). No row, no download.
        const documents = vatReportDocumentCount(report);
        await runtime.execute('finance.vat.export', { period: report.period.period, documents, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'gtgt', report.period.period, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // The VAT return of one month or quarter as the XML of form 01/GTGT that HTKK imports (issue #332), same period,
    // roles and audit as the Excel working above. The declaration query refuses an org without a tax code (422
    // TAX_CODE_REQUIRED) and checks the period, so the file name below only ever holds a valid period.
    app.get('/api/export/vat-01gtgt.xml', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const period = c.req.query('period') ?? '';
        // ?deductInput=1 puts [24] in [25] (#692); ?deduct=suggested puts the working's suggestion, [24] minus the VAT
        // marked not deductible for want of a non-cash payment (#917); anything else keeps [25] at 0, the default.
        const deductSuggested = c.req.query('deduct') === 'suggested';
        const deductInput = !deductSuggested && c.req.query('deductInput') === '1';
        const declaration = await runtime.query<VatDeclaration>('finance.vat.declaration', { period, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        // [22] (#1400): the [43] of the return filed for the period before, or ?carried=<whole dong> as the accountant
        // edited it on the VAT screen (422 unless a whole number of at most 14 digits).
        const carried = xmlCarryForward(declaration.report, c.req.query('carried'));
        const xml = buildVat01Xml(declaration, undefined, {
          carriedForward: carried.amount,
          ...(deductSuggested ? { deductible: declaration.report.paymentChecks.suggested25 } : { deductInput }),
        });
        // The export's audit row (period, invoice count, format, the [25] choice and where [22] came from; no amount).
        // No row, no download.
        const documents = vatReportDocumentCount(declaration.report);
        await runtime.execute(
          'finance.vat.export',
          {
            period: declaration.report.period.period,
            ...entityQuery(c),
            documents,
            format: 'htkk_01gtgt_xml',
            ...(deductInput ? { deductInput } : {}),
            ...(deductSuggested ? { deductSuggested } : {}),
            carryForward: carried.source,
          },
          { actor: actorOf(user), orgId },
        );
        return new Response(body(new TextEncoder().encode(xml)), {
          headers: {
            'content-type': 'application/xml; charset=utf-8',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), '01gtgt', declaration.report.period.period, ORG_SLUG], 'xml'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // Foreign Contractor Tax (Circular 103/2014 & Form 01/NTNN, #8573 FCT-1) Excel working & HTKK XML exports.
    app.get('/api/export/fct-01ntnn.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const period = c.req.query('period') ?? '';
        const report = await runtime.query<FctDeclaration['report']>('finance.fct.period', { period, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        const bytes = await buildFctWorkbook(toFctExportInput(report, orgSlug ?? ''), config.BRAND_NAME);
        await runtime.execute(
          'finance.fct.export',
          { period: report.period.period, assessments: report.totals.count, format: 'xlsx', ...entityQuery(c) },
          { actor: actorOf(user), orgId },
        );
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), '01ntnn', report.period.period, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    app.get('/api/export/fct-01ntnn.xml', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const period = c.req.query('period') ?? '';
        const declaration = await runtime.query<FctDeclaration>('finance.fct.declaration', { period, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        const xml = buildFct01NtnnXml(declaration);
        await runtime.execute(
          'finance.fct.export',
          { period: declaration.report.period.period, assessments: declaration.report.totals.count, format: 'htkk_01ntnn_xml', ...entityQuery(c) },
          { actor: actorOf(user), orgId },
        );
        return new Response(body(new TextEncoder().encode(xml)), {
          headers: {
            'content-type': 'application/xml; charset=utf-8',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), '01ntnn', declaration.report.period.period, ORG_SLUG], 'xml'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // Ledger reports of one month, quarter or year (issue #321), ?period=2026-09, 2026-Q3 or 2026. The query checks
    // the period (422 otherwise) and the roles, so the file name below only ever holds a valid period.
    app.get('/api/export/ledger.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const period = c.req.query('period') ?? '';
        const book = await runtime.query<LedgerBook>('finance.ledger.book', { period, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        const bytes = await buildLedgerWorkbook(book, orgSlug ?? '', config.BRAND_NAME);
        // The export's audit row (period and journal line count only). No row, no download.
        await runtime.execute('finance.ledger.export', { period: book.period.period, lines: book.lines, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'so-sach', book.period.period, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // The DRAFT financial statements of one month, quarter or year (issue #154), ?period= as for the ledger reports.
    // The query checks the period (422 otherwise) and the roles, so the file name below only ever holds a valid period.
    app.get('/api/export/statements.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const period = c.req.query('period') ?? '';
        const statements = await runtime.query<FinancialStatements>('finance.statements.period', { period, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        const bytes = await buildStatementsWorkbook(statements, orgSlug ?? '', config.BRAND_NAME);
        // The export's audit row (the period). No row, no download.
        await runtime.execute('finance.statements.export', { period: statements.period.period, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'bao-cao-tai-chinh', statements.period.period, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // The register of fixed assets and prepaid costs (#919), every entry with what it posted and what is left.
    app.get('/api/export/fixed-assets.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const assets = await runtime.query<FixedAsset[]>('finance.fixed_assets.list', entityQuery(c), { actor: actorOf(user), orgId });
        const bytes = await buildFixedAssetsWorkbook(assets, orgSlug ?? '', config.BRAND_NAME);
        // The export's audit row (the number of entries). No row, no download.
        await runtime.execute('finance.fixed_asset.export', { assets: assets.length, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'so-tai-san', ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // The overdue receivables by invoice (#6894), for the year-end review of doubtful debts: the list of finance.receivable.review with every invoice (not the card's first rows), in one sheet, with the reference-only caution. A read
    // that hit a bound is refused (EXPORT_TOO_LARGE) rather than given as a file that looks complete.
    app.get('/api/export/receivable-review.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const review = await runtime.query<ReceivableReview>('finance.receivable.review', { ...entityQuery(c), rows: CASH_FORECAST_DOCUMENTS_MAX }, { actor: actorOf(user), orgId });
        if (review.truncated) throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều hóa đơn hoặc khách hàng còn nợ để xuất một lần; hãy chọn một pháp nhân hoặc liên hệ kế toán');
        const bytes = await buildReceivableReviewWorkbook(review, orgSlug ?? '', config.BRAND_NAME);
        // The export's audit row (the number of invoices listed, the entity read). No row, no download.
        await runtime.execute('finance.receivable.export', { invoices: review.invoices.length, legalEntityId: review.legalEntityId }, { actor: actorOf(user), orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'no-phai-thu-qua-han', ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // The most rows one stock workbook holds (items in the report, moves in a card): the file is built in memory.
    const STOCK_EXPORT_LIMIT = 20_000;
    // The stock reports of one month (#2513), ?month=2026-09: Nhập xuất tồn and, with &itemId=<id>, the stock card of that item. The queries check the month and the roles (422 and 403
    // otherwise), so the file name only holds a valid month.
    app.get('/api/export/stock.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const month = c.req.query('month') ?? '';
        const itemId = c.req.query('itemId') || undefined;
        const warehouseId = c.req.query('warehouseId') || undefined;
        const report = await runtime.query<StockReportRow[]>('finance.stock.report', { month, ...entityQuery(c), ...(warehouseId ? { warehouseId } : {}) }, { actor, orgId });
        const card = itemId ? await runtime.query<StockCard>('finance.stock.card', { itemId, month, ...(warehouseId ? { warehouseId } : {}) }, { actor, orgId }) : null;
        // The card is of an item of the entity asked for (the audit row names that entity), and the workbook is built in memory, so a catalog or a card too large for one file is refused.
        const entity = entityQuery(c).legalEntityId;
        if (card && entity && card.item.legalEntityId !== entity) throw new DomainError('STOCK_ITEM_ENTITY_MISMATCH', 422, 'Mặt hàng và pháp nhân đã chọn không khớp nhau');
        if (report.length > STOCK_EXPORT_LIMIT || (card?.moves.length ?? 0) > STOCK_EXPORT_LIMIT) {
          throw new DomainError('EXPORT_TOO_LARGE', 422, 'Quá nhiều dòng để xuất một lần; hãy chọn một pháp nhân hoặc một mặt hàng');
        }
        let warehouse: { code: string; name: string } | null = null;
        if (warehouseId) {
          const whList = await runtime.query<{ warehouses: Array<{ id: string | null; code: string; name: string }> }>(
            'finance.stock_warehouse.list',
            { ...(entity ? { legalEntityId: entity } : report[0] ? { legalEntityId: report[0].legalEntityId } : card ? { legalEntityId: card.item.legalEntityId } : {}), includeInactive: true },
            { actor, orgId },
          );
          const found = whList.warehouses.find((w) => w.id === warehouseId);
          if (found) warehouse = { code: found.code, name: found.name };
        }
        const bytes = await buildStockWorkbook(month, report, card, orgSlug ?? '', config.BRAND_NAME, undefined, warehouse);
        // The export's audit row (the month, the number of items, whether a card is in it). No row, no download.
        await runtime.execute(
          'finance.stock.export',
          {
            month,
            items: report.length,
            card: card !== null,
            ...(entity ? { legalEntityId: entity } : card ? { legalEntityId: card.item.legalEntityId } : {}),
            ...(warehouseId ? { warehouseId } : {}),
          },
          { actor, orgId },
        );
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'nhap-xuat-ton', month, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // S1a-HKD, the sales listing of a household business (#2517), ?legalEntityId=<household>&period=2026-09 (a month, a quarter 2026-Q3 or a year). The query checks the period, the roles and that the
    // entity's profile requires S1a (422 and 403 otherwise), so the file name only holds a valid period. The audit row is recorded before the file is sent.
    app.get('/api/export/household-s1a.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const period = c.req.query('period') ?? '';
        const legalEntityId = c.req.query('legalEntityId') ?? '';
        const book = await runtime.query<HouseholdS1a>('finance.household.s1a', { legalEntityId, period }, { actor, orgId });
        const bytes = await buildS1aWorkbook(book, config.BRAND_NAME);
        // The export's audit row (the entity, the book, the period and the number of rows). No row, no download.
        await runtime.execute('finance.household.export', { legalEntityId, book: 'S1a', period, rows: book.rows.length }, { actor, orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'so-s1a-hkd', period, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // S2a-HKD, the revenue book of a household business on the percentage method (#2517 slice 2a), ?legalEntityId=<household>&period=2026-09 (a month, a quarter 2026-Q3 or a year). The query checks the period,
    // the roles and that the entity's profile requires S2a (422 and 403 otherwise), so the file name only holds a valid period. The book is given while its rows are `commentary` (the file and the screen
    // say so, and label every figure that depends on them); part of the revenue with no business line yet shows in its own column and holds the tax total back. The audit row is recorded before the file is sent.
    app.get('/api/export/household-s2a.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const period = c.req.query('period') ?? '';
        const legalEntityId = c.req.query('legalEntityId') ?? '';
        // A household with several trades picks the trade that takes the yearly threshold deduction (#3710 slice 3): &deductionTrade=services. The query checks the value.
        const deductionTrade = c.req.query('deductionTrade');
        const book = await runtime.query<HouseholdS2a>('finance.household.s2a', { legalEntityId, period, ...(deductionTrade ? { deductionTrade } : {}) }, { actor, orgId });
        const bytes = await buildS2aWorkbook(book, config.BRAND_NAME);
        await runtime.execute('finance.household.export', { legalEntityId, book: 'S2a', period, rows: book.rows.length }, { actor, orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'so-s2a-hkd', period, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // S2b-HKD, the revenue book of a household business on the income method (#2517 slice 2c), ?legalEntityId=<household>&period=2026-09 (a month, a quarter 2026-Q3 or a year). The query checks the period, the
    // roles and that the entity's profile requires S2b (422 and 403 otherwise), so the file name only holds a valid period. The book is given while its rows are `commentary` (the file and the screen label
    // every figure that depends on them); part of the revenue with no business line yet shows in its own column and holds the VAT total back. The audit row is recorded before the file is sent.
    app.get('/api/export/household-s2b.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const period = c.req.query('period') ?? '';
        const legalEntityId = c.req.query('legalEntityId') ?? '';
        const book = await runtime.query<HouseholdS2b>('finance.household.s2b', { legalEntityId, period }, { actor, orgId });
        const bytes = await buildS2bWorkbook(book, config.BRAND_NAME);
        // The file name is built before the audit row: a request that cannot be given a name (no organization slug) fails here, so no audit row is written for a file that is never sent.
        const disposition = attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'so-s2b-hkd', period, ORG_SLUG], 'xlsx');
        await runtime.execute('finance.household.export', { legalEntityId, book: 'S2b', period, rows: book.rows.length }, { actor, orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': disposition,
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // S2c-HKD, the revenue and expense detail of a household business on the income method (#2517 slice 2b), ?legalEntityId=<household>&period=2026-09 (a month, a quarter 2026-Q3 or a year). The query checks the
    // period, the roles and that the entity's profile requires S2c (422 and 403 otherwise), so the file name only holds a valid period. The book is given while its rows are `commentary` (the file and the screen
    // label the expense and income figures); an expense account with no group shows apart and leaves the income blank. The audit row is recorded before the file is sent.
    app.get('/api/export/household-s2c.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const period = c.req.query('period') ?? '';
        const legalEntityId = c.req.query('legalEntityId') ?? '';
        const book = await runtime.query<HouseholdS2c>('finance.household.s2c', { legalEntityId, period }, { actor, orgId });
        const bytes = await buildS2cWorkbook(book, config.BRAND_NAME);
        await runtime.execute('finance.household.export', { legalEntityId, book: 'S2c', period, rows: book.revenueRows.length + book.expenseRows.length }, { actor, orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'so-s2c-hkd', period, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // S2d-HKD, the goods book of a household business on the income method (#2517 slice 2d), ?legalEntityId=<household>&month=2026-09 (one month: the stock cost is a monthly average). The query checks the month, the roles
    // and that the entity's profile requires S2d (422 and 403 otherwise). The book is given while the month is open or the layout row is `commentary` (the file and the screen say so). The audit row is recorded before the file is sent.
    app.get('/api/export/household-s2d.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const month = c.req.query('month') ?? '';
        const legalEntityId = c.req.query('legalEntityId') ?? '';
        const book = await runtime.query<HouseholdS2d>('finance.household.s2d', { legalEntityId, month }, { actor, orgId });
        const bytes = await buildS2dWorkbook(book, config.BRAND_NAME);
        await runtime.execute('finance.household.export', { legalEntityId, book: 'S2d', period: month, rows: book.items.reduce((n, i) => n + i.rows.length, 0) }, { actor, orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'so-s2d-hkd', month, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // S2e-HKD, the cash and bank book of a household business on the income method (#2517 slice 2e), ?legalEntityId=<household>&period=2026-09 (a month, a quarter 2026-Q3 or a year). The query checks the period, the
    // roles and that the entity's profile requires S2e (422 and 403 otherwise). The book is given while its layout row is `commentary` (the file and the screen carry the provisional label). The audit row is recorded before the file is sent.
    app.get('/api/export/household-s2e.xlsx', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const period = c.req.query('period') ?? '';
        const legalEntityId = c.req.query('legalEntityId') ?? '';
        const book = await runtime.query<HouseholdS2e>('finance.household.s2e', { legalEntityId, period }, { actor, orgId });
        const bytes = await buildS2eWorkbook(book, config.BRAND_NAME);
        await runtime.execute('finance.household.export', { legalEntityId, book: 'S2e', period, rows: book.accounts.reduce((n, a) => n + a.rows.length, 0) }, { actor, orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'so-s2e-hkd', period, ORG_SLUG], 'xlsx'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // The body of a household return worksheet request (#5324): the typed amounts and the split by trade are the household's figures, so they travel in a JSON body and never in a URL (an access log, a browser history or a proxy
    // would keep them). The body is the input of the query as the screen sends it, without forExport, which the route sets itself; the query's own schema (strict, one per field) refuses anything else with a 422.
    const householdWorksheetBody = async (c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> => {
      const raw: unknown = await c.req.json().catch(() => null);
      // forExport is the route's own (it makes the query refuse a held worksheet), so a body that names it is refused, never trusted.
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || 'forExport' in raw) throw new DomainError('VALIDATION', 422, 'Dữ liệu không hợp lệ');
      return raw as Record<string, unknown>;
    };
    // The 01/CNKD quarterly return worksheet of a household business (#2518), POST with a JSON body { legalEntityId, year, quarter } and, for a household with several trades, split: [{ trade, revenue }] (and, from the yearly rule,
    // splitBefore: [{ trade, revenue }] and deductionTrade). The query checks the year and quarter, the roles, the profile and the split, and refuses (422) while revenue is unassigned (forExport), so the file only ever holds
    // whole figures. While a row behind the figures is still unconfirmed the file is given and every figure in it carries the provisional label (#2518). The audit row is recorded before the file is sent. A worksheet: Ludy files nothing.
    // The export slot (app.use above) is taken before bodyLimit reads the body, as on the upload routes: a member who sends a slow body holds at most their own two slots until the request times out.
    app.post('/api/export/household-cnkd.xlsx', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const input = await householdWorksheetBody(c);
        const sheetData = await runtime.query<HouseholdCnkd>('finance.household.cnkd', { ...input, forExport: true }, { actor, orgId });
        const period = sheetData.period.month !== undefined ? `${sheetData.period.year}-${String(sheetData.period.month).padStart(2, '0')}` : `${sheetData.period.year}-Q${sheetData.period.quarter}`;
        const bytes = await buildCnkdWorkbook(sheetData, config.BRAND_NAME);
        // The file name is built before the audit row is written, as for the household books above.
        const disposition = attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'to-khai-01-cnkd', period, ORG_SLUG], 'xlsx');
        await runtime.execute('finance.household.export', { legalEntityId: String(input.legalEntityId), book: '01/CNKD', period, rows: sheetData.lines.length }, { actor, orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': disposition,
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // The 02/CNKD-TNCN-QTT annual PIT finalization worksheet of a household on the income method (#5285), POST with a JSON body { legalEntityId, year } and, when the household typed them, withheld, prepaid and noPaymentRevenue
    // (whole dong, as text; an empty or fractional value is a 422). The query checks the year, the roles, the profile, the amounts and refuses (422 HOUSEHOLD_RETURN_HELD) while anything is held (forExport), so the file only ever holds
    // whole figures. While a row behind the figures is still unconfirmed the file is given and every figure that depends on it carries the provisional label. The audit row is recorded before the file is sent. A worksheet: Ludy files nothing.
    app.post('/api/export/household-qtt.xlsx', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const actor = actorOf(user);
        const input = await householdWorksheetBody(c);
        const sheetData = await runtime.query<HouseholdQtt>('finance.household.qtt', { ...input, forExport: true }, { actor, orgId });
        const year = sheetData.period.year;
        const bytes = await buildQttWorkbook(sheetData, config.BRAND_NAME);
        // The file name is built before the audit row is written, as for the household books above.
        const disposition = attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'to-khai-02-cnkd-tncn-qtt', String(year), ORG_SLUG], 'xlsx');
        await runtime.execute('finance.household.export', { legalEntityId: String(input.legalEntityId), book: '02/CNKD-TNCN-QTT', period: String(year), rows: sheetData.lines.length }, { actor, orgId });
        return new Response(body(bytes), {
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': disposition,
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // The year-end financial statements as HTKK XML (issue #920), ?year=2026: B01a-DNN, B02-DNN and F01-DNN, form 683.
    // The query checks the year (422 otherwise), the roles and the tax code, so the file name only holds a valid year.
    app.get('/api/export/statements-htkk.xml', async (c) => {
      try {
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        const yearText = c.req.query('year') ?? '';
        const year = /^\d{4}$/.test(yearText) ? Number(yearText) : Number.NaN;
        const filing = await runtime.query<StatementsFiling>('finance.statements.htkk', { year, ...entityQuery(c) }, { actor: actorOf(user), orgId });
        const xml = buildStatementsHtkkXml(filing);
        // The export's audit row (the year, the format and the warnings only). No row, no download.
        await runtime.execute(
          'finance.statements.export',
          { period: String(filing.input.year), ...entityQuery(c), format: 'htkk_bctc_xml', ...(filing.warnings.length > 0 ? { warnings: filing.warnings } : {}) },
          { actor: actorOf(user), orgId },
        );
        return new Response(body(new TextEncoder().encode(xml)), {
          headers: {
            'content-type': 'application/xml; charset=utf-8',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'bctc', String(filing.input.year), ORG_SLUG], 'xml'),
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // A fiscal year's archive package (issue #922), owners only (finance.archive.get): /verify reads every part and
    // original at its recorded version and reports what is missing or changed; /manifest is the manifest (JSON), and
    // /<sha256> one part of it. The manifest's key, version and sha256 come from the build's audit row, and a part is
    // served only when the manifest lists it under the package's own prefix, so the request names nothing but a year.
    const recordedArchive = async (c: Context<{ Variables: { user: AuthUser } }>) => {
      const user = c.get('user');
      const orgSlug = readOrgHeader(c);
      const orgId = await resolveOrg(runtime, user, orgSlug);
      const year = Number(c.req.param('year'));
      if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new DomainError('NOT_FOUND', 404, 'Không có gói lưu trữ của năm này');
      const archive = await runtime.query<RecordedArchive | null>('finance.archive.get', { year }, { actor: actorOf(user), orgId });
      if (!archive) throw new DomainError('NOT_FOUND', 404, 'Năm này chưa được đóng gói lưu trữ');
      return { orgId, orgSlug, archive };
    };
    app.get('/api/finance-archive/:year/verify', async (c) => {
      try {
        const { orgId, archive } = await recordedArchive(c);
        return c.json(await verifyYearArchive(store, orgId, archive), 200, { 'cache-control': 'private, no-store' });
      } catch (error) {
        return problem(c, error);
      }
    });
    app.get('/api/finance-archive/:year/:part', async (c) => {
      try {
        const { orgId, orgSlug, archive } = await recordedArchive(c);
        const manifest = await readYearArchiveManifest(store, archive);
        const part = c.req.param('part');
        if (part === 'manifest') {
          return c.json(manifest, 200, {
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'luu-tru', String(archive.year), ORG_SLUG, 'manifest'], 'json'),
            'cache-control': 'private, no-store',
          });
        }
        const ref = manifest.parts.find((p) => p.sha256 === part && p.key === archiveKey(orgId, archive.year, p.sha256));
        if (!ref) throw new DomainError('NOT_FOUND', 404, 'Gói lưu trữ không có phần này');
        const bytes = await readVerified(store, { key: ref.key, generation: ref.generation, sha256: ref.sha256 });
        const contentType =
          ref.kind === 'vat_xml'
            ? 'application/xml; charset=utf-8'
            : ref.kind === 'tax_brief'
              ? 'application/json; charset=utf-8'
              : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        return new Response(body(bytes), {
          headers: {
            'content-type': contentType,
            'content-disposition': `attachment; filename="${ref.name.replace(/[^A-Za-z0-9._-]/g, '-')}"`,
            'cache-control': 'private, no-store',
          },
        });
      } catch (error) {
        return problem(c, error);
      }
    });

    // Locked-month SHA-256 WORM archive manifest and tamper verification (#8733, BRIEF-2), owners only.
    const recordedPeriodArchive = async (c: Context<{ Variables: { user: AuthUser } }>) => {
      const user = c.get('user');
      const orgSlug = readOrgHeader(c);
      const orgId = await resolveOrg(runtime, user, orgSlug);
      const month = c.req.param('month') ?? '';
      if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) {
        throw new DomainError('NOT_FOUND', 404, 'Không có gói lưu trữ của kỳ này');
      }
      const archive = await runtime.query<RecordedPeriodArchive | null>(
        'finance.period_archive.get',
        { period: month, ...entityQuery(c) },
        { actor: actorOf(user), orgId },
      );
      if (!archive) throw new DomainError('NOT_FOUND', 404, 'Kỳ này chưa được đóng gói lưu trữ');
      return { orgId, orgSlug, archive };
    };
    app.get('/api/finance-archive/period/:month/manifest', async (c) => {
      try {
        const { orgSlug, archive } = await recordedPeriodArchive(c);
        const manifest = await readPeriodArchiveManifest(store, archive);
        return c.json(manifest, 200, {
          'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'luu-tru-ky', archive.period, ORG_SLUG, 'manifest'], 'json'),
          'cache-control': 'private, no-store',
        });
      } catch (error) {
        return problem(c, error);
      }
    });
    app.get('/api/finance-archive/period/:month/verify', async (c) => {
      try {
        const { orgId, archive } = await recordedPeriodArchive(c);
        return c.json(await verifyPeriodArchive(store, orgId, archive), 200, { 'cache-control': 'private, no-store' });
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // The payroll declaration exports (#2533, payroll plan 6.5): GET /api/payroll-export/<kind>.xlsx (or .json for the screen's view and print)?period=...&legalEntityId=..., kind d02lt (period 2026-09), kk (2026-Q3), qtt or certificate (2026).
  // Built only in the requesting owner's or admin's own context: the sensitive query hr.payroll.declaration.get (its audit row is committed before the sealed identity numbers, tax codes and
  // insurance numbers are opened; nothing decrypted reaches an audit fact or a log), never a worker, a stored job or a stored blob, and no email. Figures come only from approved runs. It takes a
  // slot of the export limiter, like the books' exports; a document is bounded (more people than the cap is refused, never cut short) and is built whole, then the audit row of the download is
  // written before the bytes are sent: no row, no download. The slot is held until the bytes are taken. Opening the sealed numbers needs a second factor used in the last 5 minutes (STEP_UP_REQUIRED). `private, no-store`: the file holds identity numbers and tax codes. Nothing is sent to any agency.
  if (runtime.installed('hr')) {
    app.get('/api/payroll-export/:file', async (c) => {
      // A HEAD request would run the whole audited read and build the file only to throw the body away, leaving a download row for bytes nobody got.
      if (c.req.method === 'HEAD') return c.body(null, 405, { allow: 'GET' });
      try {
        const file = c.req.param('file');
        // .xlsx is the file; .json is the same document for the screen's view and print, recorded by the same audit row (so no print leaves the server unrecorded).
        const asView = file.endsWith('.json');
        const kind = file.endsWith('.xlsx') ? file.slice(0, -'.xlsx'.length) : asView ? file.slice(0, -'.json'.length) : '';
        if (!(HR_DECLARATION_KINDS as readonly string[]).includes(kind)) throw new DomainError('NOT_FOUND', 404, 'Không có bảng kê này');
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        // Refused before a slot or an audit row: the query checks it again for every caller.
        if (!hasFreshMfa(actorOf(user))) throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thực hiện việc này');
        const release = exportSlots.tryAcquire(user.userId);
        if (!release) {
          c.header('retry-after', String(EXPORT_BUSY_RETRY_SECONDS));
          throw new DomainError('EXPORT_BUSY', 503, 'Đang có nhiều lượt xuất; hãy thử lại sau vài giây');
        }
        // The slot is held until the bytes are taken (held below); any failure before that lets it go.
        try {
          const period = c.req.query('period') ?? '';
          const legalEntityId = c.req.query('legalEntityId') || undefined;
          const query = { kind, period, ...(legalEntityId ? { legalEntityId } : {}) };
          const document = await runtime.query<HrDeclarationDocument>('hr.payroll.declaration.get', query, { actor: actorOf(user), orgId });
          const bytes = asView ? null : await buildDeclarationWorkbook(document, config.BRAND_NAME);
          const rows = document.sheets.reduce((n, sheet) => n + sheet.rows.length, 0);
          await runtime.execute('hr.payroll.declaration.export', { ...query, rows, via: asView ? 'view' : 'xlsx', months: document.used.months, ...document.used.authorizedYear === undefined ? {} : { authorizedYear: document.used.authorizedYear, authorizedPeople: document.used.authorizedPeople } }, { actor: actorOf(user), orgId });
          if (bytes === null) {
            release();
            return c.json(zHrDeclarationDocument.parse(document), 200, { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
          }
          return new Response(held(new Uint8Array(bytes), release), {
            headers: {
              'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), `bang-ke-${kind}`, period, ORG_SLUG], 'xlsx'),
              'x-content-type-options': 'nosniff',
              'cache-control': 'private, no-store',
            },
          });
        } catch (error) {
          release();
          throw error;
        }
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // The bank bulk-salary file of an approved pay run (#2532, payroll plan 6.4): GET /api/payroll-bank-file/<runId>.xlsx?bank=<a bank code of the bank list>&columns=seq,name,account,bank,amount,content (columns optional, in the
  // order wanted; or template=<id> of a saved template of the run's legal entity, #2893, which decides the columns, their headers and the remark; one file is for one bank, #2897). Ludy never initiates a payment: the file is for the accountant to upload to the bank. Built only in the requesting owner's or admin's own context by the sensitive query
  // hr.payroll.bank_file.get (its audit row is committed before the sealed account numbers are opened; nothing decrypted reaches an audit fact or a log), never a worker, a stored job or a stored blob,
  // and no email. No account number is ever in the URL or the query string: only the run, the bank's code, the template's id and the column choice are. It needs a second factor used in the last 5 minutes
  // (STEP_UP_REQUIRED), takes a slot of the export limiter like the other exports, is bounded (a run with more people than the cap, or a person with no account number, is refused, never cut short)
  // and is built whole; the audit row of the download (a count only) is written before the bytes are sent: no row, no download. The slot is held until the bytes are taken. `private, no-store`: the file
  // holds names and account numbers. Nothing is sent to any bank.
  if (runtime.installed('hr')) {
    app.get('/api/payroll-bank-file/:file', async (c) => {
      // A HEAD request would run the whole audited read and build the file only to throw the body away, leaving a download row for bytes nobody got.
      if (c.req.method === 'HEAD') return c.body(null, 405, { allow: 'GET' });
      try {
        const file = c.req.param('file');
        if (!file.endsWith('.xlsx')) throw new DomainError('NOT_FOUND', 404, 'Không có file này');
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        // Refused before a slot or an audit row: the query checks it again for every caller.
        if (!hasFreshMfa(actorOf(user))) throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thực hiện việc này');
        const columnsParam = c.req.query('columns');
        const templateParam = c.req.query('template');
        const presetParam = c.req.query('preset');
        const scopeParam = c.req.query('scope');
        const parsed = zHrBankFileQuery.safeParse({
          runId: file.slice(0, -'.xlsx'.length),
          bankName: c.req.query('bank') ?? '',
          ...(columnsParam ? { columns: columnsParam.split(',') } : {}),
          ...(templateParam ? { templateId: templateParam } : {}),
          ...(presetParam ? { preset: presetParam } : {}),
          ...(scopeParam ? { scope: scopeParam } : {}),
        });
        if (!parsed.success) throw new DomainError('BAD_REQUEST', 400, `Yêu cầu không hợp lệ: cần số hiệu bảng lương, mã ngân hàng và tùy chọn cột (${HR_BANK_FILE_COLUMNS.join(', ')}), mẫu hoặc cấu hình ngân hàng có sẵn (không dùng chung với nhau)`);
        const release = exportSlots.tryAcquire(user.userId);
        if (!release) {
          c.header('retry-after', String(EXPORT_BUSY_RETRY_SECONDS));
          throw new DomainError('EXPORT_BUSY', 503, 'Đang có nhiều lượt xuất; hãy thử lại sau vài giây');
        }
        // The slot is held until the bytes are taken (held below); any failure before that lets it go.
        try {
          const document = await runtime.query<HrBankFile>('hr.payroll.bank_file.get', parsed.data, { actor: actorOf(user), orgId });
          const bytes = await buildBankFileWorkbook(document, config.BRAND_NAME);
          await runtime.execute('hr.payroll.bank_file.export', { runId: document.runId, rows: document.rows.length, columns: document.columns.length }, { actor: actorOf(user), orgId });
          const filenameParts: readonly (string | typeof ORG_SLUG)[] = [
            brandSlug(config.BRAND_NAME),
            'chuyen-luong',
            document.month,
            document.bankCode.toLowerCase(),
            ...(document.scope === 'all_employees' ? ['lien-ngan-hang'] : []),
            ORG_SLUG,
          ];
          return new Response(held(new Uint8Array(bytes), release), {
            headers: {
              'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'content-disposition': attachmentDisposition(orgSlug, filenameParts, 'xlsx'),
              'x-content-type-options': 'nosniff',
              'cache-control': 'private, no-store',
            },
          });
        } catch (error) {
          release();
          throw error;
        }
      } catch (error) {
        return problem(c, error);
      }
    });
  }

  // The bank file of approved supplier payments (#3113 S3b-2, #3700): GET /api/supplier-payment-bank-file/payments.xlsx?ids=<payment ids, comma separated>[&reexport=1]. Ludy never initiates a payment: the file is for
  // the accountant to upload to the bank. The same rules as the salary file above: built only in the requesting owner's or admin's own context by the sensitive query finance.supplier_payment.bank_file.get (its audit row is
  // committed before the sealed holder and number are opened), a second factor used in the last 5 minutes, a slot of the export limiter, built whole, `private, no-store`, no HEAD, and no account number in the URL
  // (only payment ids). Before the bytes are sent the command finance.supplier_payment.bank_file.export writes its audit row and marks each payment (exported_at, exported_by, export_count) in one transaction: no row and no
  // marker, no download; a payment already marked is refused unless reexport=1 confirms a second file, which the row says. A refusal that belongs to one payment carries its paymentId (and, for a file handed over before, the
  // time) so the page can say which payment and why; never a holder, a number or an amount.
  if (runtime.installed('finance')) {
    app.get('/api/supplier-payment-bank-file/:file', async (c) => {
      if (c.req.method === 'HEAD') return c.body(null, 405, { allow: 'GET' });
      try {
        if (c.req.param('file') !== 'payments.xlsx') throw new DomainError('NOT_FOUND', 404, 'Không có file này');
        const user = c.get('user');
        const orgSlug = readOrgHeader(c);
        const orgId = await resolveOrg(runtime, user, orgSlug);
        if (!hasFreshMfa(actorOf(user))) throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thực hiện việc này');
        const reexport = c.req.query('reexport') === '1';
        const parsed = zSupplierPaymentBankFileQuery.safeParse({ paymentIds: (c.req.query('ids') ?? '').split(',').filter((id) => id !== ''), ...(reexport ? { reexport: true } : {}) });
        if (!parsed.success) throw new DomainError('BAD_REQUEST', 400, 'Yêu cầu không hợp lệ: cần danh sách số hiệu khoản chi (ids), tối đa 200');
        const release = exportSlots.tryAcquire(user.userId);
        if (!release) {
          c.header('retry-after', String(EXPORT_BUSY_RETRY_SECONDS));
          throw new DomainError('EXPORT_BUSY', 503, 'Đang có nhiều lượt xuất; hãy thử lại sau vài giây');
        }
        try {
          const document = await runtime.query<SupplierPaymentBankFile>('finance.supplier_payment.bank_file.get', parsed.data, { actor: actorOf(user), orgId });
          const bytes = await buildSupplierPaymentBankFileWorkbook(document, config.BRAND_NAME);
          await runtime.execute(
            'finance.supplier_payment.bank_file.export',
            { paymentIds: parsed.data.paymentIds, rows: document.rows.length, currency: document.currency, ...(reexport ? { reexport: true } : {}) },
            { actor: actorOf(user), orgId },
          );
          return new Response(held(new Uint8Array(bytes), release), {
            headers: {
              'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), 'chuyen-khoan-ncc', document.currency.toLowerCase(), ORG_SLUG], 'xlsx'),
              'x-content-type-options': 'nosniff',
              'cache-control': 'private, no-store',
            },
          });
        } catch (error) {
          release();
          throw error;
        }
      } catch (error) {
        if (error instanceof DomainError && typeof error.details?.paymentId === 'string') {
          const at = error.details.exportedAt;
          return c.json({ code: error.code, message: error.message, paymentId: error.details.paymentId, ...(typeof at === 'string' ? { exportedAt: at } : {}) }, error.status);
        }
        return problem(c, error);
      }
    });
  }

  // The org export (issue #38, streamed since #212), owners only: GET /api/org-export/manifest (JSON) or
  // /api/org-export/<table> (NDJSON, one row per line), from the newest export kernel.org.export.get reports. Every key,
  // version and sha256 comes from that export's audit row, never from the request; each blob is read at its recorded
  // version, checked against its sha256 and opened with the export key. A table streams chunk by chunk, so the kernel
  // holds one chunk at a time.
  const sealer = exportSealer(config);
  app.get('/api/org-export/:part', async (c) => {
    try {
      const user = c.get('user');
      const orgSlug = readOrgHeader(c);
      const orgId = await resolveOrg(runtime, user, orgSlug);
      const part = c.req.param('part');
      // The tables of the owner-run path (#2676, payroll people and pay runs) are read live by the owner's own session, never by the export job: a
      // sensitive stream, audited before it reads (it names the table), served only while the org is closing, which carries the fresh second factor
      // of kernel.org.offboard. The sealed identity and account numbers are not in it. The response streams, under a slot of the export limiter.
      if (Object.hasOwn(OWNER_RUN_EXPORT_TABLES, part)) {
        // A HEAD request would run the whole audited read and throw the body away.
        if (c.req.method === 'HEAD') return c.body(null, 405, { allow: 'GET' });
        const table = part as OwnerRunExportTable;
        const state = await runtime.query<OrgExportView>('kernel.org.export.get', {}, { actor: actorOf(user), orgId });
        if (state.status !== 'offboarding') throw new DomainError(ORG_NOT_OFFBOARDING, 409, 'Chỉ tải được các tệp này khi tổ chức đang được đóng');
        const release = exportSlots.tryAcquire(user.userId);
        if (!release) {
          c.header('retry-after', String(EXPORT_BUSY_RETRY_SECONDS));
          throw new DomainError('EXPORT_BUSY', 503, 'Đang có nhiều lượt xuất dữ liệu; hãy thử lại sau vài giây');
        }
        // streamedBody lets go of the slot on every path (the query settling, a pre-aborted request), so no catch releases it here.
        const body = await streamedBody((sink) => runtime.stream('kernel.org.export.people', { table }, { actor: actorOf(user), orgId }, sink), release, c.req.raw.signal);
        return new Response(body, {
          headers: {
            'content-type': 'application/x-ndjson; charset=utf-8',
            'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), ORG_SLUG, part], 'ndjson'),
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, no-store',
          },
        });
      }
      const view = await runtime.query<OrgExportView>('kernel.org.export.get', {}, { actor: actorOf(user), orgId });
      const exported = view.export;
      const missing = () => new DomainError('NOT_FOUND', 404, 'Chưa có bản xuất dữ liệu này');
      if (!exported) throw missing();
      if (exported.expired) throw new DomainError('EXPORT_EXPIRED', 404, 'Bản xuất dữ liệu đã hết hạn; hãy yêu cầu xuất lại');
      const read = async (ref: { key: string; generation: string; sha256: string }, aad: Buffer) => {
        // Under this org's export prefix whatever wrote the audit row (kernel.org.export.record checks it too).
        if (!ref.key.startsWith(`export/${orgId}/`)) throw missing();
        return sealer.open(await readVerified(store, ref), aad, exported.encryption);
      };
      const headers = (type: string, extension: string, length: number) => ({
        'content-type': type,
        'content-length': String(length),
        'content-disposition': attachmentDisposition(orgSlug, [brandSlug(config.BRAND_NAME), ORG_SLUG, part], extension),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
      });
      if (part === 'manifest') {
        const ref = { key: exported.manifestKey, generation: exported.manifestGeneration, sha256: exported.manifestSha256 };
        const bytes = await read(ref, exportAad(orgId, 'manifest'));
        return new Response(body(bytes), { headers: headers('application/json; charset=utf-8', 'json', bytes.byteLength) });
      }
      const chunks = exported.parts.filter((p) => p.table === part).sort((a, b) => a.chunk - b.chunk);
      if (chunks.length === 0) throw missing();
      const readChunk = (p: (typeof chunks)[number]) => read(p, exportAad(orgId, { table: p.table, chunk: p.chunk }));
      // The first chunk is read before the response starts, so a missing or altered blob answers with an error status.
      const first = await readChunk(chunks[0] as (typeof chunks)[number]);
      let next = 1;
      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(first);
          },
          async pull(controller) {
            const chunk = chunks[next++];
            if (!chunk) return controller.close();
            try {
              controller.enqueue(await readChunk(chunk));
            } catch (error) {
              // The status is already sent; the client sees a cut download (content-length tells it so).
              console.error(`[org-export] download of ${part} chunk ${chunk.chunk} failed`, error);
              controller.error(error);
            }
          },
        },
        { highWaterMark: 0 },
      );
      const length = chunks.reduce((n, p) => n + p.bytes, 0);
      return new Response(stream, { headers: headers('application/x-ndjson; charset=utf-8', 'ndjson', length) });
    } catch (error) {
      return problem(c, error);
    }
  });

  app.all('/api/*', (c) => c.json({ code: 'NOT_FOUND' }, 404));

  // The SPA, served on the same origin.
  if (existsSync(config.WEB_DIST)) {
    const root = relative(process.cwd(), config.WEB_DIST) || '.';
    // The install manifest names the app after the deployment's brand (#1691), read and rendered once like index.html.
    // On the static files' own route, so it stays one of the SPA's public files; revalidated on every fetch, so a
    // renamed deployment is installed under its new name. Without the file, or with one that is not JSON, the static
    // route answers as before.
    const manifestPath = join(config.WEB_DIST, ...WEB_MANIFEST_PATH.split('/').filter(Boolean));
    let manifest: string | null = null;
    app.use('/assets/*', async (c, next) => {
      if (c.req.path !== WEB_MANIFEST_PATH || (c.req.method !== 'GET' && c.req.method !== 'HEAD')) return next();
      if (manifest === null) {
        const source = await readFile(manifestPath, 'utf8').catch(() => null);
        if (source === null) return next();
        try {
          manifest = brandedManifest(source, config.BRAND_NAME);
        } catch {
          return next();
        }
      }
      return c.body(manifest, 200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    });
    const serveAssets = serveStatic({ root });
    // Serve content-hashed build outputs under /assets/h/ with a one-year immutable cache header on 200 responses
    // only (#12173). Fixed-name /assets/* files stay revalidated, and missing /assets/* files return 404 instead of
    // falling through to the SPA index.html shell (never caching a 404 or error with immutable).
    app.use('/assets/*', async (c, next) => {
      let fellThrough = false;
      const response = await serveAssets(c, async () => {
        fellThrough = true;
      });
      if (fellThrough || !response) {
        if (c.req.method === 'GET' || c.req.method === 'HEAD') {
          return c.notFound();
        }
        return next();
      }
      if (c.req.path.startsWith('/assets/h/') && response.status === 200) {
        const headers = new Headers(response.headers);
        headers.set('cache-control', 'public, max-age=31536000, immutable');
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    });
    app.use('/favicon.svg', serveStatic({ root }));
    const indexPath = join(config.WEB_DIST, 'index.html');
    const authOriginUrl = publicAuthUrl(config);
    const directOrigin = store.direct ? directTransferOrigin(config) : null;
    const hostedOrigin = hostedLoginTokenOrigin(config);
    const previewOrigin = config.USER_CONTENT_URL ? new URL(config.USER_CONTENT_URL).origin : "'self'";
    const csp = contentSecurityPolicy(authOriginUrl, directOrigin, Boolean(config.TURNSTILE_SITE_KEY), null, hostedOrigin, null, googlePickerOn, previewOrigin);
    const signCsp = contentSecurityPolicy(authOriginUrl, directOrigin, false, null, hostedOrigin);
    let indexHtml: string | null = null;
    app.get('*', async (c) => {
      const isSignPage =
        c.req.path === SIGN_PAGE_PATH ||
        c.req.path.startsWith(`${SIGN_PAGE_PATH}/`) ||
        c.req.path === SIGN_DIRECT_PAGE_PATH ||
        c.req.path.startsWith(`${SIGN_DIRECT_PAGE_PATH}/`) ||
        c.req.path.startsWith(`${SIGN_PUBLIC_HUB_PAGE_PREFIX}/`);
      const isInterviewBookingPage =
        c.req.path === HR_INTERVIEW_BOOKING_PAGE_PATH ||
        c.req.path.startsWith(`${HR_INTERVIEW_BOOKING_PAGE_PATH}/`);
      const isCareersPage =
        c.req.path === CAREERS_PAGE_PREFIX ||
        c.req.path.startsWith(`${CAREERS_PAGE_PREFIX}/`) ||
        isInterviewBookingPage;
      const isPortalPage =
        c.req.path === PROJECT_PORTAL_PAGE_PREFIX ||
        c.req.path.startsWith(`${PROJECT_PORTAL_PAGE_PREFIX}/`);
      const isPublicIntakePage =
        c.req.path === PROJECT_INTAKE_PAGE_PREFIX ||
        c.req.path.startsWith(`${PROJECT_INTAKE_PAGE_PREFIX}/`);
      const isPublicNotePage =
        c.req.path === NOTE_SHARE_PAGE_PREFIX ||
        c.req.path.startsWith(`${NOTE_SHARE_PAGE_PREFIX}/`);
      const isPublicWikiPage =
        c.req.path === NOTEBOOK_SHARE_PAGE_PREFIX ||
        c.req.path.startsWith(`${NOTEBOOK_SHARE_PAGE_PREFIX}/`);
      const isPublicReviewPage =
        c.req.path === '/-/review' ||
        c.req.path.startsWith('/-/review/');
      const roadmapRoute = matchPublicRoadmapPagePath(c.req.path);
      if (roadmapRoute && roadmapRoute.boardSlug === ROADMAP_DEFAULT_BOARD_SENTINEL) {
        const defaultBoard = runtime.installed('projects')
          ? await resolveDefaultPublicRoadmapBoard(runtime, roadmapBilling, roadmapRoute.orgSlug)
          : null;
        const wantsEmbed = c.req.query('embed') === '1';
        const frameAncestors = wantsEmbed && defaultBoard && defaultBoard.origins.length > 0 ? defaultBoard.origins : null;
        const redirectCsp = contentSecurityPolicy(authOriginUrl, directOrigin, false, null, hostedOrigin, frameAncestors);
        c.header('content-security-policy', redirectCsp);
        c.header('referrer-policy', 'no-referrer');
        c.header('cache-control', 'no-store');
        c.header('x-content-type-options', 'nosniff');
        if (!defaultBoard) {
          c.header('x-robots-tag', 'noindex, nofollow');
          return c.text('Not Found', 404);
        }
        const search = new URL(c.req.url).search;
        return c.redirect(
          `${ROADMAP_PAGE_PREFIX}/${encodeURIComponent(roadmapRoute.orgSlug)}/${encodeURIComponent(defaultBoard.boardSlug)}${search}`,
          302,
        );
      }
      const helpCenterRoute = matchPublicHelpCenterPagePath(c.req.path);
      let pageCsp = isSignPage || isCareersPage || isPortalPage || isPublicIntakePage || isPublicNotePage || isPublicWikiPage ? signCsp : csp;
      if (c.req.path === SIGN_PAGE_PATH && c.req.query('embed') === '1') {
        const frameAncestors = await resolveSignEmbedFrameAncestors(runtime, roadmapBilling, c.req.query('org'));
        if (frameAncestors && frameAncestors.length > 0) {
          pageCsp = contentSecurityPolicy(authOriginUrl, directOrigin, false, null, hostedOrigin, frameAncestors);
        }
      } else if (roadmapRoute) {
        const frameAncestors =
          c.req.query('embed') === '1'
            ? await resolveRoadmapEmbedFrameAncestors(runtime, roadmapBilling, roadmapRoute.orgSlug, roadmapRoute.boardSlug)
            : null;
        pageCsp = contentSecurityPolicy(authOriginUrl, directOrigin, false, null, hostedOrigin, frameAncestors);
      } else if (helpCenterRoute && c.req.query('embed') === '1') {
        const frameAncestors = await resolveHelpCenterEmbedFrameAncestors(runtime, helpCenterRoute.orgSlug);
        pageCsp = contentSecurityPolicy(authOriginUrl, directOrigin, false, null, hostedOrigin, frameAncestors);
      }
      c.header('content-security-policy', pageCsp);
      if (isSignPage || isCareersPage || roadmapRoute || helpCenterRoute || isPortalPage || isPublicIntakePage || isPublicNotePage || isPublicWikiPage || isPublicReviewPage) {
        c.header('referrer-policy', 'no-referrer');
        c.header('cache-control', 'no-store');
        c.header('x-content-type-options', 'nosniff');
      }
      if (isPortalPage || isPublicIntakePage || isPublicNotePage || isPublicWikiPage || isInterviewBookingPage || isPublicReviewPage || (helpCenterRoute && c.req.query('embed') === '1')) {
        c.header('x-robots-tag', 'noindex, nofollow');
      }
      indexHtml ??= await readFile(indexPath, 'utf8');
      return c.html(indexHtml);
    });
  } else {
    app.get('/', (c) => c.text('Ludy API is running. Build apps/app to serve the web UI from this port.'));
  }
  return app;
}
