// SPDX-License-Identifier: AGPL-3.0-only
// Public entrypoint of @ludy/mod-sign (#3323).
import type { QueryDef } from '@ludy/kernel-runtime';
import { signCounterpartyLineageQueries } from './counterparty-lineage.ts';
import { signQueries as baseSignQueries } from './queries.ts';
import { signSignerProgressQueries } from './signer-progress.ts';

// oxlint-disable-next-line typescript/no-explicit-any -- collapses union explosion in @ludy/mod-sign .d.ts emit (#4062).
type SignQueryList = QueryDef<any, any>[];

export const signQueries: SignQueryList = [
  ...baseSignQueries,
  ...signCounterpartyLineageQueries,
  ...signSignerProgressQueries,
];

export {
  DEFAULT_OTP_RETENTION_HOURS,
  DEFAULT_RETENTION_DAYS,
  signCommands,
  type IssuedSigningLink,
} from './commands.ts';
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
  validatePngScanlines,
  validateSignaturePngBase64,
  type ValidatedSignaturePng,
} from './png.ts';
export { signDirectPublicCommands } from './direct-public.ts';
export {
  cleanUserAgent as sanitizeSignUserAgent,
  normalizePageDimensions as normalizeSignPageDimensions,
} from './public-commands.ts';
export {
  signAcceptanceAiStatus,
  signAcceptanceCompletedRecent,
  signAcceptanceQueries,
  signAcceptanceSource,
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
  envelopeFieldResponses,
  type SignDiffSourceResult,
  type SignFollowupAiSourceResult,
  type SignInspectJobData,
  type SignInspectJobDocumentData,
  type SignSealJobData,
  type SignSealJobDocument,
} from './queries.ts';
export {
  buildCounterpartyLineage,
  envelopeCounterpartyLineage,
  foldCounterpartySearchText,
  normalizeCounterpartyNameKey,
  resolveEnvelopeCounterparty,
  signCounterpartyLineageQueries,
  type BuildCounterpartyLineageInput,
  type CounterpartyLineageEnvelopeInput,
  type CounterpartyLineageObligationInput,
  type CounterpartyLineageSignerInput,
} from './counterparty-lineage.ts';
export { signOpenedSignals, signSignalQueries } from './signals.ts';
export { signPartyBriefQueries, signPartyBriefSummaryQuery } from './party-brief-summary.ts';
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
  buildDefaultFollowupClauses,
  buildDeterministicStarterVariables,
  buildFollowupContractFilename,
  buildFollowupContractTitle,
  buildStarterContractClauses,
  buildStarterContractFilename,
  buildStarterContractTitle,
  formatContractDecimalAmount,
  neutralizeContractInputText,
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
  signTemplateCommands,
  signTemplateQueries,
  type SignTemplateInspectJobData,
} from './templates.ts';
export {
  signInPersonCommands,
  signInPersonQueries,
  signSignerInPersonStatusQuery,
  signerStartInPerson,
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
  signObligationsToday,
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
  extractVietnamNationalIds,
  extractVietnamTaxCodes,
  maskIdNumberLast4,
  normalizeFoldedVi,
  signKycCommands,
  signKycConfirm,
  signKycInspectComplete,
  signKycInspectJobData,
  signKycList,
  signKycProposeAi,
  signKycQueries,
  signKycRunDeterministic,
  signKycSource,
  type DeterministicKycEvalInput,
  type DeterministicKycEvalResult,
  type SignKycInspectJobData,
  type SignKycSource,
} from './kyc.ts';
export {
  SIGN_DOCX_MAX_BYTES,
  pdfFilenameFromDocx,
  signDocxBlobKey,
  signDocxConvertCommands,
  signDocxConvertComplete,
  signDocxConvertPending,
  signDocxConvertQueries,
  signDocxConvertRequest,
  signDocxConvertStatus,
  zSignDocxConvertCompleteInput,
  zSignDocxConvertPendingInput,
  zSignDocxConvertRequestInput,
  zSignDocxConvertStatusInput,
  type SignDocxConvertPendingJob,
  type SignDocxConvertStatus,
} from './docx-convert.ts';
export {
  signApiKeyCommands,
  signApiKeyCreate,
  signApiKeyList,
  signApiKeyQueries,
  signApiKeyRevoke,
} from './api-keys.ts';
export {
  mcpSignEnvelopeGet,
  mcpSignEnvelopes,
  mcpSignRenewals,
  mcpSignTemplates,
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
  depositMatchCandidates,
  depositProfileClear,
  depositProfileGet,
  depositProfileUpsert,
  envelopeDepositClear,
  envelopeDepositSet,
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
  signInstallmentExtractSource,
  signInstallmentList,
  signInstallmentMarkPaid,
  signInstallmentQueries,
  signInstallmentRemindSweep,
  signInstallmentReminderDraftSource,
  signInstallmentReplace,
  signInstallmentSendReminder,
  signInstallmentSetAutoRemind,
  signInstallmentWaive,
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
  signBrandingGet,
  signBrandingQueries,
  signBrandingReset,
  signBrandingSave,
  type SignBrandLogoCheck,
  type SignBrandLogoType,
  type SignMailBranding,
} from './branding.ts';
export {
  computeRecipientInitials,
  normalizeSignFolderName,
  signEnvelopeFolderSet,
  signEnvelopeStarSet,
  signFolderCommands,
  signFolderCreate,
  signFolderDelete,
  signFolderList,
  signFolderQueries,
  signFolderRename,
} from './folders.ts';
export {
  DEFAULT_VIETNAM_SME_CLAUSE_SNIPPETS,
  normalizeClauseSnippetBody,
  normalizeClauseSnippetTitle,
  signClauseSnippetCommands,
  signClauseSnippetDelete,
  signClauseSnippetList,
  signClauseSnippetQueries,
  signClauseSnippetSeedDefaults,
  signClauseSnippetUpsert,
} from './clause-snippets.ts';
export {
  DEFAULT_SIGN_REMINDER_SETTINGS,
  envelopeCadenceColumnsOf,
  envelopeExtendExpiry,
  envelopeReminderScheduleSet,
  normalizeSignReminderText,
  readOrgReminderDefaults,
  resolveDefaultEnvelopeExpiry,
  signReminderCommands,
  signReminderQueries,
  signReminderSettingsGet,
  signReminderSettingsReset,
  signReminderSettingsSave,
  type EnvelopeReminderCadenceDefaults,
  type OrgReminderDefaults,
} from './reminders.ts';
export {
  SIGN_SCHEDULED_SEND_FAILED_KIND,
  computeEnvelopeScheduledSendHash,
  envelopeCancelScheduledSend,
  envelopeScheduleSend,
  envelopeScheduledSendFail,
  envelopeScheduledSendRun,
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
export {
  DEFAULT_SIGNER_PROGRESS_EXPIRING_HOURS,
  SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT,
  classifySignerProgressBucket,
  envelopeSignerProgress,
  signSignerProgressQueries,
  type ClassifySignerProgressInput,
} from './signer-progress.ts';
