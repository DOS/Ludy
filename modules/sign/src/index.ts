// SPDX-License-Identifier: AGPL-3.0-only
// Public entrypoint of @ludy/mod-sign (#3323).
import { signCounterpartyLineageQueries } from './counterparty-lineage.ts';
import { signCounterpartyMstLookupQueries } from './counterparty-mst-lookup.ts';
import { signQueries as baseSignQueries } from './queries.ts';
import { signScheduledSendFlowQueries } from './scheduled-send-flow.ts';
import { signSealCertFlowQueries } from './seal-cert-flow.ts';
import type { SignQueryList } from './shared.ts';
import { signSignerProgressQueries } from './signer-progress.ts';
import { signVyOpsDispatchQueries } from './vy-ops-dispatch.ts';

export const signQueries: SignQueryList = [
  ...baseSignQueries,
  ...signCounterpartyLineageQueries,
  ...signCounterpartyMstLookupQueries,
  ...signSignerProgressQueries,
  ...signVyOpsDispatchQueries,
  ...signSealCertFlowQueries,
  ...signScheduledSendFlowQueries,
];

export {
  DEFAULT_OTP_RETENTION_HOURS,
  DEFAULT_RETENTION_DAYS,
  buildSignCommands,
  signCommands,
  type IssuedSigningLink,
  type SignBillingOptions,
} from './commands.ts';
export {
  assertAllowedFlowSourceKind,
  buildDeterministicSignFlowDraftPayload,
  sanitizeRenewalBrief,
  signFlowDraftCommands,
} from './flow-draft.ts';
export {
  signVyOpsDispatchCommands,
  signVyOpsDispatchQueries,
} from './vy-ops-dispatch.ts';
export { parseFieldCondition, parseFieldFormula } from './shared.ts';
export {
  SIGN_EVENT_TYPES,
  appendSigningEvent,
  canonicalJson,
  computeSigningEventHash,
  parseEventPayload,
  sha256Hex,
  verifyEventChain,
  type AppendSigningEventInput,
  type AppendedSigningEvent,
  type SignEventType,
  type SigningEventChainRow,
  type SigningEventHashInput,
  type VerifyEventChainResult,
} from './events.ts';
export {
  SIGN_MESSAGING_EXCLUDED_SOURCE_KINDS,
  SIGN_MESSAGING_SMS_QUEUED_EVENT,
  SIGN_MESSAGING_ZNS_QUEUED_EVENT,
  signMessagingCommands,
  signMessagingMonthKey,
  signMessagingQueries,
  type SignMessagingDeliveryReadResult,
} from './messaging.ts';
export {
  SIGN_SEAL_EXPIRY_WARNING_DAYS,
  buildDeterministicSealExplanation,
  classifySealCertExpiry,
  signSealConfigCommands,
  signSealConfigQueries,
  type SignSealConfigSystemRecord,
} from './seal-config.ts';
export {
  SEAL_CERT_EXPIRY_BUCKET_KEYS,
  classifySealCertExpiryBucket,
  compactSealCertExpiryRunKey,
  signSealCertFlowQueries,
  type FlowSealCertExpiringCandidate,
  type SealCertExpiryBucketKey,
} from './seal-cert-flow.ts';
export {
  ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST,
  SCHEDULED_SEND_MISSED_BUCKET_KEYS,
  classifyScheduledSendMissedBucket,
  compactScheduledSendMissedRunKey,
  isScheduledSendConfidentialEnvelopeRow,
  signScheduledSendFlowQueries,
  type FlowScheduledSendMissedCandidate,
  type FlowScheduledSendMissedEntry,
  type ScheduledSendMissedBucketKey,
} from './scheduled-send-flow.ts';
export {
  normalizeCatalogBaseUrl,
  renderExternalCatalogTemplatePdf,
  signTemplateCatalogCommands,
  signTemplateCatalogQueries,
  type ExternalCatalogPreplacedField,
  type RenderedExternalCatalogPdf,
  type SignTemplateCatalogFetchSourceRecord,
} from './template-catalog.ts';
export { signManifest } from './manifest.ts';
export {
  applyEnvelopeVisibilityFilter,
  assertCanAccessEnvelopeRow,
  assertCanCreateEnvelopeForSource,
  canAccessEnvelopeRow,
  isHrPrivilegedRole,
  type HrEnvelopeVisibilityCtx,
  type HrEnvelopeVisibilityRow,
} from './hr-visibility.ts';
export {
  applyMeetingMinutesVisibilityFilter,
  assertCanAccessMeetingMinutesEnvelopeRow,
  assertCanCreateMeetingMinutesEnvelope,
  canAccessMeetingMinutesEnvelopeRow,
  type MeetingEnvelopeVisibilityCtx,
  type MeetingEnvelopeVisibilityRow,
} from './meeting-visibility.ts';
export {
  crc32 as pngCrc32,
  expectedPngIdatByteLength,
  validPngColorAndDepth,
  validatePngBase64,
  validatePngScanlines,
  validateSignaturePngBase64,
  type PngValidationOptions,
  type ValidatedSignaturePng,
} from './png.ts';
export { signDirectPublicCommands } from './direct-public.ts';
export {
  cleanUserAgent as sanitizeSignUserAgent,
  normalizePageDimensions as normalizeSignPageDimensions,
} from './public-commands.ts';
export {
  signAcceptanceQueries,
  type SignAcceptanceAiStatus,
  type SignAcceptanceCompletedRecentItem,
  type SignAcceptanceSource,
  type SignAcceptanceSourceTask,
} from './acceptance.ts';
export { parseSharedSummary, sanitizeSharedSummaryForWrite } from './shared.ts';
export {
  signEnvelopeDocumentCommands,
  signEnvelopeDocumentQueries,
  type SignPacketConsistencySource,
} from './envelope-documents.ts';
export {
  type SignDiffSourceResult,
  type SignFollowupAiSourceResult,
  type SignInspectJobData,
  type SignInspectJobDocumentData,
  type SignSealJobData,
  type SignSealJobDocument,
} from './queries.ts';
export {
  buildCounterpartyLineage,
  foldCounterpartySearchText,
  normalizeCounterpartyNameKey,
  resolveEnvelopeCounterparty,
  signCounterpartyLineageQueries,
  type BuildCounterpartyLineageInput,
  type CounterpartyLineageEnvelopeInput,
  type CounterpartyLineageObligationInput,
  type CounterpartyLineageSignerInput,
} from './counterparty-lineage.ts';
export {
  classifyVietnamTaxStatus,
  normalizeSignCounterpartyMst,
  signCounterpartyMstLookup,
  signCounterpartyMstLookupQueries,
} from './counterparty-mst-lookup.ts';
export { signSignalQueries } from './signals.ts';
export { signPartyBriefQueries } from './party-brief-summary.ts';
export {
  classifySignDiffChangeTags,
  computeInlineWordDiff,
  computeSignVersionDiff,
  splitPageIntoClauses,
  type SignDiffPageText,
} from './version-diff.ts';
export { computeSignQuoteTable } from './quote-table.ts';
export {
  FOLLOWUP_CONTRACT_TEMPLATES,
  STARTER_CONTRACT_TEMPLATES,
  STARTER_TEMPLATE_CATALOG,
  addMonthsToIsoDate,
  buildA4PageDimensions,
  buildDefaultFollowupClauses,
  buildDefaultStarterIntakeSchema,
  buildDeterministicStarterVariables,
  buildFollowupContractFilename,
  buildFollowupContractTitle,
  buildStarterContractClauses,
  buildStarterContractFilename,
  buildStarterContractTitle,
  buildStarterDraftVariablesFromConfig,
  filterVisibleStarterIntakeValues,
  formatContractDecimalAmount,
  isDynamicReflowStarterKind,
  neutralizeContractInputText,
  parseStrictStarterDecimal,
  relationshipToFollowupTemplateKind,
  renderFollowupContractPdf,
  renderStarterContractPdf,
  type DeterministicStarterVariablesInput,
  type FollowupContractClauseInput,
  type FollowupContractParty,
  type FollowupContractPdfInput,
  type FollowupTemplateMeta,
  type RenderedStarterContractPdf,
  type StarterCrmContactContext,
  type StarterPreplacedField,
  type StarterTemplateMeta,
} from './contract-drafter.ts';
export {
  assertSignCaProviderAllowed,
  isSignCaBrokerAvailable,
  isSignLiveCaEnabled,
  setSignCaBrokerAvailable,
  setSignLiveCaEnabled,
  signCaCommands,
  signCaQueries,
  type SealedCaConnectionSecret,
  type SignCaJobBeginResult,
  type SignCaJobRecordResult,
} from './ca.ts';
export {
  signProfileCommands,
  signProfileQueries,
} from './profiles.ts';
export {
  buildVaultPortfolioSummary,
  foldVaultSearchText,
  parseSignVaultQuery,
  scoreSignVaultCandidates,
  signVaultQueries,
  vaultPortfolioSummary,
  vaultSearch,
  type ParsedVaultQuery,
  type PortfolioAggregationInputs,
  type SignVaultCandidateInput,
  type SignVaultKycFindingInput,
  type SignVaultPageTextInput,
  type SignVaultPlaybookFindingInput,
} from './vault.ts';
export {
  VN_SME_STARTER_TEMPLATES,
  computeVnSmeStarterLayout,
  getVnSmeStarterTemplate,
  inspectVnSmeStarterBlanks,
  listVnSmeStarterTemplates,
  neutralizeStarterText,
  renderVnSmeStarterPdf,
  type RenderedVnSmeStarterPdf,
  type VnSmeStarterBlankCheck,
  type VnSmeStarterClause,
  type VnSmeStarterDefinition,
  type VnSmeStarterLayoutResult,
  type VnSmeStarterPreplacedField,
  type VnSmeStarterRole,
} from './starter-templates.ts';
export {
  buildGenericReusableRoleLabel,
  signTemplateCommands,
  signTemplateQueries,
  type SignTemplateInspectJobData,
} from './templates.ts';
export {
  signInPersonCommands,
  signInPersonQueries,
} from './in-person.ts';
export {
  OBLIGATION_DUE_SOON_DAYS,
  RENEWAL_NOTICE_ALERT_WINDOW_DAYS,
  addDaysIso,
  dayEpochDays,
  parseContractValueDecimal,
  resolveSealedContractValueFromFields,
  signObligationCommands,
  signObligationQueries,
  signObligationsTodayItemsOf,
  summarizeObligationUrgency,
  validateIsoCalendarDate,
  type SignObligationSource,
  type SignObligationTodayRow,
} from './obligations.ts';
export {
  clampAiBox,
  sanitizeSignAiProposals,
  signAiCommands,
  signAiQueries,
  signerRoleKeyOf,
  type SanitizedAiAnalysisInput,
  type SignAiAnalysisRecord,
  type SignAiClauseSeverity,
  type SignAiDeclaredSigner,
  type SignAiExtractedPage,
  type SignAiProposedField,
  type SignAiRiskClause,
  type SignAiSource,
  type SignLogicSuggestSource,
  type SignPostSealSource,
  type SignTemplateAiSource,
} from './ai.ts';
export {
  SIGN_COMPLETED_MAIL_SOURCE,
  SIGN_COMPLETED_MAIL_TEMPLATE,
  SIGN_CORRECT_INVITE_MAIL_SOURCE,
  SIGN_DELEGATED_MAIL_TEMPLATE,
  SIGN_DELEGATE_MAIL_SOURCE,
  SIGN_DIRECT_OTP_MAIL_SOURCE,
  SIGN_DIRECT_OTP_MAIL_TEMPLATE,
  SIGN_INVITE_MAIL_SOURCE,
  SIGN_INVITE_MAIL_TEMPLATE,
  SIGN_OTP_MAIL_SOURCE,
  SIGN_OTP_MAIL_TEMPLATE,
  SIGN_PRE_EXPIRY_REMIND_MAIL_SOURCE,
  SIGN_CADENCE_REMIND_MAIL_SOURCE,
  SIGN_INSTALLMENT_REMIND_MAIL_TEMPLATE,
  SIGN_INSTALLMENT_REMIND_SWEEP_MAIL_SOURCE,
  SIGN_INSTALLMENT_SEND_REMINDER_MAIL_SOURCE,
  SIGN_REMIND_MAIL_SOURCE,
  SIGN_REMIND_MAIL_TEMPLATE,
  renderSignCompletedMail,
  renderSignDelegatedMail,
  renderSignDirectOtpMail,
  renderSignInstallmentRemindMail,
  renderSignInviteMail,
  renderSignOtpMail,
  zSignCompletedMailPayload,
  zSignDelegatedMailPayload,
  zSignDirectOtpMailPayload,
  zSignInstallmentRemindMailPayload,
  zSignInviteMailPayload,
  zSignOtpMailPayload,
  type RenderedSignMail,
} from './sign-mail.ts';
export {
  buildAuditCertificateAnchorLines,
  buildCanonicalCertificateArtifact,
  buildPdfSealCertificate,
  buildPdfSealFields,
  buildPdfSealInputBytes,
  buildPdfSealSigners,
  buildSignVerifyUrl,
  generateCertificateCode,
  generateRawSigningToken,
  deriveSignPasscodeKey,
  hashSignPasscode,
  hashSigningToken,
  maskEmail,
  type CanonicalCertificateAnchorReceipt,
  type CanonicalCertificateArtifactInput,
  type CanonicalCertificateEvent,
  type SignFieldForSeal,
  type SignSignerForSeal,
} from './sealing.ts';
export {
  SIGN_ACTIVE_VIEW_GRACE_MINUTES,
  SIGN_CADENCE_COOLDOWN_HOURS,
  SIGN_PRE_EXPIRY_REMIND_HOURS,
  SIGN_STALLED_AFTER_REMINDER_HOURS,
  SIGN_TODAY_DECLINED_DAYS,
  SIGN_TODAY_EXPIRING_HOURS,
  selectCadenceEligibleSigners,
  selectPreExpiryEligibleSigners,
  signTodayItemsOf,
  type SignCadenceSignerCandidate,
  type SignCadenceSweepResult,
  type SignPreExpirySignerCandidate,
  type SignPreExpirySweepResult,
  type SignTodayEnvelopeRow,
} from './today-and-reminders.ts';
export {
  WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  enqueueSignWebhookEvent,
  isSignWebhookBrokerAvailable,
  setSignWebhookBrokerAvailable,
  signWebhookCommands,
  signWebhookQueries,
} from './webhooks.ts';
export { signAnchorCommands } from './anchor.ts';
export {
  DEFAULT_VIETNAM_SME_PLAYBOOK_RULES,
  SIGN_MAX_PLAYBOOK_RULES,
  computePlaybookCheckRevision,
  computePlaybookRuleRevision,
  defaultSlotForRuleId,
  deterministicPlaybookRuleId,
  evaluatePlaybookDeterministically,
  signPlaybookCommands,
  signPlaybookQueries,
  zPlaybookRecordCheckInput,
  type DefaultPlaybookRuleSlot,
  type DefaultVietnamSmePlaybookRuleSpec,
  type SignPlaybookExtractedPage,
  type SignPlaybookRuleEffective,
  type SignPlaybookSource,
  type SignPlaybookSourceRule,
} from './playbook.ts';
export {
  detectKycDocumentKind,
  evaluateDeterministicKycAttachment,
  extractContractKycExpectations,
  extractVietnamNationalIds,
  extractVietnamTaxCodes,
  isConfidentialAiExcludedSourceKind,
  maskIdNumberLast4,
  normalizeFoldedVi,
  signKycCommands,
  signKycProposeAi,
  signKycQueries,
  signKycSource,
  type ContractKycExpectations,
  type DeterministicKycEvalInput,
  type DeterministicKycEvalResult,
  type SignKycInspectJobData,
  type SignKycSource,
} from './kyc.ts';
export {
  SIGN_KYC_PDF_MAX_PNG_PIXELS,
  buildWatermarkedKycAuditPdf,
  decodePngToRgb,
  formatKycWatermarkText,
  formatWatermarkDate,
  normalizeKycContractRef,
  parseJpegHeader,
  type WatermarkedKycAttachmentInput,
  type WatermarkedKycAuditPdfInput,
} from './audit-watermark.ts';
export {
  SIGN_DOCX_MAX_BYTES,
  pdfFilenameFromDocx,
  signDocxBlobKey,
  signDocxConvertCommands,
  signDocxConvertQueries,
  zSignDocxConvertCompleteInput,
  zSignDocxConvertPendingInput,
  zSignDocxConvertRequestInput,
  zSignDocxConvertStatusInput,
  type SignDocxConvertPendingJob,
  type SignDocxConvertStatus,
} from './docx-convert.ts';
export {
  signDriveImportBlobKey,
  signDriveImportCommands,
  signDriveImportQueries,
  zSignDriveImportCompleteInput,
  zSignDriveImportRequestInput,
  zSignDriveImportStatusQueryInput,
  type SignDriveImportStatus,
} from './drive-import.ts';
export {
  signApiKeyCommands,
  signApiKeyQueries,
} from './api-keys.ts';
export {
  signMcpQueries,
  type McpSignConfirmedObligation,
  type McpSignConfirmedObligationItem,
  type McpSignEnvelopeDetail,
  type McpSignEnvelopeRow,
  type McpSignEnvelopesResult,
  type McpSignMaskedSigner,
  type McpSignRenewalRow,
  type McpSignRenewalsResult,
  type McpSignSignerCounts,
  type McpSignTemplateRow,
  type McpSignTemplatesResult,
} from './mcp.ts';
export {
  buildVietQrEmvcoPayload,
  computeEmvcoCrc16,
  formatDepositProfile,
  formatEnvelopeDeposit,
  freezeEnvelopeDepositSnapshot,
  parseDepositAmountDecimal,
  signDepositCommands,
  signDepositQueries,
  trimDepositDecimalString,
  type SignDepositMatchCandidate,
} from './deposit.ts';
export {
  buildInstallmentPresetItems,
  formatInstallmentRow,
  generateUniqueInstallmentMemoToken,
  signInstallmentCommands,
  signInstallmentQueries,
  type SignInstallmentExtractSource,
  type SignInstallmentReminderDraftSource,
} from './installments.ts';
export {
  buildDossierZipWithManifest,
  sanitizeZipSegment,
  type DossierZipEntryInput,
} from './dossier-zip.ts';
export {
  buildAuditDossierCsv,
  buildAuditDossierReadme,
  buildAuditReadinessJson,
  type SignDossierDataResult,
} from './dossier.ts';
export type { SignCommentDraftSource } from './comments.ts';
export {
  signChangeRequestCommands,
  signChangeRequestQueries,
  type SignChangeRequestSummarySource,
} from './change-requests.ts';
export {
  inferDeterministicContractDirection,
  signPostSealCommands,
  signPostSealQueries,
} from './post-seal.ts';
export {
  mapClosedBulkErrorCode,
  signBulkCommands,
  signBulkQueries,
} from './bulk-send.ts';
export {
  SIGN_NOTIFYING_EVENTS,
  signNotificationCommands,
} from './notifications.ts';
export {
  signApprovalCommands,
  signApprovalQueries,
  type SignApprovalBriefSource,
} from './approval.ts';
export {
  checkSignBrandLogoDataUrl,
  normalizeSignBrandAccent,
  normalizeSignBrandText,
  readSignMailBranding,
  signBrandContrastOnWhite,
  signBrandingCommands,
  signBrandingQueries,
  type SignBrandLogoCheck,
  type SignBrandLogoType,
  type SignMailBranding,
} from './branding.ts';
export {
  computeRecipientInitials,
  normalizeSignFolderName,
  signFolderCommands,
  signFolderQueries,
} from './folders.ts';
export {
  DEFAULT_VIETNAM_SME_CLAUSE_SNIPPETS,
  normalizeClauseSnippetBody,
  normalizeClauseSnippetTitle,
  signClauseSnippetCommands,
  signClauseSnippetQueries,
} from './clause-snippets.ts';
export {
  DEFAULT_SIGN_REMINDER_SETTINGS,
  envelopeCadenceColumnsOf,
  normalizeSignReminderText,
  readOrgReminderDefaults,
  resolveDefaultEnvelopeExpiry,
  signReminderCommands,
  signReminderQueries,
  type EnvelopeReminderCadenceDefaults,
  type OrgReminderDefaults,
} from './reminders.ts';
export {
  SIGN_SCHEDULED_SEND_FAILED_KIND,
  computeEnvelopeScheduledSendHash,
  hashScheduledSendContent,
  isScheduleMissed,
  legacyV1ScheduleRemindersUntouched,
  resolveScheduledSendNow,
  scheduleTimeError,
  signScheduledSendCommands,
  withScheduledSendClock,
  type ScheduledSendClock,
  type ScheduledSendReminderSnapshot,
  type SignScheduleTimeError,
} from './scheduled-send.ts';
export type {
  SignInviteDraftSource,
  SignIntakeCheckSource,
  SignFolderSuggestSource,
  SignAttachmentChecklistSlotSource,
  SignAttachmentChecklistSource,
  SignRenewalBriefSource,
} from './queries.ts';
export {
  SIGN_STUCK_VIEWED_HOURS,
  SIGN_STUCK_VIEWED_MS,
  computeConversionRatePct,
  computeTurnaroundMetrics,
  type SignPipelinePulseBriefSource,
} from './pulse.ts';
export { filterAuditReadinessCandidatesForAi } from './ai.ts';
export {
  computeTaxAuditMatrix,
  type ComputeTaxAuditMatrixInput,
} from './dossier.ts';
export {
  DEFAULT_SIGNER_PROGRESS_EXPIRING_HOURS,
  SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT,
  classifySignerProgressBucket,
  signSignerProgressQueries,
  type ClassifySignerProgressInput,
} from './signer-progress.ts';
