// SPDX-License-Identifier: AGPL-3.0-only
// Typed eSign API client aligned with #3323 core commands/queries, #3324 public ceremony routes, and #3351 Vy AI (#3325).
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import type { SignHashAnchorReceipt } from './sign-anchor-display.ts';
import {
  SIGN_BULK_CHECK_ROWS_MAX,
  SIGN_BULK_MAX_RECIPIENTS,
  SIGN_BULK_MAX_RETRY_ATTEMPTS,
  SIGN_BULK_MFA_THRESHOLD,
  SIGN_BULK_OPS_STATUSES,
  SIGN_COMMENT_BODY_MAX,
  SIGN_COMMENT_QUOTE_MAX,
  SIGN_DEPOSIT_DUE_DAYS_MAX,
  SIGN_DEPOSIT_MEMO_TOKEN_PATTERN,
  SIGN_DEPOSIT_NOTE_MAX,
  SIGN_DEPOSIT_PROOF_MAX_BYTES,
  SIGN_DOSSIER_MAX_ENVELOPES,
  SIGN_MAX_APPROVERS,
  SIGN_MAX_PACKET_DOCS,
  SIGN_MAX_PAGES,
  SIGN_APPROVAL_MODES,
  SIGN_WEBHOOK_EVENT_TYPES,
  sanitizeSignPublicBranding,
  zSignDirectIntakeSchema,
  zSignFieldValidation,
  zSignPricingTableConfig,
  type contract,
  type SignDirectIntakeField,
  type SignFieldValidation,
  type SignPricingTableConfig,
  type SignApiKeyRecord,
  type SignApiKeyScope,
  type SignAiSuggestLogicResult,
  type SignApprovalBriefHighlight,
  type SignApprovalBriefInput,
  type SignApprovalBriefResult,
  type SignApprovalMode,
  type SignApprovalStatus,
  type SignApprovalStepStatus,
  type SignAuditReadinessAiInput,
  type SignAuditReadinessAiResult,
  type SignCounterpartyLineageResult,
  type SignCounterpartyMstLookupResult,
  type SignDriveImportCompletedResult,
  type SignDriveImportResult,
  type SignEnvelopeApprovalConfigureInput,
  type SignEnvelopeCancelScheduledSendInput,
  type SignEnvelopeCancelScheduledSendResult,
  type SignEnvelopeScheduleSendInput,
  type SignEnvelopeScheduleSendResult,
  type SignEnvelopeSendInput,
  type SignEnvelopeApprovalDecideInput,
  type SignEnvelopeApprovalReopenInput,
  type SignEnvelopeApprovalRequestInput,
  type SignEnvelopeApprovalStateResult,
  type SignEnvelopeApprovalWithdrawInput,
  type SignEnvelopeFolderSetResult,
  type SignEnvelopeRecipientSummary,
  type SignEnvelopeStarSetResult,
  type SignClauseSnippetCategory,
  type SignClauseSnippetDeleteResult,
  type SignClauseSnippetListInput,
  type SignClauseSnippetListResult,
  type SignClauseSnippetRecord,
  type SignClauseSnippetSeedDefaultsResult,
  type SignFolderColor,
  type SignFolderCreateResult,
  type SignFolderDeleteResult,
  type SignFolderListResult,
  type SignFolderRenameResult,
  type SignFolderSuggestResult,
  type SignAttachmentChecklistCheckResult,
  type SignObligationRenewalsSummary,
  type SignRadarDepositItem,
  type SignDirectFieldValues,
  type SignDirectFormField,
  type SignEnvelopePulseInput,
  type SignEnvelopePulseResult,
  type SignAnalyticsSummaryInput,
  type SignAnalyticsSummaryResult,
  type SignEnvelopeSignerProgressInput,
  type SignEnvelopeSignerProgressResult,
  type SignEnvelopeFieldResponsesInput,
  type SignEnvelopeFieldResponsesResult,
  type SignSignerProgressBucket,
  type SignSignerProgressItem,
  type SignPipelinePulseBriefInput,
  type SignPipelinePulseBriefResult,
  type SignPulseStuckDeal,
  type SignPulseWindowDays,
  type SignRenewalBriefResult,
  type SignTemplateSuggestFieldsInput,
  type SignTemplateSuggestFieldsResult,
  type SignFolderSummary,
  type SignTemplateApproverRecord,
  type SignTemplateApproversSetInput,
  type SignTemplateApproversSetResult,
  type SignBulkAnomalySummaryInput,
  type SignBulkAnomalySummaryResult,
  type SignBulkCancelPendingResult,
  type SignBulkCancelResult,
  type SignBulkCheckListInput,
  type SignBulkCheckListResult,
  type SignBulkCreateInput,
  type SignBulkCreateResult,
  type SignBulkExportCsvInput,
  type SignBulkExportCsvResult,
  type SignBulkGetResult,
  type SignBulkListInput,
  type SignBulkListResult,
  type SignBulkMintLinkResult,
  type SignBulkOpsStatus,
  type SignBulkRecipientStatus,
  type SignBulkRetryFailedResult,
  type SignBulkSourceKind,
  type SignBulkStatus,
  type SignBulkStatusBreakdown,
  type SignBulkSummary,
  type SignCommentDraftReplyResult,
  type SignCommentReplyResult,
  type SignCommentResolveResult,
  type SignContractDraftVariables,
  type SignDependencyFieldValue,
  type SignDepositAmountMode,
  type SignDepositProfileClearInput,
  type SignDepositProfileContract,
  type SignDepositProfileUpsertInput,
  type SignDiffCompareInput,
  type SignDiffCompareResult,
  type SignDocxConvertCompletedResult,
  type SignDocxConvertHttpResponse,
  type SignDocxToPdfWarning,
  type SignDossierEnvelopeReadiness,
  type SignDossierFilterInput,
  type SignDrafterPrefillFromBriefInput,
  type SignDrafterPrefillFromBriefResult,
  type SignDrafterProposeInput,
  type SignDrafterProposeResult,
  type SignDrafterRenderPdfResult,
  type SignEnvelopeCommentRecord,
  type SignEnvelopeCreateRevisionResult,
  type SignEnvelopeDuplicateResult,
  type SignEnvelopeDepositRecordContract,
  type SignEnvelopeInstallmentRecordContract,
  type SignInstallmentBankSummaryContract,
  type SignInstallmentDraftItemInput,
  type SignInstallmentExtractInput,
  type SignInstallmentExtractResult,
  type SignInstallmentListResult,
  type SignInstallmentPortfolioListInput,
  type SignInstallmentPortfolioListResult,
  type SignInstallmentPreset,
  type SignInstallmentReminderChannel,
  type SignInstallmentReminderDraftInput,
  type SignInstallmentReminderDraftResult,
  type SignInstallmentSendReminderResult,
  type SignPublicInstallmentBank,
  type SignPublicInstallmentItem,
  type SignEnvelopeDepositSetInput,
  type SignEnvelopeDocumentSummary,
  type SignEnvelopeExtendExpiryInput,
  type SignEnvelopeExtendExpiryResult,
  type SignEnvelopeLineageNode,
  type SignEnvelopeLineageResult,
  type SignEnvelopeObligationRecordContract,
  type SignEnvelopeReminderScheduleSetInput,
  type SignEnvelopeReminderScheduleSetResult,
  type SignFieldCondition,
  type SignFieldFormula,
  type SignFollowupDraftAiInput,
  type SignFollowupDraftAiResult,
  type SignFollowupRelationshipKind,
  type SignRelationshipKind,
  type SignFollowupRenderPdfInput,
  type SignInPersonStatusOutput,
  type SignKycAttachmentSlotContract,
  type SignKycListResultContract,
  type SignObligationPendingProposalItem,
  type SignObligationPendingProposalsListInput,
  type SignObligationProposalContract,
  type SignObligationRenewalListItem,
  type SignObligationVisionPageInput,
  type SignPacketConsistencyCheckInput,
  type SignPacketConsistencyCheckResult,
  type SignPlaybookAiOutcome,
  type SignPlaybookFindingContract,
  type SignPlaybookGetResult,
  type SignPlaybookRuleRecord,
  type SignPlaybookRulesListResult,
  type SignPlaybookSeverityContract,
  type SignPlaybookVerdictContract,
  type SignPublicChangeRequestResult,
  type SignPublicCommentItem,
  type SignPublicCommentResult,
  type SignChangeRequestResolveStatus,
  type SignEnvelopeChangeRequestResolveResult,
  type SignEnvelopeChangeRequestsListResult,
  type SignEnvelopeChangeRequestsSummarizeResult,
  type SignPostSealDraftResult,
  type SignPostSealGetResult,
  type SignPostSealPendingListInput,
  type SignPostSealPendingListResult,
  type SignPostSealRecordActionInput,
  type SignPostSealRecordActionResult,
  type SignPublicBranding,
  type SignPublicDepositNoticeResult,
  type SignPublicDepositSummary,
  type SignPublicDocument,
  type SignQuoteTableRowInput,
  type SignReminderSettingsGetResult,
  type SignReminderSettingsResetResult,
  type SignReminderSettingsSaveInput,
  type SignReminderSettingsSaveResult,
  type SignSharedKeyTerm,
  type SignSharedSummary,
  type SignSignerDirectoryItem,
  type SignSignerDirectoryResult,
  type SignStarterCatalogItem,
  type SignStarterCatalogResult,
  type SignStarterTemplateKind,
  type SignTemplateInstallStarterInput,
  type SignTemplateInstallStarterResult,
  type SignTemplateInstallStarterCommandResult,
  type SignTemplateInstallStarterRpcInput,
  type SignTemplateListStartersResult,
  type SignVnSmeStarterCategory,
  type SignTemplatePrefillInput,
  type SignTemplatePrefillResult,
  type SignVaultAskResult,
  type SignVaultMatchItem,
  type SignVaultPortfolioSummaryResult,
  type SignWebhookDeliveryRecord,
  type SignWebhookEventType,
  type SignWebhookListResult,
  type SignWebhookRecord,
} from '@ludy/kernel-contract';
import { apiFetch, client, clientForOrg, fetchFile, getCurrentOrg, orpc, orglessClient, uploadFiles } from './api.ts';
import { apiUrl, serverOrigin } from './api-base.ts';
import * as authMod from './auth.ts';
import {
  ClientError,
  apiErrorFromResponse,
  isMfaRequired,
  isModuleOff,
  isOrgAccessRevoked,
  isServerRefusal,
  isStepUpRequired,
  isUnauthenticated,
  retryWhileBusy,
} from './errors.ts';
import { isNetworkFailure } from './network-error.ts';
import { requestHeaders } from './org-access.ts';
import { sessionIdFromToken } from './sessions.ts';
import type {
  SignDeliveryMode,
  SignDetectedTag,
  SignEnvelopeStatus,
  SignFieldType,
  SignInspectStatus,
  SignRoutingMode,
  SignSealStatus,
  SignSignerRole,
  SignSignerStatus,
} from './sign-fields.ts';

export {
  SIGN_BULK_CHECK_ROWS_MAX,
  SIGN_BULK_MAX_RECIPIENTS,
  SIGN_BULK_MAX_RETRY_ATTEMPTS,
  SIGN_BULK_MFA_THRESHOLD,
  SIGN_BULK_OPS_STATUSES,
  SIGN_DEPOSIT_DUE_DAYS_MAX,
  type SignBulkAnomalySummaryInput,
  type SignBulkAnomalySummaryResult,
  type SignBulkCancelPendingResult,
  type SignBulkExportCsvInput,
  type SignBulkExportCsvResult,
  type SignBulkOpsStatus,
  type SignBulkStatusBreakdown,
  SIGN_DEPOSIT_MEMO_TOKEN_PATTERN,
  SIGN_DEPOSIT_NOTE_MAX,
  SIGN_DEPOSIT_PROOF_MAX_BYTES,
  SIGN_DOSSIER_MAX_ENVELOPES,
  SIGN_MAX_APPROVERS,
  SIGN_MAX_PACKET_DOCS,
  SIGN_MAX_PAGES,
  SIGN_APPROVAL_MODES,
  SIGN_WEBHOOK_EVENT_TYPES,
};
export const SIGN_PACKET_MAX_BYTES = 25 * 1024 * 1024;
export type {
  SignAiSuggestLogicResult,
  SignEnvelopeExtendExpiryInput,
  SignEnvelopeExtendExpiryResult,
  SignEnvelopeReminderScheduleSetInput,
  SignEnvelopeReminderScheduleSetResult,
  SignReminderSettingsGetResult,
  SignReminderSettingsResetResult,
  SignReminderSettingsSaveInput,
  SignReminderSettingsSaveResult,
  SignApprovalBriefHighlight,
  SignApprovalBriefInput,
  SignApprovalBriefResult,
  SignApprovalMode,
  SignApprovalStatus,
  SignApprovalStepStatus,
  SignAuditReadinessAiResult,
  SignEnvelopeApprovalConfigureInput,
  SignEnvelopeApprovalDecideInput,
  SignEnvelopeApprovalReopenInput,
  SignEnvelopeApprovalRequestInput,
  SignEnvelopeApprovalStateResult,
  SignEnvelopeApprovalWithdrawInput,
  SignTemplateApproverRecord,
  SignTemplateApproversSetInput,
  SignTemplateApproversSetResult,
  SignBulkCancelResult,
  SignBulkCheckListInput,
  SignBulkCheckListResult,
  SignBulkCreateInput,
  SignBulkCreateResult,
  SignBulkGetResult,
  SignBulkListInput,
  SignBulkListResult,
  SignBulkMintLinkResult,
  SignBulkRecipientStatus,
  SignBulkRetryFailedResult,
  SignBulkSourceKind,
  SignBulkStatus,
  SignBulkSummary,
  SignContractDraftVariables,
  SignDeliveryMode,
  SignDependencyFieldValue,
  SignDepositProfileContract,
  SignDepositProfileUpsertInput,
  SignDiffCompareInput,
  SignDiffCompareResult,
  SignDocxConvertCompletedResult,
  SignDocxToPdfWarning,
  SignDossierEnvelopeReadiness,
  SignDossierFilterInput,
  SignDrafterProposeInput,
  SignDrafterProposeResult,
  SignDrafterRenderPdfResult,
  SignEnvelopeDepositRecordContract,
  SignObligationPendingProposalItem,
  SignObligationPendingProposalsListInput,
  SignEnvelopeInstallmentRecordContract,
  SignInstallmentBankSummaryContract,
  SignInstallmentDraftItemInput,
  SignInstallmentExtractInput,
  SignInstallmentExtractResult,
  SignInstallmentListResult,
  SignInstallmentPreset,
  SignPublicInstallmentBank,
  SignPublicInstallmentItem,
  SignEnvelopeDepositSetInput,
  SignEnvelopeDocumentSummary,
  SignEnvelopeRecipientSummary,
  SignEnvelopeDuplicateResult,
  SignSignerDirectoryItem,
  SignSignerDirectoryResult,
  SignClauseSnippetCategory,
  SignClauseSnippetListResult,
  SignClauseSnippetRecord,
  SignFolderColor,
  SignFolderListResult,
  SignFolderSuggestResult,
  SignAttachmentChecklistCheckResult,
  SignObligationRenewalsSummary,
  SignRadarDepositItem,
  SignEnvelopePulseInput,
  SignEnvelopePulseResult,
  SignAnalyticsSummaryInput,
  SignAnalyticsSummaryResult,
  SignEnvelopeSignerProgressInput,
  SignEnvelopeSignerProgressResult,
  SignSignerProgressBucket,
  SignSignerProgressItem,
  SignPipelinePulseBriefInput,
  SignPipelinePulseBriefResult,
  SignPulseStuckDeal,
  SignPulseWindowDays,
  SignRenewalBriefResult,
  SignFolderSummary,
  SignFieldCondition,
  SignFieldFormula,
  SignInPersonStatusOutput,
  SignPacketConsistencyCheckInput,
  SignPacketConsistencyCheckResult,
  SignPublicDepositNoticeResult,
  SignPublicDepositSummary,
  SignPublicDocument,
  SignSharedKeyTerm,
  SignSharedSummary,
  SignStarterCatalogItem,
  SignStarterTemplateKind,
  SignTemplateInstallStarterResult,
  SignTemplatePrefillInput,
  SignTemplatePrefillResult,
  SignWebhookDeliveryRecord,
  SignWebhookEventType,
  SignWebhookListResult,
  SignWebhookRecord,
};

export const SIGN_DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const SIGN_UPLOAD_ACCEPT = `application/pdf,.pdf,${SIGN_DOCX_MIME},.docx`;
export const SIGN_DOCX_MAX_BYTES = 10 * 1024 * 1024;
const SIGN_DOCX_POLL_INTERVAL_MS = 500;
const SIGN_DOCX_POLL_TIMEOUT_MS = 45_000;

export function isSignDocxFile(file: Pick<File, 'name' | 'type'>): boolean {
  const name = file.name.trim().toLowerCase();
  const type = file.type.trim().toLowerCase();
  return name.endsWith('.docx') || type === SIGN_DOCX_MIME;
}

export function looksLikeZipBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

export function looksLikeOle2Bytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
}

function isRetryableDocxPollError(error: unknown): boolean {
  if (
    isUnauthenticated(error) ||
    isMfaRequired(error) ||
    isOrgAccessRevoked(error) ||
    isStepUpRequired(error) ||
    isModuleOff(error) ||
    isServerRefusal(error)
  ) {
    return false;
  }
  const code = (error as { code?: unknown } | null)?.code;
  const status = (error as { status?: unknown } | null)?.status;
  return code === 'UPLOAD_BUSY' || (typeof status === 'number' && status >= 500) || isNetworkFailure(error);
}

export interface SignEnvelopeSummary {
  id: string;
  title: string;
  status: SignEnvelopeStatus;
  routingMode: SignRoutingMode;
  sourceKind: string;
  sourceId: string | null;
  parentEnvelopeId?: string | null | undefined;
  relationshipKind?: SignRelationshipKind | null | undefined;
  sourceFileId: string | null;
  inspectStatus: SignInspectStatus;
  sealStatus: SignSealStatus | null;
  certificateCode: string | null;
  pageCount: number | null;
  expiresAt: string | null;
  autoRemindBeforeExpiry?: boolean | undefined;
  sentAt: string | null;
  completedAt: string | null;
  declinedAt?: string | null | undefined;
  declineAcknowledgedAt?: string | null | undefined;
  voidedAt: string | null;
  expiredAt: string | null;
  version: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  approvalMode?: SignApprovalMode | undefined;
  approvalStatus?: SignApprovalStatus | undefined;
  approvalRound?: number | undefined;
  waitingForMyApproval?: boolean | undefined;
  signerSummary: {
    total: number;
    signed: number;
    waitingForMe: boolean;
  };
  folderId?: string | null | undefined;
  folderName?: string | null | undefined;
  starred?: boolean | undefined;
  recipients?: SignEnvelopeRecipientSummary[] | undefined;
  /** Slice 81 (#8503): when a draft is scheduled to send (drafts only). */
  scheduledSendAt?: string | null | undefined;
}

export type SignEnvelopeDetail = Awaited<ReturnType<typeof client.sign.envelope.get>>;

export interface SignSignerRecord {
  id: string;
  userId?: string | null | undefined;
  routingOrder: number;
  signerRole: SignSignerRole;
  roleLabel: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  deliveryMode: SignDeliveryMode;
  requireEmailOtp: boolean;
  hasPasscode?: boolean | undefined;
  passcodeHint?: string | null | undefined;
  status: SignSignerStatus;
  tokenLastRemindedAt: string | null;
  preExpiryRemindedAt?: string | null | undefined;
  autoReminderCount?: number | undefined;
  lastAutoRemindedAt?: string | null | undefined;
  preExpiryRemindStatus?:
    | 'queued'
    | 'sending'
    | 'sent'
    | 'delivered'
    | 'bounced'
    | 'complained'
    | 'suppressed'
    | 'failed'
    | 'ambiguous'
    | null
    | undefined;
  viewedAt: string | null;
  signedAt: string | null;
  declinedAt: string | null;
  declineReason: string | null;
  otpVerifiedAt: string | null;
  signatureKind: string | null;
  consentAcceptedAt: string | null;
  delegatedFromName?: string | null | undefined;
  delegatedFromEmail?: string | null | undefined;
  delegationReason?: string | null | undefined;
  delegationCount?: number | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface SignFieldRecord {
  id: string;
  documentId?: string | null | undefined;
  signerId: string;
  fieldKey?: string | null | undefined;
  fieldType: SignFieldType;
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label: string | null;
  required: boolean;
  proposedByAi: boolean;
  fontSizePt: number | null;
  options?: string[] | SignPricingTableConfig | null | undefined;
  condition?: SignFieldCondition | null | undefined;
  formula?: SignFieldFormula | null | undefined;
  validation?: SignFieldValidation | null | undefined;
  valueText: string | null;
  valueChecked: boolean | null;
  attachmentFileId?: string | null | undefined;
  attachmentFilename?: string | null | undefined;
  attachmentContentType?: string | null | undefined;
  attachmentSizeBytes?: number | null | undefined;
  attachmentSha256?: string | null | undefined;
  filledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SignProposedField {
  proposalId: string;
  signerId: string;
  signerRoleKey?: string;
  fieldType: SignFieldType;
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label: string | null;
  required: boolean;
  options?: string[] | null | undefined;
  confidence?: number | null;
  proposedByAi?: true;
}

export interface SignRiskClause {
  clauseId: string;
  title: string;
  severity: 'low' | 'medium' | 'high';
  pageNumber: number | null;
  quote: string;
  explanation: string;
}

export interface SignAiAnalysis {
  status: 'pending' | 'idle' | 'running' | 'completed' | 'failed' | 'disabled' | 'budget_exhausted';
  summaryText: string | null;
  riskLevel: 'low' | 'medium' | 'high' | null;
  proposedFields: readonly SignProposedField[];
  riskClauses: readonly SignRiskClause[];
  errorMessage?: string | null;
  completedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

// Normalizes both #3351 SignAiAnalysisRecord and optional envelope detail/mock shapes cleanly.
export function normalizeAiAnalysis(raw: unknown): SignAiAnalysis | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const aiOutcome = typeof obj.ai === 'string' ? obj.ai : null;
  const hasAnalysisObj = Boolean(obj.analysis && typeof obj.analysis === 'object');
  const source = (hasAnalysisObj ? obj.analysis : obj) as Record<string, unknown>;
  const rawFields = Array.isArray(source.proposedFields)
    ? source.proposedFields
    : Array.isArray(obj.proposedFields)
      ? obj.proposedFields
      : [];
  const proposedFields: SignProposedField[] = rawFields.map((item, idx) => {
    const f = (item ?? {}) as Record<string, unknown>;
    const signerId = String(f.signerId ?? '');
    const fieldType = (f.fieldType as SignFieldType) ?? 'signature';
    const pageNumber = Number(f.pageNumber ?? 1);
    return {
      proposalId: typeof f.proposalId === 'string' && f.proposalId ? f.proposalId : `prop-${idx}-${signerId}-${pageNumber}-${fieldType}`,
      signerId,
      ...(typeof f.signerRoleKey === 'string' ? { signerRoleKey: f.signerRoleKey } : {}),
      fieldType,
      pageNumber,
      xNorm: Number(f.xNorm ?? 0),
      yNorm: Number(f.yNorm ?? 0),
      wNorm: Number(f.wNorm ?? 0.2),
      hNorm: Number(f.hNorm ?? 0.08),
      label: typeof f.label === 'string' ? f.label : null,
      required: typeof f.required === 'boolean' ? f.required : true,
      ...(Array.isArray(f.options)
        ? { options: f.options.filter((opt): opt is string => typeof opt === 'string') }
        : {}),
      confidence: typeof f.confidence === 'number' ? f.confidence : null,
      proposedByAi: true,
    };
  });
  const rawClauses = Array.isArray(source.riskClauses)
    ? source.riskClauses
    : Array.isArray(source.flaggedClauses)
      ? source.flaggedClauses
      : Array.isArray(obj.riskClauses)
        ? obj.riskClauses
        : [];
  const riskClauses: SignRiskClause[] = rawClauses.map((item, idx) => {
    const c = (item ?? {}) as Record<string, unknown>;
    const severity = (c.severity ?? c.riskLevel ?? 'low') as 'low' | 'medium' | 'high';
    const pageRaw = c.pageNumber;
    const pageNumber = typeof pageRaw === 'number' && Number.isFinite(pageRaw) ? pageRaw : null;
    return {
      clauseId: typeof c.clauseId === 'string' && c.clauseId ? c.clauseId : `clause-${idx}-${pageNumber ?? 'x'}`,
      title: String(c.title ?? ''),
      severity,
      pageNumber,
      quote: String(c.quote ?? c.quoteExcerpt ?? ''),
      explanation: String(c.explanation ?? c.note ?? ''),
    };
  });
  const highestRisk: 'low' | 'medium' | 'high' | null =
    (source.riskLevel as 'low' | 'medium' | 'high' | null | undefined) ??
    (riskClauses.some((c) => c.severity === 'high')
      ? 'high'
      : riskClauses.some((c) => c.severity === 'medium')
        ? 'medium'
        : riskClauses.length > 0
          ? 'low'
          : null);
  const summaryRaw = source.summaryText ?? source.summary ?? obj.summaryText ?? null;
  const isDirectFailure =
    !hasAnalysisObj &&
    (aiOutcome === 'not_ready' || aiOutcome === 'not_draft' || aiOutcome === 'no_text' || aiOutcome === 'failed');
  const statusRaw: SignAiAnalysis['status'] =
    aiOutcome === 'off'
      ? 'disabled'
      : aiOutcome === 'budget'
        ? 'budget_exhausted'
        : !hasAnalysisObj && aiOutcome === 'busy'
          ? 'running'
          : isDirectFailure
            ? 'failed'
            : ((source.status as SignAiAnalysis['status'] | undefined) ?? 'completed');
  const errorMessage =
    !hasAnalysisObj && aiOutcome === 'busy'
      ? 'SIGN_AI_BUSY'
      : isDirectFailure
        ? aiOutcome
        : typeof source.errorMessage === 'string'
          ? source.errorMessage
          : null;
  return {
    status: statusRaw,
    summaryText: typeof summaryRaw === 'string' ? summaryRaw : null,
    riskLevel: highestRisk,
    proposedFields,
    riskClauses,
    errorMessage,
    completedAt: typeof source.completedAt === 'string' ? source.completedAt : null,
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : null,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : null,
  };
}

export interface PublicSignFieldAttachment {
  fileId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  uploadedAt: string | null;
}

export interface PublicSignField {
  id: string;
  documentId?: string | null | undefined;
  fieldKey?: string | null | undefined;
  fieldType: SignFieldType;
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label: string | null;
  required: boolean;
  fontSizePt?: number | null | undefined;
  valueText?: string | null | undefined;
  valueChecked?: boolean | null | undefined;
  options?: readonly string[] | SignPricingTableConfig | null | undefined;
  condition?: SignFieldCondition | null | undefined;
  formula?: SignFieldFormula | null | undefined;
  validation?: SignFieldValidation | null | undefined;
  attachment?: PublicSignFieldAttachment | null | undefined;
}

export interface PublicSellerContact {
  name?: string | null | undefined;
  role?: string | null | undefined;
  phone?: string | null | undefined;
  zalo?: string | null | undefined;
  email?: string | null | undefined;
}

const SELLER_EMAIL_SAFE_PATTERN = /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const SELLER_ZALO_SLUG_PATTERN = /^\/[A-Za-z0-9._-]{3,64}$/;

function hasSellerControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function cleanSellerText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  if (hasSellerControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

/** Validates a phone string before placing it in a `tel:` link (digits, leading +, spaces, dots, dashes, parens only). */
export function safeTelHref(phone: string | null | undefined): string | null {
  const cleaned = cleanSellerText(phone, 32);
  if (!cleaned || !/^\+?[\d\s.()-]+$/.test(cleaned)) return null;
  const digits = cleaned.replace(/[^\d+]/g, '');
  if (!/^\+?\d{6,15}$/.test(digits)) return null;
  return `tel:${digits}`;
}

/** Validates an email address before placing it in a `mailto:` link (blocks query injection and control chars). */
export function safeMailtoHref(email: string | null | undefined): string | null {
  const cleaned = cleanSellerText(email, 254);
  if (!cleaned || !SELLER_EMAIL_SAFE_PATTERN.test(cleaned)) return null;
  const [local, domain] = cleaned.split('@');
  if (!local || !domain || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return null;
  }
  const labels = domain.split('.');
  if (labels.some((label) => !label || label.startsWith('-') || label.endsWith('-'))) {
    return null;
  }
  return `mailto:${cleaned}`;
}

/**
 * Validates a Zalo contact handle/URL or Vietnamese mobile number into a safe `https://zalo.me/...` URL.
 * Rejects non-https schemes, alternate hostnames, userinfo, query parameters, fragments, and path traversal.
 */
export function safeZaloHref(zaloOrPhone: string | null | undefined): string | null {
  const cleaned = cleanSellerText(zaloOrPhone, 120);
  if (!cleaned) return null;

  if (/^https?:\/\//i.test(cleaned) || cleaned.startsWith('//')) {
    if (!cleaned.toLowerCase().startsWith('https://')) return null;
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:') return null;
      if (parsed.hostname.toLowerCase() !== 'zalo.me') return null;
      if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
      if (parsed.search !== '' || parsed.hash !== '') return null;
      if (!SELLER_ZALO_SLUG_PATTERN.test(parsed.pathname) || parsed.pathname.includes('..')) return null;
      return `https://zalo.me${parsed.pathname}`;
    } catch {
      return null;
    }
  }

  const telHref = safeTelHref(cleaned);
  if (telHref) {
    const digits = telHref.slice('tel:'.length).replace(/^\+84/, '0');
    if (/^0[35789]\d{8}$/.test(digits)) {
      return `https://zalo.me/${digits}`;
    }
  }
  return null;
}

/**
 * Extracts strictly allowlisted public seller contact fields from an untrusted payload.
 * Drops all unknown properties so internal org notes, IDs, or tokens can never reach the DOM.
 * Returns `null` when no actionable valid contact detail (role, phone, Zalo, or email) is present.
 */
export function sanitizePublicSellerContact(
  raw: unknown,
  fallbackName?: string | null | undefined,
): PublicSellerContact | null {
  const obj =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  if (!obj) return null;

  const name = cleanSellerText(obj.name, 120) ?? cleanSellerText(fallbackName, 120);
  const role = cleanSellerText(obj.role, 80);
  const rawPhone = cleanSellerText(obj.phone, 32);
  const phone = safeTelHref(rawPhone) ? rawPhone : null;
  const rawZalo = cleanSellerText(obj.zalo, 120);
  const hasExplicitZalo =
    obj.zalo !== undefined && obj.zalo !== null && (typeof obj.zalo !== 'string' || obj.zalo.trim() !== '');
  const zalo = hasExplicitZalo ? safeZaloHref(rawZalo) : safeZaloHref(phone);
  const rawEmail = cleanSellerText(obj.email, 254);
  const email = safeMailtoHref(rawEmail) ? rawEmail : null;

  if (!role && !phone && !zalo && !email) {
    return null;
  }

  return {
    name: name ?? null,
    role: role ?? null,
    phone,
    zalo,
    email,
  };
}

export interface PublicSignPacketDocument extends SignPublicDocument {
  packetRole?: 'signable' | 'intro_deck' | undefined;
  isReadOnly?: boolean | undefined;
}

export type { SignPublicBranding };

export interface SignPublicSignerProgress {
  name: string;
  roleLabel: string;
  signerRole: 'signer' | 'approver';
  routingOrder: number;
  status: string;
  signedAt: string | null;
}

export type PublicSignViewState =
  | {
      state: 'ready';
      orgName: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
      message: string | null;
      signerName: string;
      roleLabel: string;
      signerRole: SignSignerRole;
      expiresAt: string;
      pageCount: number;
      pageDimensions?: Array<{ pageNumber: number; widthPt: number; heightPt: number }>;
      documents?: readonly PublicSignPacketDocument[] | undefined;
      sellerContact?: PublicSellerContact | null | undefined;
      requireEmailOtp?: boolean;
      otpVerified?: boolean;
      allowDelegation?: boolean | undefined;
      delegationCount?: number | undefined;
      delegatedFromName?: string | null | undefined;
      inPerson?: boolean;
      fields: readonly PublicSignField[];
      dependencyValues?: Readonly<Record<string, SignDependencyFieldValue>> | undefined;
      depositPreview?: {
        amountMode: 'formula';
        formulaFieldKey: string;
        depositPercent: number;
      } | null | undefined;
      sharedSummary?: SignSharedSummary | null;
      commentsEnabled?: boolean;
      comments?: readonly SignPublicCommentItem[];
      installments?: readonly SignPublicInstallmentItem[];
      installmentBank?: SignPublicInstallmentBank | null;
    }
  | {
      state: 'delegated';
      branding?: SignPublicBranding | null | undefined;
      title: string;
      delegateName: string;
      maskedDelegateEmail: string | null;
    }
  | {
      state: 'passcode_required';
      passcodeRequired: true;
      orgName: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
      passcodeHint: string | null;
      passcodeLockedUntil: string | null;
      inPerson?: boolean;
    }
  | {
      state: 'otp_required';
      orgName: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
      maskedEmail: string | null;
      maskedPhone?: string | null;
      smsOtpAvailable?: boolean;
      znsOtpAvailable?: boolean;
      inPerson?: boolean;
    }
  | {
      state: 'waiting_turn';
      branding?: SignPublicBranding | null | undefined;
      title: string;
      order: number;
    }
  | {
      state: 'already_completed';
      orgName?: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
      status: string;
      signerRole?: SignSignerRole;
      signerName?: string;
      roleLabel?: string;
      inPerson?: boolean;
      signedAt?: string | null;
      completedAt?: string | null;
      hasSealedPdf?: boolean;
      hasCertificate?: boolean;
      sealedSha256?: string | null;
      hasCountersigner?: boolean;
      countersignerRoleLabel?: string | null;
      signers?: readonly SignPublicSignerProgress[];
      deposit?: SignPublicDepositSummary | null;
      installments?: readonly SignPublicInstallmentItem[];
      installmentBank?: SignPublicInstallmentBank | null;
    }
  | {
      state: 'preparing' | 'prepare_failed';
      orgName: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
    }
  | {
      state: 'declined' | 'expired' | 'voided';
      branding?: SignPublicBranding | null | undefined;
      title: string;
      status: string;
      signerRole?: SignSignerRole;
      inPerson?: boolean;
    };

export interface PublicFieldSubmission {
  fieldId: string;
  signaturePngBase64?: string;
  valueText?: string;
  valueChecked?: boolean;
}

export interface PublicCertificateVerifyResponse {
  matched: boolean;
  envelopeTitle?: string;
  envelopeStatus?: string;
  certificateCode?: string;
  sealedSha256?: string;
  completedAt?: string;
  signerCount?: number;
  eventCount?: number;
  anchorReceipt?: SignHashAnchorReceipt | undefined;
}

export function formatSignSessionError(err: unknown, locale: 'vi' | 'en'): string | null {
  if (err instanceof SignSessionMismatchError) {
    return locale === 'en'
      ? 'Your sign-in session changed. Please reload the page and try again.'
      : 'Phiên đăng nhập đã thay đổi. Vui lòng tải lại trang và thử lại.';
  }
  if (err instanceof SignSessionUnverifiedError) {
    return locale === 'en'
      ? 'Could not verify your current sign-in session. Please sign in again and try again.'
      : 'Không thể xác minh phiên đăng nhập hiện tại. Vui lòng đăng nhập lại và thử lại.';
  }
  return null;
}

export class SignSessionMismatchError extends Error {
  constructor() {
    super('SIGN_SESSION_MISMATCH');
    this.name = 'SignSessionMismatchError';
  }
}

export class SignSessionUnverifiedError extends Error {
  constructor() {
    super('SIGN_SESSION_UNVERIFIED');
    this.name = 'SignSessionUnverifiedError';
  }
}

export interface VerifiedSessionToken {
  token: string;
  sessionId: string | null;
}

type AuthSessionClient = {
  getSession?: () => Promise<{
    data?: { session?: { access_token?: string | null } | null };
    error?: unknown;
  }>;
};

async function readFallbackAccessToken(): Promise<string | null> {
  if (typeof authMod.accessToken !== 'function') {
    return null;
  }
  try {
    return await authMod.accessToken();
  } catch {
    throw new SignSessionUnverifiedError();
  }
}

export async function readVerifiedSession(): Promise<VerifiedSessionToken> {
  let token: string | null = null;
  let usedGetSession = false;
  const authFn = (authMod as { auth?: unknown }).auth;
  if (typeof authFn === 'function') {
    let clientInstance: AuthSessionClient | null | undefined;
    try {
      clientInstance = (authFn as () => AuthSessionClient | null | undefined)();
    } catch {
      throw new SignSessionUnverifiedError();
    }
    if (clientInstance && typeof clientInstance.getSession === 'function') {
      usedGetSession = true;
      let res: {
        data?: { session?: { access_token?: string | null } | null };
        error?: unknown;
      } | null;
      try {
        res = await clientInstance.getSession();
      } catch {
        throw new SignSessionUnverifiedError();
      }
      if (res?.error) {
        throw new SignSessionUnverifiedError();
      }
      token = res?.data?.session?.access_token ?? null;
    }
  }
  if (!usedGetSession) {
    token = await readFallbackAccessToken();
  }
  if (!token) {
    throw new SignSessionUnverifiedError();
  }
  return { token, sessionId: sessionIdFromToken(token) };
}

export function subscribeSignAuthStateChange(
  onChange: (event: string, sessionId: string | null) => void,
): () => void {
  const authFn = (authMod as { auth?: unknown }).auth;
  if (typeof authFn !== 'function') {
    return () => {};
  }
  let clientInstance: {
    onAuthStateChange?: (
      cb: (event: string, session?: { access_token?: string | null } | null) => void,
    ) => { data?: { subscription?: { unsubscribe?: () => void } } };
  } | null;
  try {
    clientInstance = (authFn as () => typeof clientInstance)();
  } catch {
    return () => {};
  }
  if (!clientInstance || typeof clientInstance.onAuthStateChange !== 'function') {
    return () => {};
  }
  const res = clientInstance.onAuthStateChange((event, session) => {
    if (event === 'INITIAL_SESSION') return;
    const nextSessionId = session?.access_token ? sessionIdFromToken(session.access_token) : null;
    onChange(event, nextSessionId);
  });
  return () => {
    try {
      res?.data?.subscription?.unsubscribe?.();
    } catch {
      // Ignore cleanup failures from mocked or disposed auth clients.
    }
  };
}

async function resolvePinnedRequestHeaders(
  orgSlug: string | null | undefined,
  expectedSessionId?: string | null,
): Promise<Record<string, string>> {
  const { token, sessionId: liveSessionId } = await readVerifiedSession();
  if (expectedSessionId !== undefined) {
    if (expectedSessionId) {
      if (!liveSessionId) {
        throw new SignSessionUnverifiedError();
      }
      if (liveSessionId !== expectedSessionId) {
        throw new SignSessionMismatchError();
      }
    } else if (liveSessionId !== null) {
      throw new SignSessionMismatchError();
    }
  }
  const resolvedOrg = orgSlug === undefined ? getCurrentOrg() : orgSlug;
  return requestHeaders(token, resolvedOrg);
}

export async function fetchUserScopeForSession(
  targetSlug: string,
  expectedSessionId?: string | null,
): Promise<{ orgId: string | null; userId: string | null; sessionId: string | null } | null> {
  const before = await readVerifiedSession();
  if (expectedSessionId && before.sessionId !== expectedSessionId) {
    return null;
  }
  const rpcUrl = `${serverOrigin(true)}/api/rpc`;
  const meClient = createORPCClient<ContractRouterClient<typeof contract>>(
    new RPCLink({ url: rpcUrl, headers: () => requestHeaders(before.token, null) }),
  );
  const me = await meClient.me.get();
  let orgId = me.orgs.find((o) => o.slug === targetSlug)?.orgId ?? null;
  if (!orgId && targetSlug && (!getCurrentOrg() || getCurrentOrg() === targetSlug)) {
    const orgClient = createORPCClient<ContractRouterClient<typeof contract>>(
      new RPCLink({ url: rpcUrl, headers: () => requestHeaders(before.token, targetSlug) }),
    );
    const orgDetail = await orgClient.org.get();
    orgId = orgDetail?.slug === targetSlug ? orgDetail.orgId : null;
  }
  const after = await readVerifiedSession();
  if (after.sessionId !== before.sessionId || (expectedSessionId && after.sessionId !== expectedSessionId)) {
    return null;
  }
  return {
    userId: me.userId ?? null,
    orgId,
    sessionId: after.sessionId,
  };
}

function resolveScopedSignClient(
  orgSlug?: string | null,
  expectedSessionId?: string | null,
): ContractRouterClient<typeof contract> {
  const resolvedOrg = orgSlug === undefined ? getCurrentOrg() : orgSlug;
  if (expectedSessionId !== undefined) {
    return createORPCClient<ContractRouterClient<typeof contract>>(
      new RPCLink({
        url: `${serverOrigin(true)}/api/rpc`,
        headers: () => resolvePinnedRequestHeaders(resolvedOrg, expectedSessionId),
      }),
    );
  }
  return orgSlug && typeof clientForOrg === 'function' ? clientForOrg(orgSlug) : client;
}

export async function uploadSignPdf(
  file: File,
  orgSlug?: string | null,
  expectedSessionId?: string | null,
): Promise<{ fileId: string }> {
  if (expectedSessionId === undefined) {
    const result = await uploadFiles([file], 'sign_document', orgSlug);
    const uploaded = result.files[0];
    if (!uploaded) throw new Error('UPLOAD_FAILED');
    return { fileId: uploaded.fileId };
  }
  const resolvedOrg = orgSlug === undefined ? getCurrentOrg() : orgSlug;
  const uploadsMode = typeof authMod.getConfig === 'function' ? authMod.getConfig().uploads : 'local';
  if (uploadsMode === 'presigned') {
    const grantHeaders = await resolvePinnedRequestHeaders(resolvedOrg, expectedSessionId);
    const grantRes = await fetch(apiUrl('/api/files/uploads'), {
      method: 'POST',
      headers: { ...grantHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'sign_document' }),
    });
    if (!grantRes.ok) throw await apiErrorFromResponse(grantRes);
    const grant = (await grantRes.json()) as {
      uploadId: string;
      url: string;
      fields: Record<string, string>;
    };
    await resolvePinnedRequestHeaders(resolvedOrg, expectedSessionId);
    const bucketForm = new FormData();
    for (const [name, value] of Object.entries(grant.fields)) bucketForm.append(name, value);
    bucketForm.append('file', file);
    const stored = await fetch(grant.url, { method: 'POST', body: bucketForm, credentials: 'omit' }).catch(() => null);
    if (!stored?.ok) {
      throw new ClientError('inbox.storageUploadFailed', (t) => t('inbox.storageUploadFailed', { name: file.name }));
    }
    const completed = await retryWhileBusy(async () => {
      const completeHeaders = await resolvePinnedRequestHeaders(resolvedOrg, expectedSessionId);
      const res = await fetch(apiUrl(`/api/files/uploads/${grant.uploadId}/complete`), {
        method: 'POST',
        headers: { ...completeHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ filename: file.name, purpose: 'sign_document' }),
      });
      if (!res.ok) throw await apiErrorFromResponse(res);
      return (await res.json()) as { fileId: string };
    });
    if (!completed.fileId) throw new Error('UPLOAD_FAILED');
    return { fileId: completed.fileId };
  }
  const data = await retryWhileBusy(async () => {
    const headers = await resolvePinnedRequestHeaders(resolvedOrg, expectedSessionId);
    const form = new FormData();
    form.append('purpose', 'sign_document');
    form.append('file', file);
    const res = await fetch(apiUrl('/api/files'), { method: 'POST', headers, body: form });
    if (!res.ok) throw await apiErrorFromResponse(res);
    return (await res.json()) as { files: Array<{ fileId: string }> };
  });
  const uploaded = data.files[0];
  if (!uploaded) throw new Error('UPLOAD_FAILED');
  return { fileId: uploaded.fileId };
}

export async function convertSignDocx(file: File, orgSlug?: string | null): Promise<SignDocxConvertCompletedResult> {
  if (file.size === 0) {
    throw new ClientError('sign.docxEmpty', (t) => t('sign.docxEmpty'));
  }
  if (file.size > SIGN_DOCX_MAX_BYTES) {
    throw new ClientError('sign.docxTooLarge', (t) => t('sign.docxTooLarge'));
  }
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (looksLikeOle2Bytes(head)) {
    throw new ClientError('sign.docxOle2Unsupported', (t) => t('sign.docxOle2Unsupported'));
  }
  if (!looksLikeZipBytes(head)) {
    throw new ClientError('sign.docxInvalidType', (t) => t('sign.docxInvalidType'));
  }

  const form = new FormData();
  form.append('file', file, file.name || 'hop-dong.docx');

  const orgOpt = { orgSlug: orgSlug === undefined ? getCurrentOrg() : orgSlug };
  const initialRes = await retryWhileBusy(() =>
    apiFetch('/api/sign/convert-docx', {
      method: 'POST',
      body: form,
      ...orgOpt,
    }),
  );
  let payload = (await initialRes.json()) as SignDocxConvertHttpResponse;
  if (payload.status === 'completed') return payload;

  const baseName = (file.name.split(/[\\/]/).pop() ?? '').replace(/\.(docx|pdf)$/i, '').trim() || 'hop-dong';
  const pdfHintName = `${baseName}.pdf`;
  const pollPath = `/api/sign/convert-docx/${encodeURIComponent(payload.jobId)}?filename=${encodeURIComponent(pdfHintName)}`;
  const deadline = Date.now() + SIGN_DOCX_POLL_TIMEOUT_MS;
  let lastTransientError: unknown = null;

  for (let attempt = 0; attempt < 90; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(SIGN_DOCX_POLL_INTERVAL_MS, remaining)));
    const remainingForFetch = deadline - Date.now();
    if (remainingForFetch <= 0) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingForFetch);
    try {
      const pollRes = await apiFetch(pollPath, { ...orgOpt, signal: controller.signal });
      lastTransientError = null;
      payload = (await pollRes.json()) as SignDocxConvertHttpResponse;
      if (payload.status === 'completed') return payload;
    } catch (error) {
      if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') {
        break;
      }
      if (!isRetryableDocxPollError(error)) {
        throw error;
      }
      lastTransientError = error;
    } finally {
      clearTimeout(timer);
    }
  }

  if (lastTransientError !== null) {
    throw lastTransientError;
  }
  throw new ClientError('sign.docxTimedOut', (t) => t('sign.docxTimedOut'));
}

export type { SignDriveImportCompletedResult };

const DRIVE_IMPORT_POLL_INTERVAL_MS = 1_000;
const DRIVE_IMPORT_TIMEOUT_MS = 90_000;

export async function importSignFromGoogleDrive(fileId: string): Promise<SignDriveImportCompletedResult> {
  const started: SignDriveImportResult = await client.sign.driveImport.start({ fileId });
  if (started.status === 'completed') return started;

  const jobId = started.jobId;
  const deadline = Date.now() + DRIVE_IMPORT_TIMEOUT_MS;
  let lastTransientError: unknown = null;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(DRIVE_IMPORT_POLL_INTERVAL_MS, Math.max(1, remaining))));
    try {
      const payload = await client.sign.driveImport.status({ jobId });
      lastTransientError = null;
      if (payload.status === 'completed') return payload;
    } catch (error) {
      const status =
        error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
          ? (error as { status: number }).status
          : null;
      if (status !== null && status >= 400 && status < 500 && status !== 429) {
        throw error;
      }
      lastTransientError = error;
    }
  }

  if (lastTransientError !== null) throw lastTransientError;
  throw new ClientError('sign.driveImportTimedOut', (t) => t('sign.driveImportTimedOut'));
}

export async function downloadSignFile(fileId: string): Promise<Blob> {
  return fetchFile(fileId);
}

export async function downloadSignPdfBytes(fileId: string): Promise<Uint8Array> {
  const blob = await fetchFile(fileId);
  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
}

const EXPORT_BUSY_DELAYS_MS = [2_000, 2_000, 4_000] as const;

export async function downloadSignEnvelopeDossierZip(
  envelopeId: string,
  orgSlug?: string | null,
): Promise<Blob> {
  const response = await retryWhileBusy(
    () =>
      apiFetch(
        `/api/sign/envelopes/${encodeURIComponent(envelopeId)}/dossier.zip`,
        orgSlug === undefined ? {} : { orgSlug },
      ),
    EXPORT_BUSY_DELAYS_MS,
    undefined,
    ['EXPORT_BUSY'],
  );
  return response.blob();
}

export async function downloadSignEnvelopeKycAuditPdf(
  envelopeId: string,
  locale?: 'vi' | 'en',
  orgSlug?: string | null,
): Promise<Blob> {
  const qs = locale ? `?locale=${encodeURIComponent(locale)}` : '';
  const response = await retryWhileBusy(
    () =>
      apiFetch(
        `/api/sign/envelopes/${encodeURIComponent(envelopeId)}/kyc-audit.pdf${qs}`,
        orgSlug === undefined ? {} : { orgSlug },
      ),
    EXPORT_BUSY_DELAYS_MS,
    undefined,
    ['EXPORT_BUSY'],
  );
  return response.blob();
}

export async function downloadSignAuditDossierZip(
  filters: SignDossierFilterInput = {},
  orgSlug?: string | null,
): Promise<Blob> {
  const params = new URLSearchParams();
  if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) params.set('dateTo', filters.dateTo);
  if (filters.status) params.set('status', filters.status);
  if (filters.search) params.set('search', filters.search);
  if (filters.includeConfidential === true) params.set('includeConfidential', 'true');
  const qs = params.toString();
  const path = qs ? `/api/sign/audit-dossier.zip?${qs}` : '/api/sign/audit-dossier.zip';
  const response = await retryWhileBusy(
    () => apiFetch(path, orgSlug === undefined ? {} : { orgSlug }),
    EXPORT_BUSY_DELAYS_MS,
    undefined,
    ['EXPORT_BUSY'],
  );
  return response.blob();
}

export const signApi = {
  listEnvelopes: (
    input: {
      status?: SignEnvelopeStatus;
      folderId?: string;
      unfiled?: boolean;
      starredOnly?: boolean;
      stuckViewed48h?: boolean;
      search?: string;
      limit?: number;
      offset?: number;
    } = {},
  ) => client.sign.envelope.list(input),
  getEnvelopePulse: (input: SignEnvelopePulseInput = {}): Promise<SignEnvelopePulseResult> =>
    client.sign.envelope.pulse(input),
  getAnalyticsSummary: (
    input: SignAnalyticsSummaryInput = {},
  ): Promise<SignAnalyticsSummaryResult> => client.sign.analytics.summary(input),
  getSignerProgress: (
    input: SignEnvelopeSignerProgressInput = {},
  ): Promise<SignEnvelopeSignerProgressResult> => client.sign.envelope.signer_progress(input),
  getFieldResponses: (
    input: SignEnvelopeFieldResponsesInput = {},
  ): Promise<SignEnvelopeFieldResponsesResult> => client.sign.envelope.field_responses(input),
  getEnvelope: (
    envelopeId: string,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => resolveScopedSignClient(orgSlug, expectedSessionId).sign.envelope.get({ envelopeId }),
  getEnvelopeEvents: (envelopeId: string) => client.sign.envelope.events({ envelopeId }),
  verifyEnvelope: (envelopeId: string) => client.sign.envelope.verify({ envelopeId }),
  createEnvelope: (
    input: {
      title: string;
      subject?: string;
      message?: string;
      routingMode: SignRoutingMode;
      allowDelegation?: boolean;
      sourceFileId: string;
      sourceDocxSha256?: string;
      expiresAt?: string | null;
      autoRemindBeforeExpiry?: boolean;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => {
    const resolvedOrg = orgSlug === undefined ? getCurrentOrg() : orgSlug;
    const scopedClient =
      expectedSessionId !== undefined
        ? createORPCClient<ContractRouterClient<typeof contract>>(
            new RPCLink({
              url: `${serverOrigin(true)}/api/rpc`,
              headers: () => resolvePinnedRequestHeaders(resolvedOrg, expectedSessionId),
            }),
          )
        : orgSlug && typeof clientForOrg === 'function'
          ? clientForOrg(orgSlug)
          : client;
    return scopedClient.sign.envelope.create({
      ...input,
      sourceKind: 'standalone',
      idempotencyKey: crypto.randomUUID(),
    });
  },
  archiveExternalEnvelope: (input: {
    title: string;
    sourceFileId: string;
    signedAt?: string | null;
    folderId?: string | null;
    notes?: string | null;
  }) =>
    client.sign.envelope.archive_external({
      ...input,
      idempotencyKey: crypto.randomUUID(),
    }),
  updateEnvelope: (input: {
    envelopeId: string;
    expectedVersion?: number;
    title?: string;
    subject?: string | null;
    message?: string | null;
    routingMode?: SignRoutingMode;
    allowDelegation?: boolean;
    expiresAt?: string | null;
    autoRemindBeforeExpiry?: boolean;
  }) => client.sign.envelope.update({ ...input, idempotencyKey: crypto.randomUUID() }),
  setEnvelopeSharedSummary: (input: {
    envelopeId: string;
    shareSummaryWithSigners: boolean;
    sharedSummary: SignSharedSummary | null;
    expectedVersion?: number;
  }) => client.sign.envelope.shared_summary_set({ ...input, idempotencyKey: crypto.randomUUID() }),
  prepEnvelopePages: (input: {
    envelopeId: string;
    documentId?: string | null;
    pages: Array<{ sourcePage: number; rotateDeg: 0 | 90 | 180 | 270 }>;
    confirmDropAffectedFields?: boolean;
  }) => client.sign.envelope.prep_pages({ ...input, idempotencyKey: crypto.randomUUID() }),
  sendEnvelope: (
    envelopeId: string,
    options?: Omit<SignEnvelopeSendInput, 'envelopeId'>,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) =>
    resolveScopedSignClient(orgSlug, expectedSessionId).sign.envelope.send({
      envelopeId,
      ...(options?.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : {}),
      ...(options?.expectedScheduledSendAt !== undefined
        ? { expectedScheduledSendAt: options.expectedScheduledSendAt }
        : {}),
      ...(options?.requireScheduledSend !== undefined ? { requireScheduledSend: options.requireScheduledSend } : {}),
    }),
  remindEnvelope: (
    envelopeId: string,
    signerId?: string,
    options?: { subject?: string | null; message?: string | null },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) =>
    resolveScopedSignClient(orgSlug, expectedSessionId).sign.envelope.remind({
      envelopeId,
      ...(signerId ? { signerId } : {}),
      ...(options?.subject !== undefined ? { subject: options.subject } : {}),
      ...(options?.message !== undefined ? { message: options.message } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  getReminderSettings: (): Promise<SignReminderSettingsGetResult> => client.sign.reminderSettings.get(),
  saveReminderSettings: (
    input: Omit<SignReminderSettingsSaveInput, 'idempotencyKey'>,
  ): Promise<SignReminderSettingsSaveResult> =>
    client.sign.reminderSettings.save({ ...input, idempotencyKey: crypto.randomUUID() }),
  resetReminderSettings: (): Promise<SignReminderSettingsResetResult> =>
    client.sign.reminderSettings.reset({ idempotencyKey: crypto.randomUUID() }),
  setEnvelopeReminderSchedule: (
    input: Omit<SignEnvelopeReminderScheduleSetInput, 'idempotencyKey'>,
  ): Promise<SignEnvelopeReminderScheduleSetResult> =>
    client.sign.envelope.reminder_schedule_set({ ...input, idempotencyKey: crypto.randomUUID() }),
  // eSign Slice 81 (#8503): schedule a draft to send later, change the time, or cancel it.
  scheduleEnvelopeSend: (
    input: Omit<SignEnvelopeScheduleSendInput, 'idempotencyKey'>,
  ): Promise<SignEnvelopeScheduleSendResult> =>
    client.sign.envelope.schedule_send({ ...input, idempotencyKey: crypto.randomUUID() }),
  cancelEnvelopeScheduledSend: (
    input: Omit<SignEnvelopeCancelScheduledSendInput, 'idempotencyKey'>,
  ): Promise<SignEnvelopeCancelScheduledSendResult> =>
    client.sign.envelope.cancel_scheduled_send({ ...input, idempotencyKey: crypto.randomUUID() }),
  extendEnvelopeExpiry: (
    input: Omit<SignEnvelopeExtendExpiryInput, 'idempotencyKey'>,
  ): Promise<SignEnvelopeExtendExpiryResult> =>
    client.sign.envelope.extendExpiry({ ...input, idempotencyKey: crypto.randomUUID() }),
  voidEnvelope: (envelopeId: string, reason?: string) =>
    client.sign.envelope.void({ envelopeId, ...(reason ? { reason } : {}), idempotencyKey: crypto.randomUUID() }),
  acknowledgeDecline: (envelopeId: string) =>
    client.sign.envelope.acknowledge_decline({ envelopeId, idempotencyKey: crypto.randomUUID() }),
  addEnvelopeDocument: (
    input: {
      envelopeId: string;
      sourceFileId: string;
      title?: string;
      sourceDocxSha256?: string;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => {
    const resolvedOrg = orgSlug === undefined ? getCurrentOrg() : orgSlug;
    const scopedClient =
      expectedSessionId !== undefined
        ? createORPCClient<ContractRouterClient<typeof contract>>(
            new RPCLink({
              url: `${serverOrigin(true)}/api/rpc`,
              headers: () => resolvePinnedRequestHeaders(resolvedOrg, expectedSessionId),
            }),
          )
        : orgSlug && typeof clientForOrg === 'function'
          ? clientForOrg(orgSlug)
          : client;
    return scopedClient.sign.envelope.document.add({ ...input, idempotencyKey: crypto.randomUUID() });
  },
  removeEnvelopeDocument: (input: { envelopeId: string; documentId: string }) =>
    client.sign.envelope.document.remove({ ...input, idempotencyKey: crypto.randomUUID() }),
  reorderEnvelopeDocuments: (input: { envelopeId: string; documentIds: string[] }) =>
    client.sign.envelope.document.reorder({ ...input, idempotencyKey: crypto.randomUUID() }),
  checkPacketConsistency: (input: SignPacketConsistencyCheckInput): Promise<SignPacketConsistencyCheckResult> =>
    client.sign.packet.consistency_check(input),
  addSigner: (
    input: {
      envelopeId: string;
      routingOrder?: number;
      signerRole: SignSignerRole;
      roleLabel?: string;
      name: string;
      email?: string | null | undefined;
      phone?: string | null | undefined;
      deliveryMode: SignDeliveryMode;
      requireEmailOtp: boolean;
      passcode?: string | null;
      passcodeHint?: string | null;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => {
    const resolvedOrg = orgSlug === undefined ? getCurrentOrg() : orgSlug;
    const scopedClient =
      expectedSessionId !== undefined
        ? createORPCClient<ContractRouterClient<typeof contract>>(
            new RPCLink({
              url: `${serverOrigin(true)}/api/rpc`,
              headers: () => resolvePinnedRequestHeaders(resolvedOrg, expectedSessionId),
            }),
          )
        : orgSlug && typeof clientForOrg === 'function'
          ? clientForOrg(orgSlug)
          : client;
    return scopedClient.sign.signer.add({ ...input, idempotencyKey: crypto.randomUUID() });
  },
  removeSigner: (
    envelopeId: string,
    signerId: string,
    options?: { onlyIfNoFields?: boolean },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) =>
    resolveScopedSignClient(orgSlug, expectedSessionId).sign.signer.remove({
      envelopeId,
      signerId,
      ...(options?.onlyIfNoFields !== undefined ? { onlyIfNoFields: options.onlyIfNoFields } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  reorderSigners: (envelopeId: string, orders: Array<{ signerId: string; routingOrder: number }>) =>
    client.sign.signer.reorder({ envelopeId, orders, idempotencyKey: crypto.randomUUID() }),
  createSignerLink: (envelopeId: string, signerId: string, expiresInHours?: number) =>
    client.sign.signer.create_link({ envelopeId, signerId, ...(expiresInHours ? { expiresInHours } : {}) }),
  listSignerDirectory: (input: { search?: string; limit?: number } = {}): Promise<SignSignerDirectoryResult> =>
    client.sign.signer.directory(input),
  correctSignerRecipient: (input: {
    envelopeId: string;
    signerId: string;
    name: string;
    email?: string | null;
    phone?: string | null;
    deliveryMode: SignDeliveryMode;
    requireEmailOtp?: boolean;
  }) => client.sign.signer.correct_recipient(input),
  startInPersonSigning: (envelopeId: string, signerId: string, expiresInMinutes?: number) =>
    client.sign.signer.start_in_person({ envelopeId, signerId, ...(expiresInMinutes ? { expiresInMinutes } : {}) }),
  getInPersonStatus: (envelopeId: string, signerId: string): Promise<SignInPersonStatusOutput> =>
    client.sign.signer.in_person_status({ envelopeId, signerId }),
  startSelfSign: (envelopeId: string, signerId: string) =>
    client.sign.signer.start_self_sign({ envelopeId, signerId }),
  setFields: (
    envelopeId: string,
    fields: Array<{
      documentId?: string | null;
      signerId: string;
      fieldKey?: string | null;
      fieldType: SignFieldType;
      pageNumber: number;
      xNorm: number;
      yNorm: number;
      wNorm: number;
      hNorm: number;
      label?: string;
      required: boolean;
      proposedByAi: boolean;
      fontSizePt?: number;
      options?: string[] | SignPricingTableConfig | null;
      condition?: SignFieldCondition | null;
      formula?: SignFieldFormula | null;
      validation?: SignFieldValidation | null;
      prefillValue?: string | null;
    }>,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) =>
    resolveScopedSignClient(orgSlug, expectedSessionId).sign.field.set({
      envelopeId,
      fields,
      idempotencyKey: crypto.randomUUID(),
    }),
  suggestAiLogic: (envelopeId: string): Promise<SignAiSuggestLogicResult> =>
    client.sign.ai.suggest_logic({ envelopeId }),
  analyzeAi: async (
    envelopeId: string,
    pages?: ReadonlyArray<{ page: number; text: string }>,
    expectedSourceSha256?: string,
  ): Promise<SignAiAnalysis | null> => {
    const res = await client.sign.ai.analyze({
      envelopeId,
      ...(expectedSourceSha256 ? { expectedSourceSha256 } : {}),
      ...(pages && pages.length > 0 ? { pages: [...pages] } : {}),
    });
    return normalizeAiAnalysis(res);
  },
  getAiAnalysis: async (envelopeId: string): Promise<SignAiAnalysis | null> => {
    return normalizeAiAnalysis(await client.sign.ai.get({ envelopeId }));
  },
  comparePdfVersions: (input: SignDiffCompareInput): Promise<SignDiffCompareResult> =>
    client.sign.diff.compare(input),
  proposeContractClauses: (input: SignDrafterProposeInput): Promise<SignDrafterProposeResult> =>
    client.sign.drafter.proposeClauses(input),
  prefillFromBrief: (input: SignDrafterPrefillFromBriefInput): Promise<SignDrafterPrefillFromBriefResult> =>
    client.sign.drafter.prefillFromBrief(input),
  renderStarterContractPdf: (
    input: SignContractDraftVariables,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ): Promise<SignDrafterRenderPdfResult> =>
    resolveScopedSignClient(orgSlug, expectedSessionId).sign.drafter.renderPdf(input),
  renderFollowupPdf: (
    input: SignFollowupRenderPdfInput,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ): Promise<SignDrafterRenderPdfResult> =>
    resolveScopedSignClient(orgSlug, expectedSessionId).sign.drafter.renderFollowupPdf(input),
  proposeFollowupDraft: (input: SignFollowupDraftAiInput): Promise<SignFollowupDraftAiResult> =>
    client.sign.drafter.proposeFollowup(input),
  createFollowupEnvelope: (
    input: {
      parentEnvelopeId: string;
      relationshipKind: SignFollowupRelationshipKind;
      title: string;
      subject?: string | null | undefined;
      message?: string | null | undefined;
      sourceFileId: string;
      sourceDocxSha256?: string | undefined;
      copySigners?: boolean | undefined;
      routingMode?: SignRoutingMode | undefined;
      allowDelegation?: boolean | undefined;
      autoRemindBeforeExpiry?: boolean | undefined;
      expiresAt?: string | null | undefined;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) =>
    resolveScopedSignClient(orgSlug, expectedSessionId).sign.envelope.create_followup({
      ...input,
      idempotencyKey: crypto.randomUUID(),
    }),
  createRevisionEnvelope: (input: {
    parentEnvelopeId: string;
    title?: string | undefined;
    subject?: string | null | undefined;
    message?: string | null | undefined;
    sourceFileId?: string | undefined;
    sourceDocxSha256?: string | undefined;
    voidParent?: boolean | undefined;
    expiresAt?: string | null | undefined;
  }): Promise<SignEnvelopeCreateRevisionResult> =>
    client.sign.envelope.create_revision({ ...input, idempotencyKey: crypto.randomUUID() }),
  duplicateEnvelope: (
    input: {
      envelopeId: string;
      title?: string | undefined;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ): Promise<SignEnvelopeDuplicateResult> =>
    resolveScopedSignClient(orgSlug, expectedSessionId).sign.envelope.duplicate({
      ...input,
      idempotencyKey: crypto.randomUUID(),
    }),
  listEnvelopeComments: (envelopeId: string): Promise<{ comments: readonly SignEnvelopeCommentRecord[] }> =>
    client.sign.comment.list({ envelopeId }),
  replyEnvelopeComment: (input: {
    envelopeId: string;
    parentCommentId: string;
    body: string;
    proposedByAi?: boolean | undefined;
  }): Promise<SignCommentReplyResult> =>
    client.sign.comment.reply({ ...input, idempotencyKey: crypto.randomUUID() }),
  resolveEnvelopeComment: (input: {
    envelopeId: string;
    commentId: string;
  }): Promise<SignCommentResolveResult> =>
    client.sign.comment.resolve({ ...input, idempotencyKey: crypto.randomUUID() }),
  draftCommentReply: (input: {
    envelopeId: string;
    commentId: string;
    language?: 'vi' | 'en' | undefined;
    pages?: Array<{ page: number; text: string }> | undefined;
  }): Promise<SignCommentDraftReplyResult> => client.sign.comment.draft_reply(input),
  listChangeRequests: (envelopeId: string): Promise<SignEnvelopeChangeRequestsListResult> =>
    client.sign.changeRequest.list({ envelopeId }),
  resolveChangeRequest: (input: {
    envelopeId: string;
    requestId: string;
    status: SignChangeRequestResolveStatus;
  }): Promise<SignEnvelopeChangeRequestResolveResult> =>
    client.sign.changeRequest.resolve({ ...input, idempotencyKey: crypto.randomUUID() }),
  summarizeChangeRequests: (input: {
    envelopeId: string;
    language?: 'vi' | 'en' | undefined;
  }): Promise<SignEnvelopeChangeRequestsSummarizeResult> =>
    client.sign.changeRequest.summarize(input),
  getEnvelopeLineage: (envelopeId: string): Promise<SignEnvelopeLineageResult> =>
    client.sign.envelope.lineage({ envelopeId }),
  getCounterpartyLineage: (input: { search?: string | undefined; limit?: number | undefined } = {}): Promise<SignCounterpartyLineageResult> =>
    client.sign.envelope.counterparty_lineage(input),
  lookupCounterpartyMst: (taxCode: string): Promise<SignCounterpartyMstLookupResult> =>
    client.sign.counterparty.lookup_mst({ taxCode }),
  starterCatalog: (): Promise<SignStarterCatalogResult> => client.sign.template.starterCatalog(),
  installStarter: (input: SignTemplateInstallStarterInput): Promise<SignTemplateInstallStarterResult> =>
    client.sign.template.installStarter(input),
  listStarterTemplates: (
    input: { category?: SignVnSmeStarterCategory | undefined } = {},
  ): Promise<SignTemplateListStartersResult> => client.sign.template.list_starters(input),
  installVnSmeStarter: (
    input: SignTemplateInstallStarterRpcInput,
  ): Promise<SignTemplateInstallStarterCommandResult> =>
    client.sign.template.install_starter({
      ...input,
      idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
    }),
  listTemplates: (input: { status?: SignTemplateStatus; query?: string; limit?: number } = {}) =>
    client.sign.template.list(input),
  getTemplate: (
    templateId: string,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => resolveScopedSignClient(orgSlug, expectedSessionId).sign.template.get({ templateId }),
  createTemplate: (input: {
    title: string;
    description?: string | null;
    routingMode?: SignRoutingMode;
    allowDelegation?: boolean;
    subject?: string | null;
    message?: string | null;
    expiresInHours?: number | null;
    sourceFileId?: string;
    sourceEnvelopeId?: string;
    sourceTemplateId?: string;
    sourceDocxFileId?: string;
    sourceDocxSha256?: string;
    copyRolesAndFields?: boolean;
    copyFieldLogic?: boolean;
    status?: 'draft' | 'active';
  }) => client.sign.template.create({ ...input, idempotencyKey: crypto.randomUUID() }),
  createTemplateFromEnvelope: (input: {
    envelopeId: string;
    title?: string;
    description?: string | null;
    routingMode?: SignRoutingMode;
    allowDelegation?: boolean;
    subject?: string | null;
    message?: string | null;
    expiresInHours?: number | null;
    roleLabelStyle?: 'party_vi' | 'signer_en';
    status?: 'draft' | 'active';
  }) => client.sign.template.create_from_envelope({ ...input, idempotencyKey: crypto.randomUUID() }),
  duplicateTemplate: (input: {
    sourceTemplateId: string;
    title: string;
    description?: string | null;
    routingMode?: SignRoutingMode;
    allowDelegation?: boolean;
    subject?: string | null;
    message?: string | null;
    expiresInHours?: number | null;
    copyRolesAndFields?: boolean;
    copyFieldLogic?: boolean;
    status?: 'draft' | 'active';
  }) => client.sign.template.create({ ...input, idempotencyKey: crypto.randomUUID() }),
  updateTemplate: (input: {
    templateId: string;
    title?: string;
    description?: string | null;
    routingMode?: SignRoutingMode;
    subject?: string | null;
    message?: string | null;
    expiresInHours?: number | null;
    sourceFileId?: string;
    sourceDocxFileId?: string;
    sourceDocxSha256?: string;
    status?: 'draft' | 'active';
  }) => client.sign.template.update({ ...input, idempotencyKey: crypto.randomUUID() }),
  setTemplateSharedSummary: (input: {
    templateId: string;
    shareSummaryWithSigners: boolean;
    sharedSummary: SignSharedSummary | null;
  }) => client.sign.template.shared_summary_set({ ...input, idempotencyKey: crypto.randomUUID() }),
  setTemplateRoles: (
    templateId: string,
    roles: Array<{
      id?: string;
      roleKey: string;
      signerRole: SignSignerRole;
      roleLabel: string;
      routingOrder: number;
      deliveryMode: SignDeliveryMode;
      requireEmailOtp: boolean;
      fixedUserId?: string | null;
    }>,
    routingMode?: SignRoutingMode,
  ) =>
    client.sign.template.roles_set({
      templateId,
      roles,
      ...(routingMode !== undefined ? { routingMode } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  setTemplateFields: (
    templateId: string,
    fields: Array<{
      templateRoleId?: string;
      roleKey?: string;
      docIndex?: number;
      fieldKey?: string | null;
      fieldType: SignFieldType;
      pageNumber: number;
      xNorm: number;
      yNorm: number;
      wNorm: number;
      hNorm: number;
      label?: string | null;
      required: boolean;
      fontSizePt?: number | null;
      options?: string[] | SignPricingTableConfig | null;
      condition?: SignFieldCondition | null;
      formula?: SignFieldFormula | null;
      validation?: SignFieldValidation | null;
    }>,
  ) => client.sign.template.fields_set({ templateId, fields, idempotencyKey: crypto.randomUUID() }),
  addTemplateDocument: (input: {
    templateId: string;
    sourceFileId: string;
    title?: string;
    sourceDocxFileId?: string;
    sourceDocxSha256?: string;
  }) => client.sign.template.document.add({ ...input, idempotencyKey: crypto.randomUUID() }),
  removeTemplateDocument: (input: { templateId: string; documentId: string }) =>
    client.sign.template.document.remove({ ...input, idempotencyKey: crypto.randomUUID() }),
  reorderTemplateDocuments: (input: { templateId: string; documentIds: string[] }) =>
    client.sign.template.document.reorder({ ...input, idempotencyKey: crypto.randomUUID() }),
  archiveTemplate: (templateId: string) =>
    client.sign.template.archive({ templateId, idempotencyKey: crypto.randomUUID() }),
  instantiateTemplate: (input: {
    templateId: string;
    title?: string;
    subject?: string | null;
    message?: string | null;
    sourceKind?:
      | 'standalone'
      | 'crm_quote'
      | 'crm_order'
      | 'hr_contract'
      | 'project_acceptance'
      | 'meeting_minutes'
      | 'external_archived';
    sourceId?: string | null;
    expiresAt?: string | null;
    autoSend?: boolean;
    recipients: Array<{
      roleKey: string;
      name: string;
      email?: string | null;
      phone?: string | null;
      deliveryMode?: SignDeliveryMode;
      requireEmailOtp?: boolean;
    }>;
    mergeValues?: Record<string, string>;
    quoteItems?: SignQuoteTableRowInput[];
    quoteCurrency?: string;
  },
  orgSlug?: string | null,
  expectedSessionId?: string | null,
  ) => resolveScopedSignClient(orgSlug, expectedSessionId).sign.template.instantiate(input),
  prefillTemplateVariables: (input: SignTemplatePrefillInput): Promise<SignTemplatePrefillResult> =>
    client.sign.template.prefill(input),
  setTemplateDirectLink: (input: {
    templateId: string;
    enabled: boolean;
    requireEmailOtp?: boolean;
    listedOnPublicHub?: boolean;
    maxUses?: number | null;
    expiresAt?: string | null;
    intakeSchema?: SignDirectIntakeField[] | null;
  }) => client.sign.template.direct_link_set(input),
  rotateTemplateDirectLink: (input: {
    templateId: string;
    requireEmailOtp?: boolean;
    listedOnPublicHub?: boolean;
    maxUses?: number | null;
    expiresAt?: string | null;
    intakeSchema?: SignDirectIntakeField[] | null;
  }) => client.sign.template.direct_link_rotate(input),
  getCaSettings: () => client.sign.ca.settings(),
  saveCaConnection: (input: {
    provider: SignCaProvider;
    label: string;
    certRef?: string;
    status?: SignCaConnectionStatus;
    credentials?: SignCaCredentialsInput;
  }) => client.sign.ca.save_connection({ status: 'active', ...input }),
  disableCaConnection: (connectionId: string) => client.sign.ca.disable_connection({ connectionId }),
  testCaConnection: (connectionId: string) => client.sign.ca.test_connection({ connectionId }),
  verifyMisaCaOtp: (input: { connectionId: string; otp: string; challengeId?: string }) =>
    client.sign.ca.verify_misa_otp(input),
  getMemberCaSettings: () => client.sign.ca.member_settings(),
  saveMemberCaConnection: (input: {
    provider: SignCaProvider;
    label: string;
    certRef?: string;
    status?: SignCaConnectionStatus;
    credentials?: SignCaCredentialsInput;
  }) => client.sign.ca.member_save_connection({ status: 'active', ...input }),
  disableMemberCaConnection: (connectionId: string) => client.sign.ca.member_disable_connection({ connectionId }),
  testMemberCaConnection: (connectionId: string) => client.sign.ca.member_test_connection({ connectionId }),
  verifyMemberMisaCaOtp: (input: { connectionId: string; otp: string; challengeId?: string }) =>
    client.sign.ca.member_verify_misa_otp(input),
  listCaRequests: (envelopeId: string) => client.sign.ca.list_requests({ envelopeId }),
  initiateCaRequest: (input: {
    envelopeId: string;
    caScope?: 'org' | 'member';
    caConnectionId?: string;
    memberCaConnectionId?: string;
    signerId?: string;
  }) => client.sign.ca.initiate_request({ ...input, idempotencyKey: crypto.randomUUID() }),
  getObligation: (envelopeId: string) => client.sign.obligation.get({ envelopeId }),
  listRenewalEnvelopes: (input: { limit?: number } = {}) => client.sign.obligation.renewals_list(input),
  listPendingObligationProposals: (input: SignObligationPendingProposalsListInput = {}) =>
    client.sign.obligation.pending_proposals.list(input),
  batchConfirmObligations: (input: {
    items: Array<{
      envelopeId: string;
      counterpartyName?: string | null;
      counterpartyTaxCode?: string | null;
      effectiveDate?: string | null;
      expiryDate?: string | null;
      renewalNoticeDays?: number | null;
      autoRenew?: boolean;
      contractValue?: string | null;
      currency?: string;
      obligations?: Array<{
        id?: string;
        title: string;
        dueDate?: string | null;
        status?: 'pending' | 'completed';
        pageNumber?: number | null;
        quoteExcerpt?: string | null;
        proposedByAi?: boolean;
      }>;
    }>;
  }) => client.sign.obligation.batch_confirm({ ...input, idempotencyKey: crypto.randomUUID() }),
  extractObligations: (
    envelopeId: string,
    pages?: ReadonlyArray<{ page: number; text: string }>,
    visionPages?: ReadonlyArray<SignObligationVisionPageInput>,
  ) =>
    client.sign.obligation.extract({
      envelopeId,
      ...(pages && pages.length > 0 ? { pages: [...pages] } : {}),
      ...(visionPages && visionPages.length > 0 ? { visionPages: [...visionPages] } : {}),
    }),
  upsertObligation: (input: {
    envelopeId: string;
    counterpartyName?: string | null;
    counterpartyTaxCode?: string | null;
    effectiveDate?: string | null;
    expiryDate?: string | null;
    renewalNoticeDays?: number | null;
    autoRenew: boolean;
    contractValue?: string | null;
    currency: string;
    obligations: Array<{
      id?: string;
      title: string;
      dueDate?: string | null;
      status?: 'pending' | 'completed';
      pageNumber?: number | null;
      quoteExcerpt?: string | null;
      proposedByAi?: boolean;
    }>;
  }) => client.sign.obligation.upsert({ ...input, idempotencyKey: crypto.randomUUID() }),
  dismissObligationProposal: (envelopeId: string) =>
    client.sign.obligation.dismiss_proposal({ envelopeId, idempotencyKey: crypto.randomUUID() }),
  completeObligationItem: (envelopeId: string, itemId: string, completed: boolean) =>
    client.sign.obligation.complete_item({ envelopeId, itemId, completed, idempotencyKey: crypto.randomUUID() }),
  listMemberSignatures: () => client.sign.member_signature.list({}),
  upsertMemberSignature: (input: {
    kind: 'signature' | 'initials';
    signatureKind: 'draw' | 'type';
    signatureTypedText?: string | null;
    signaturePngBase64: string;
  }) => client.sign.member_signature.upsert({ ...input, idempotencyKey: crypto.randomUUID() }),
  deleteMemberSignature: (kind: 'signature' | 'initials') =>
    client.sign.member_signature.delete({ kind, idempotencyKey: crypto.randomUUID() }),
  checkSignatureKit: (input: {
    assetKind: 'signature' | 'initials' | 'company_stamp' | 'title_stamp' | 'custom_stamp';
    label?: string | null;
    metrics: {
      widthPx: number;
      heightPx: number;
      byteLength: number;
      transparentRatio: number;
      inkCoverageRatio: number;
      averageInkContrast: number;
      redInkRatio: number;
      minMarginRatio: number;
      clippedEdges: boolean;
    };
    language?: 'vi' | 'en';
    includeAi?: boolean;
  }) => client.sign.member_signature.check_kit(input),
  listStamps: (status?: 'active' | 'archived') =>
    client.sign.stamp.list(status ? { status } : {}),
  createStamp: (input: {
    name: string;
    stampKind: 'company' | 'title' | 'custom';
    fileId?: string | null;
    stampPngBase64: string;
  }) => client.sign.stamp.create({ ...input, idempotencyKey: crypto.randomUUID() }),
  archiveStamp: (stampId: string) =>
    client.sign.stamp.archive({ stampId, idempotencyKey: crypto.randomUUID() }),
  getVaultPortfolioSummary: () => client.sign.vault.portfolio_summary({}),
  searchVault: (input: { question: string; status?: SignEnvelopeStatus; limit?: number }) =>
    client.sign.vault.search(input),
  askVault: (input: { question: string; status?: SignEnvelopeStatus; limit?: number }) =>
    client.sign.vault.ask(input),
  listWebhooks: () => client.sign.webhook.list({}),
  listWebhookDeliveries: (input: { webhookId?: string; limit?: number } = {}) =>
    client.sign.webhook.deliveries(input),
  createWebhook: (input: {
    url: string;
    events: SignWebhookEventType[];
    enabled?: boolean;
  }) => client.sign.webhook.create({ enabled: true, ...input }),
  updateWebhook: (input: {
    webhookId: string;
    url: string;
    events: SignWebhookEventType[];
    enabled: boolean;
  }) => client.sign.webhook.update({ ...input, idempotencyKey: crypto.randomUUID() }),
  rotateWebhookSecret: (webhookId: string) => client.sign.webhook.rotate_secret({ webhookId }),
  deleteWebhook: (webhookId: string) =>
    client.sign.webhook.delete({ webhookId, idempotencyKey: crypto.randomUUID() }),
  pingWebhook: (webhookId: string) =>
    client.sign.webhook.ping({ webhookId, idempotencyKey: crypto.randomUUID() }),
  listPlaybookRules: (input: { activeOnly?: boolean } = {}) =>
    client.sign.playbook.rules_list(input),
  upsertPlaybookRule: (input: {
    ruleId?: string;
    title: string;
    guidance: string;
    severity: SignPlaybookSeverityContract;
    matchKeywords: string[];
    active: boolean;
  }) => client.sign.playbook.rule_upsert({ ...input, idempotencyKey: crypto.randomUUID() }),
  deletePlaybookRule: (ruleId: string) =>
    client.sign.playbook.rule_delete({ ruleId, idempotencyKey: crypto.randomUUID() }),
  seedPlaybookDefaults: () =>
    client.sign.playbook.seed_defaults({ idempotencyKey: crypto.randomUUID() }),
  getPlaybookCheck: (envelopeId: string) =>
    client.sign.playbook.get({ envelopeId }),
  evaluatePlaybook: (input: {
    envelopeId: string;
    useAi: boolean;
    pages?: ReadonlyArray<{ page: number; text: string }>;
  }) =>
    client.sign.playbook.evaluate({
      envelopeId: input.envelopeId,
      useAi: input.useAi,
      ...(input.pages && input.pages.length > 0 ? { pages: [...input.pages] } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  overridePlaybookFinding: (input: {
    envelopeId: string;
    ruleId: string;
    checkRevision: string;
    verdict: SignPlaybookVerdictContract;
    manualNote?: string | null;
  }) => client.sign.playbook.override_finding({ ...input, idempotencyKey: crypto.randomUUID() }),
  listKycChecks: (envelopeId: string) => client.sign.kyc.list({ envelopeId }),
  runKycDeterministic: (input: {
    envelopeId: string;
    fieldId: string;
    expectedEntityName?: string | null;
    expectedTaxCode?: string | null;
    expectedSignerName?: string | null;
    idQrOrText?: string | undefined;
    attachmentPages?: ReadonlyArray<{ page: number; text: string }>;
  }) =>
    client.sign.kyc.run_deterministic({
      envelopeId: input.envelopeId,
      fieldId: input.fieldId,
      ...(input.expectedEntityName !== undefined ? { expectedEntityName: input.expectedEntityName } : {}),
      ...(input.expectedTaxCode !== undefined ? { expectedTaxCode: input.expectedTaxCode } : {}),
      ...(input.expectedSignerName !== undefined ? { expectedSignerName: input.expectedSignerName } : {}),
      ...(input.idQrOrText !== undefined && input.idQrOrText.trim().length > 0
        ? { idQrOrText: input.idQrOrText.trim() }
        : {}),
      ...(input.attachmentPages ? { attachmentPages: [...input.attachmentPages] } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  analyzeKycWithVy: (input: {
    envelopeId: string;
    fieldId: string;
    expectedEntityName?: string | null;
    expectedTaxCode?: string | null;
    expectedSignerName?: string | null;
    attachmentPages?: ReadonlyArray<{ page: number; text: string }>;
  }) =>
    client.sign.kyc.analyze({
      envelopeId: input.envelopeId,
      fieldId: input.fieldId,
      ...(input.expectedEntityName !== undefined ? { expectedEntityName: input.expectedEntityName } : {}),
      ...(input.expectedTaxCode !== undefined ? { expectedTaxCode: input.expectedTaxCode } : {}),
      ...(input.expectedSignerName !== undefined ? { expectedSignerName: input.expectedSignerName } : {}),
      ...(input.attachmentPages && input.attachmentPages.length > 0
        ? { attachmentPages: [...input.attachmentPages] }
        : {}),
    }),
  confirmKycCheck: (input: {
    envelopeId: string;
    fieldId: string;
    status: 'matched' | 'mismatch' | 'needs_review';
    manualNote?: string | null;
    expectedEntityName?: string | null;
    expectedTaxCode?: string | null;
    expectedSignerName?: string | null;
  }) =>
    client.sign.kyc.confirm({
      envelopeId: input.envelopeId,
      fieldId: input.fieldId,
      status: input.status,
      ...(input.manualNote !== undefined ? { manualNote: input.manualNote } : {}),
      ...(input.expectedEntityName !== undefined ? { expectedEntityName: input.expectedEntityName } : {}),
      ...(input.expectedTaxCode !== undefined ? { expectedTaxCode: input.expectedTaxCode } : {}),
      ...(input.expectedSignerName !== undefined ? { expectedSignerName: input.expectedSignerName } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  listApiKeys: () => client.sign.api_keys.list({}),
  createApiKey: (input: {
    name: string;
    scopes: SignApiKeyScope[];
    expiresAt?: string | null;
  }) => client.sign.api_keys.create(input),
  revokeApiKey: (apiKeyId: string) =>
    client.sign.api_keys.revoke({ apiKeyId, idempotencyKey: crypto.randomUUID() }),
  getDepositProfile: () => client.sign.depositProfile.get({}),
  upsertDepositProfile: (input: SignDepositProfileUpsertInput) =>
    client.sign.depositProfile.upsert(input),
  clearDepositProfile: (input?: SignDepositProfileClearInput) =>
    client.sign.depositProfile.clear(input ?? {}),
  setEnvelopeDeposit: (input: SignEnvelopeDepositSetInput) =>
    client.sign.deposit.set(input),
  clearEnvelopeDeposit: (envelopeId: string) =>
    client.sign.deposit.clear({ envelopeId }),
  draftPostSealSummary: (envelopeId: string, language?: 'vi' | 'en') =>
    client.sign.ai.post_seal_draft({ envelopeId, ...(language ? { language } : {}) }),
  getPostSealState: (envelopeId: string): Promise<SignPostSealGetResult> =>
    client.sign.post_seal.get({ envelopeId }),
  recordPostSealAction: (input: SignPostSealRecordActionInput): Promise<SignPostSealRecordActionResult> =>
    client.sign.post_seal.record_action({
      ...input,
      idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
    }),
  listPendingPostSeal: (input: SignPostSealPendingListInput = {}): Promise<SignPostSealPendingListResult> =>
    client.sign.post_seal.pending_list(input),
  checkIntake: (input: { templateId?: string; envelopeId?: string; language?: 'vi' | 'en' }) =>
    client.sign.ai.intake_check({ ...input, language: input.language ?? 'vi' }),
  getDossierReadiness: (input: SignDossierFilterInput = {}) =>
    client.sign.dossier.readiness(input),
  analyzeDossierReadiness: (input: SignAuditReadinessAiInput = {}) =>
    client.sign.dossier.ai_readiness(input),
  listBulkBatches: (input: Partial<SignBulkListInput> = {}): Promise<SignBulkListResult> =>
    client.sign.bulk.list({ limit: 50, ...input }),
  getBulkBatch: (bulkSendId: string): Promise<SignBulkGetResult> =>
    client.sign.bulk.get({ bulkSendId }),
  createBulkBatch: (input: SignBulkCreateInput): Promise<SignBulkCreateResult> =>
    client.sign.bulk.create({
      ...input,
      idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
    }),
  cancelBulkBatch: (bulkSendId: string): Promise<SignBulkCancelResult> =>
    client.sign.bulk.cancel({ bulkSendId, idempotencyKey: crypto.randomUUID() }),
  cancelPendingBulkBatch: (input: { bulkSendId: string; reason?: string }): Promise<SignBulkCancelPendingResult> =>
    client.sign.bulk.cancel_pending({ ...input, idempotencyKey: crypto.randomUUID() }),
  retryFailedBulkBatch: (input: { bulkSendId: string; recipientIds?: string[] }): Promise<SignBulkRetryFailedResult> =>
    client.sign.bulk.retry_failed({ ...input, idempotencyKey: crypto.randomUUID() }),
  exportBulkCsv: (input: SignBulkExportCsvInput): Promise<SignBulkExportCsvResult> =>
    client.sign.bulk.export_csv(input),
  getBulkAnomalySummary: (input: SignBulkAnomalySummaryInput): Promise<SignBulkAnomalySummaryResult> =>
    client.sign.bulk.anomaly_summary(input),
  mintBulkRecipientLink: (input: {
    bulkSendId: string;
    recipientId: string;
    expiresInHours?: number;
  }): Promise<SignBulkMintLinkResult> =>
    client.sign.bulk.mint_link({ expiresInHours: 168, ...input }),
  checkBulkList: (input: SignBulkCheckListInput): Promise<SignBulkCheckListResult> =>
    client.sign.bulk.check_list(input),
  setTemplateApprovers: (input: SignTemplateApproversSetInput): Promise<SignTemplateApproversSetResult> =>
    client.sign.template.approvers_set(input),
  configureEnvelopeApproval: (input: SignEnvelopeApprovalConfigureInput): Promise<SignEnvelopeApprovalStateResult> =>
    client.sign.envelope.approval.configure(input),
  requestEnvelopeApproval: (input: SignEnvelopeApprovalRequestInput): Promise<SignEnvelopeApprovalStateResult> =>
    client.sign.envelope.approval.request(input),
  decideEnvelopeApproval: (input: SignEnvelopeApprovalDecideInput): Promise<SignEnvelopeApprovalStateResult> =>
    client.sign.envelope.approval.decide(input),
  withdrawEnvelopeApproval: (input: SignEnvelopeApprovalWithdrawInput): Promise<SignEnvelopeApprovalStateResult> =>
    client.sign.envelope.approval.withdraw(input),
  reopenEnvelopeApproval: (input: SignEnvelopeApprovalReopenInput): Promise<SignEnvelopeApprovalStateResult> =>
    client.sign.envelope.approval.reopen(input),
  getEnvelopeApprovalState: (envelopeId: string): Promise<SignEnvelopeApprovalStateResult> =>
    client.sign.envelope.approval.list({ envelopeId }),
  getEnvelopeApprovalBrief: (input: SignApprovalBriefInput): Promise<SignApprovalBriefResult> =>
    client.sign.envelope.approval.brief(input),
  listFolders: (): Promise<SignFolderListResult> => client.sign.folder.list(),
  createFolder: (input: { name: string; color?: SignFolderColor | null }): Promise<SignFolderCreateResult> =>
    client.sign.folder.create({ ...input, idempotencyKey: crypto.randomUUID() }),
  renameFolder: (input: {
    folderId: string;
    name: string;
    color?: SignFolderColor | null;
  }): Promise<SignFolderRenameResult> =>
    client.sign.folder.rename({ ...input, idempotencyKey: crypto.randomUUID() }),
  deleteFolder: (folderId: string): Promise<SignFolderDeleteResult> =>
    client.sign.folder.delete({ folderId, idempotencyKey: crypto.randomUUID() }),
  setEnvelopeFolder: (input: { envelopeId: string; folderId: string | null }): Promise<SignEnvelopeFolderSetResult> =>
    client.sign.envelope.folder_set({ ...input, idempotencyKey: crypto.randomUUID() }),
  setEnvelopeStar: (input: { envelopeId: string; starred: boolean }): Promise<SignEnvelopeStarSetResult> =>
    client.sign.envelope.star_set({ ...input, idempotencyKey: crypto.randomUUID() }),
  suggestFolder: (input: { envelopeId: string; language?: 'vi' | 'en' }): Promise<SignFolderSuggestResult> =>
    client.sign.ai.folder_suggest({ ...input, language: input.language ?? 'vi' }),
  checkAttachmentChecklist: (input: {
    envelopeId: string;
    language?: 'vi' | 'en';
    useAi?: boolean;
  }): Promise<SignAttachmentChecklistCheckResult> =>
    client.sign.ai.check_attachment_checklist({
      envelopeId: input.envelopeId,
      language: input.language ?? 'vi',
      ...(input.useAi === undefined ? {} : { useAi: input.useAi }),
    }),
  getRenewalBrief: (input: { language?: 'vi' | 'en' } = {}): Promise<SignRenewalBriefResult> =>
    client.sign.obligation.renewal_brief({ language: input.language ?? 'vi' }),
  getPipelinePulseBrief: (input: SignPipelinePulseBriefInput = {}): Promise<SignPipelinePulseBriefResult> =>
    client.sign.ai.pipeline_pulse_brief({
      windowDays: input.windowDays ?? 30,
      language: input.language ?? 'vi',
    }),
  listInstallments: (envelopeId: string): Promise<SignInstallmentListResult> =>
    client.sign.installment.list({ envelopeId }),
  listPortfolioInstallments: (
    input: SignInstallmentPortfolioListInput = {},
  ): Promise<SignInstallmentPortfolioListResult> =>
    client.sign.installment.portfolio_list({
      ...(input.bucket !== undefined ? { bucket: input.bucket } : {}),
      ...(input.search !== undefined ? { search: input.search } : {}),
      ...(input.quarter !== undefined ? { quarter: input.quarter } : {}),
      ...(input.year !== undefined ? { year: input.year } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }),
  replaceInstallments: (input: {
    envelopeId: string;
    preset?: SignInstallmentPreset;
    totalAmount?: string;
    items?: SignInstallmentDraftItemInput[];
  }): Promise<SignInstallmentListResult> =>
    client.sign.installment.replace({
      envelopeId: input.envelopeId,
      ...(input.preset ? { preset: input.preset } : {}),
      ...(input.totalAmount ? { totalAmount: input.totalAmount } : {}),
      ...(input.items ? { items: input.items } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  markInstallmentPaid: (input: {
    envelopeId: string;
    installmentId: string;
    paidNote?: string | null;
  }): Promise<SignEnvelopeInstallmentRecordContract> =>
    client.sign.installment.mark_paid({
      envelopeId: input.envelopeId,
      installmentId: input.installmentId,
      ...(input.paidNote !== undefined ? { paidNote: input.paidNote } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  waiveInstallment: (input: {
    envelopeId: string;
    installmentId: string;
    paidNote?: string | null;
  }): Promise<SignEnvelopeInstallmentRecordContract> =>
    client.sign.installment.waive({
      envelopeId: input.envelopeId,
      installmentId: input.installmentId,
      ...(input.paidNote !== undefined ? { paidNote: input.paidNote } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  extractInstallments: (input: SignInstallmentExtractInput): Promise<SignInstallmentExtractResult> =>
    client.sign.ai.installment_extract({
      envelopeId: input.envelopeId,
      ...(input.totalAmount !== undefined ? { totalAmount: input.totalAmount } : {}),
      language: input.language ?? 'vi',
      ...(input.includeAi === undefined ? {} : { includeAi: input.includeAi }),
    }),
  setInstallmentAutoRemind: (input: {
    envelopeId: string;
    installmentId: string;
    autoRemindEnabled: boolean;
  }): Promise<SignEnvelopeInstallmentRecordContract> =>
    client.sign.installment.set_auto_remind({
      envelopeId: input.envelopeId,
      installmentId: input.installmentId,
      autoRemindEnabled: input.autoRemindEnabled,
      idempotencyKey: crypto.randomUUID(),
    }),
  sendInstallmentReminder: (input: {
    envelopeId: string;
    installmentId: string;
    channel: SignInstallmentReminderChannel;
    recipientEmail?: string | null;
    recipientName?: string | null;
    subject?: string | null;
    message?: string | null;
    language?: 'vi' | 'en';
  }): Promise<SignInstallmentSendReminderResult> =>
    client.sign.installment.send_reminder({
      envelopeId: input.envelopeId,
      installmentId: input.installmentId,
      channel: input.channel,
      ...(input.recipientEmail !== undefined ? { recipientEmail: input.recipientEmail } : {}),
      ...(input.recipientName !== undefined ? { recipientName: input.recipientName } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.message !== undefined ? { message: input.message } : {}),
      ...(input.language !== undefined ? { language: input.language } : {}),
      idempotencyKey: crypto.randomUUID(),
    }),
  draftInstallmentReminder: (
    input: SignInstallmentReminderDraftInput,
  ): Promise<SignInstallmentReminderDraftResult> =>
    client.sign.ai.installment_reminder_draft({
      envelopeId: input.envelopeId,
      installmentId: input.installmentId,
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
      language: input.language ?? 'vi',
      ...(input.includeAi === undefined ? {} : { includeAi: input.includeAi }),
    }),
  suggestTemplateFields: (input: SignTemplateSuggestFieldsInput): Promise<SignTemplateSuggestFieldsResult> =>
    client.sign.template.suggest_fields(input),
  listClauseSnippets: (input: SignClauseSnippetListInput = {}): Promise<SignClauseSnippetListResult> =>
    client.sign.clause_snippet.list(input),
  upsertClauseSnippet: (input: {
    snippetId?: string;
    title: string;
    category: SignClauseSnippetCategory;
    body: string;
    templateKinds?: SignStarterTemplateKind[];
  }): Promise<SignClauseSnippetRecord> =>
    client.sign.clause_snippet.upsert({ ...input, idempotencyKey: crypto.randomUUID() }),
  deleteClauseSnippet: (snippetId: string): Promise<SignClauseSnippetDeleteResult> =>
    client.sign.clause_snippet.delete({ snippetId, idempotencyKey: crypto.randomUUID() }),
  seedDefaultClauseSnippets: (): Promise<SignClauseSnippetSeedDefaultsResult> =>
    client.sign.clause_snippet.seed_defaults({ idempotencyKey: crypto.randomUUID() }),
};

export const signBulkKeys = {
  all: ['sign', 'bulk'] as const,
  lists: () => ['sign', 'bulk', 'list'] as const,
  list: (input: Partial<SignBulkListInput> = {}) => ['sign', 'bulk', 'list', input] as const,
  details: () => ['sign', 'bulk', 'detail'] as const,
  detail: (bulkSendId: string) => ['sign', 'bulk', 'detail', bulkSendId] as const,
};

export function isSignBulkActiveStatus(status: SignBulkStatus | null | undefined): boolean {
  return status === 'queued' || status === 'processing';
}

export function shouldPollSignBulkBatch(batch: Pick<SignBulkSummary, 'status' | 'finishedAt'> | null | undefined): boolean {
  if (!batch) return false;
  return isSignBulkActiveStatus(batch.status) || (batch.status === 'cancelled' && !batch.finishedAt);
}

export function useSignBulkBatches(input: Partial<SignBulkListInput> = {}, options: { enabled?: boolean } = {}) {
  const hasOrpc = Boolean(
    (orpc as { sign?: { bulk?: { list?: { queryOptions?: (args: unknown) => unknown } } } }).sign?.bulk?.list?.queryOptions,
  );
  const queryInput: Partial<SignBulkListInput> = { limit: 50, ...input };
  return useQuery({
    ...(hasOrpc
      ? orpc.sign.bulk.list.queryOptions({ input: queryInput })
      : {
          queryKey: signBulkKeys.list(queryInput),
          queryFn: () => signApi.listBulkBatches(queryInput),
        }),
    enabled: options.enabled ?? true,
    refetchInterval: (query) => {
      const data = query.state.data as SignBulkListResult | undefined;
      return data?.items.some((b) => shouldPollSignBulkBatch(b)) ? 2500 : false;
    },
  });
}

export function useSignBulkBatch(bulkSendId: string, options: { enabled?: boolean } = {}) {
  const hasOrpc = Boolean(
    (orpc as { sign?: { bulk?: { get?: { queryOptions?: (args: unknown) => unknown } } } }).sign?.bulk?.get?.queryOptions,
  );
  return useQuery({
    ...(hasOrpc
      ? orpc.sign.bulk.get.queryOptions({ input: { bulkSendId } })
      : {
          queryKey: signBulkKeys.detail(bulkSendId),
          queryFn: () => signApi.getBulkBatch(bulkSendId),
        }),
    enabled: Boolean(bulkSendId) && (options.enabled ?? true),
    refetchInterval: (query) => {
      const data = query.state.data as SignBulkGetResult | undefined;
      return shouldPollSignBulkBatch(data?.batch) ? 2000 : false;
    },
  });
}

type OrpcSignBulkKeys = {
  sign?: {
    bulk?: {
      key?: () => readonly unknown[];
      list?: { key?: () => readonly unknown[] };
      get?: { key?: (args: { input: { bulkSendId: string } }) => readonly unknown[] };
    };
  };
};

async function invalidateSignBulkQueries(qc: QueryClient, bulkSendId?: string): Promise<void> {
  const bulkOrpc = (orpc as unknown as OrpcSignBulkKeys).sign?.bulk;
  const tasks: Array<Promise<void>> = [
    qc.invalidateQueries({ queryKey: signBulkKeys.all }),
    qc.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
  ];
  if (bulkSendId) {
    tasks.push(qc.invalidateQueries({ queryKey: signBulkKeys.detail(bulkSendId) }));
  }
  if (bulkOrpc?.key) {
    tasks.push(qc.invalidateQueries({ queryKey: bulkOrpc.key() }));
  } else {
    if (bulkOrpc?.list?.key) {
      tasks.push(qc.invalidateQueries({ queryKey: bulkOrpc.list.key() }));
    }
    if (bulkSendId && bulkOrpc?.get?.key) {
      tasks.push(qc.invalidateQueries({ queryKey: bulkOrpc.get.key({ input: { bulkSendId } }) }));
    }
  }
  await Promise.all(tasks);
}

export function useCreateSignBulkMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SignBulkCreateInput) => signApi.createBulkBatch(input),
    onSuccess: async (res) => {
      await invalidateSignBulkQueries(qc, res.bulkSendId);
    },
  });
}

export function useCancelPendingSignBulkMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { bulkSendId: string; reason?: string }) => signApi.cancelPendingBulkBatch(input),
    onSuccess: async (_res, vars) => {
      await invalidateSignBulkQueries(qc, vars.bulkSendId);
    },
  });
}

export function useExportSignBulkCsvMutation() {
  return useMutation({
    mutationFn: (input: SignBulkExportCsvInput) => signApi.exportBulkCsv(input),
  });
}

export function useSignBulkAnomalySummaryMutation() {
  return useMutation({
    mutationFn: (input: SignBulkAnomalySummaryInput) => signApi.getBulkAnomalySummary(input),
  });
}

export function useRetryFailedSignBulkMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { bulkSendId: string; recipientIds?: string[] }) => signApi.retryFailedBulkBatch(input),
    onSuccess: async (_res, vars) => {
      await invalidateSignBulkQueries(qc, vars.bulkSendId);
    },
  });
}

export function useMintSignBulkLinkMutation() {
  return useMutation({
    mutationFn: (input: { bulkSendId: string; recipientId: string; expiresInHours?: number }) =>
      signApi.mintBulkRecipientLink(input),
  });
}

export function useCheckSignBulkListMutation() {
  return useMutation({
    mutationFn: (input: SignBulkCheckListInput) => signApi.checkBulkList(input),
  });
}

type OrpcSignApprovalKeys = {
  sign?: {
    envelope?: {
      approval?: {
        list?: {
          queryOptions?: (args: { input: { envelopeId: string } }) => unknown;
          key?: (args: { input: { envelopeId: string } }) => readonly unknown[];
        };
      };
    };
  };
  today?: {
    list?: {
      queryKey?: () => readonly unknown[];
    };
  };
};

const signApprovalStateKey = (envelopeId: string) => ['sign', 'envelope-approval', envelopeId] as const;

async function invalidateSignApprovalQueries(qc: QueryClient, envelopeId: string): Promise<void> {
  const orpcTyped = orpc as unknown as OrpcSignApprovalKeys;
  const approvalListOrpc = orpcTyped.sign?.envelope?.approval?.list;
  const tasks: Array<Promise<void>> = [
    qc.invalidateQueries({ queryKey: signApprovalStateKey(envelopeId) }),
    qc.invalidateQueries({ queryKey: ['sign', 'envelope', envelopeId] }),
    qc.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
    qc.invalidateQueries({ queryKey: ['today'] }),
  ];
  if (approvalListOrpc?.key) {
    tasks.push(qc.invalidateQueries({ queryKey: approvalListOrpc.key({ input: { envelopeId } }) }));
  }
  const todayKey = orpcTyped.today?.list?.queryKey?.();
  if (todayKey) {
    tasks.push(qc.invalidateQueries({ queryKey: todayKey }));
  }
  await Promise.all(tasks);
}

export function useEnvelopeApprovalState(envelopeId: string, options: { enabled?: boolean } = {}) {
  const approvalListOrpc = (orpc as unknown as OrpcSignApprovalKeys).sign?.envelope?.approval?.list;
  const hasOrpc = Boolean(approvalListOrpc?.queryOptions);
  return useQuery({
    ...(hasOrpc
      ? (approvalListOrpc!.queryOptions!({ input: { envelopeId } }) as {
          queryKey: readonly unknown[];
          queryFn: () => Promise<SignEnvelopeApprovalStateResult>;
        })
      : {
          queryKey: signApprovalStateKey(envelopeId),
          queryFn: () => signApi.getEnvelopeApprovalState(envelopeId),
        }),
    enabled: Boolean(envelopeId) && (options.enabled ?? true),
    refetchInterval: (query) => {
      const data = query.state.data as SignEnvelopeApprovalStateResult | undefined;
      return data?.approvalStatus === 'pending' ? 5000 : false;
    },
  });
}

export function useConfigureEnvelopeApprovalMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SignEnvelopeApprovalConfigureInput) => signApi.configureEnvelopeApproval(input),
    onSuccess: async (res) => {
      await invalidateSignApprovalQueries(qc, res.envelopeId);
    },
  });
}

export function useRequestEnvelopeApprovalMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SignEnvelopeApprovalRequestInput) => signApi.requestEnvelopeApproval(input),
    onSuccess: async (res) => {
      await invalidateSignApprovalQueries(qc, res.envelopeId);
    },
  });
}

export function useDecideEnvelopeApprovalMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SignEnvelopeApprovalDecideInput) => signApi.decideEnvelopeApproval(input),
    onSuccess: async (res) => {
      await invalidateSignApprovalQueries(qc, res.envelopeId);
    },
  });
}

export function useWithdrawEnvelopeApprovalMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SignEnvelopeApprovalWithdrawInput) => signApi.withdrawEnvelopeApproval(input),
    onSuccess: async (res) => {
      await invalidateSignApprovalQueries(qc, res.envelopeId);
    },
  });
}

export function useReopenEnvelopeApprovalMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SignEnvelopeApprovalReopenInput) => signApi.reopenEnvelopeApproval(input),
    onSuccess: async (res) => {
      await invalidateSignApprovalQueries(qc, res.envelopeId);
    },
  });
}

export function useGenerateEnvelopeApprovalBriefMutation() {
  return useMutation({
    mutationFn: (input: SignApprovalBriefInput) => signApi.getEnvelopeApprovalBrief(input),
  });
}

export function useSetTemplateApproversMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SignTemplateApproversSetInput) => signApi.setTemplateApprovers(input),
    onSuccess: async (res) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['sign', 'templates'] }),
        qc.invalidateQueries({ queryKey: ['sign', 'template', res.templateId] }),
      ]);
    },
  });
}

export type {
  SignApiKeyRecord,
  SignApiKeyScope,
  SignDepositAmountMode,
  SignEnvelopeFieldResponsesInput,
  SignEnvelopeFieldResponsesResult,
  SignEnvelopeLineageNode,
  SignEnvelopeLineageResult,
  SignEnvelopeObligationRecordContract,
  SignFollowupDraftAiResult,
  SignFollowupRelationshipKind,
  SignRelationshipKind,
  SignKycAttachmentSlotContract,
  SignKycListResultContract,
  SignObligationProposalContract,
  SignObligationRenewalListItem,
  SignVaultAskResult,
  SignVaultMatchItem,
  SignVaultPortfolioSummaryResult,
  SignPlaybookAiOutcome,
  SignPlaybookFindingContract,
  SignPlaybookGetResult,
  SignPlaybookRuleRecord,
  SignPlaybookRulesListResult,
  SignPlaybookSeverityContract,
  SignPlaybookVerdictContract,
  SignPostSealDraftResult,
};

export type SignCaProvider = 'sandbox' | 'vnpt_smartca' | 'viettel_mysign' | 'misa_wesign';
export type SignCaConnectionStatus = 'active' | 'disabled';
export type SignCaCredentialsInput =
  | {
      provider: 'vnpt_smartca';
      spId: string;
      spPassword: string;
      userId: string;
      serialNumber?: string;
      baseUrl?: string;
    }
  | {
      provider: 'viettel_mysign';
      clientId: string;
      clientSecret: string;
      userId: string;
      profileId: string;
      baseUrl?: string;
    }
  | {
      provider: 'misa_wesign';
      clientId: string;
      clientKey: string;
      username: string;
      password: string;
      taxCode?: string;
      userId?: string;
      baseUrl?: string;
    };
export type SignCaTestState =
  | 'works'
  | 'wrong_credentials'
  | 'api_not_enabled'
  | 'ip_not_allowed'
  | 'unreachable'
  | 'signing_needs_person'
  | 'usb_token_unsupported';

export interface SignCaConnectionRecord {
  id: string;
  provider: SignCaProvider;
  label: string;
  certRef: string;
  status: SignCaConnectionStatus;
  lastTestState: SignCaTestState | null;
  lastTestedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SignCaSettingsResult {
  liveCaEnabled: boolean;
  brokerAvailable: boolean;
  connections: SignCaConnectionRecord[];
}

export interface SignMemberSignatureItem {
  id: string;
  kind: 'signature' | 'initials';
  signatureKind: 'draw' | 'type';
  signatureTypedText: string | null;
  signaturePngBase64: string;
  imageSha256: string;
  widthPx: number;
  heightPx: number;
  createdAt: string;
  updatedAt: string;
}

export interface SignOrgStampItem {
  id: string;
  name: string;
  stampKind: 'company' | 'title' | 'custom';
  fileId: string | null;
  stampPngBase64: string;
  imageSha256: string;
  widthPx: number;
  heightPx: number;
  status: 'active' | 'archived';
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// Loads a signed-in workspace member's saved signatures and active org stamps on public /-/sign ceremony pages (#3817).
// Returns null silently when the signer is unauthenticated or not a member of any workspace.
function normalizeWorkspaceHint(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export async function loadCeremonyWorkspaceProfiles(orgNameHint?: string | null): Promise<{
  orgSlug: string;
  signatures: SignMemberSignatureItem[];
  stamps: SignOrgStampItem[];
} | null> {
  try {
    const tok = await readFallbackAccessToken();
    if (!tok) return null;
    const me = await orglessClient.me.get();
    if (!me.orgs.length) return null;

    const normalizedHint = orgNameHint ? normalizeWorkspaceHint(orgNameHint) : '';
    const currentSlug = getCurrentOrg();
    let targetSlug: string | null = null;

    if (normalizedHint) {
      const hintMatches = me.orgs.filter((org) => normalizeWorkspaceHint(org.name) === normalizedHint);
      if (hintMatches.length === 1) {
        targetSlug = hintMatches[0]!.slug;
      } else if (hintMatches.length > 1 && currentSlug) {
        targetSlug = hintMatches.find((org) => org.slug === currentSlug)?.slug ?? null;
      }
      // If the ceremony orgName does not uniquely match a workspace of the signed-in user (or matches none),
      // never fall back to another workspace so stamps never cross organizations.
    } else if (currentSlug && me.orgs.some((org) => org.slug === currentSlug)) {
      targetSlug = currentSlug;
    } else if (me.orgs.length === 1) {
      targetSlug = me.orgs[0]!.slug;
    }

    if (!targetSlug) return null;

    const scoped = clientForOrg(targetSlug);
    const [sigRes, stampRes] = await Promise.all([
      scoped.sign.member_signature.list({}),
      scoped.sign.stamp.list({ status: 'active' }),
    ]);
    return {
      orgSlug: targetSlug,
      signatures: sigRes.items,
      stamps: stampRes.items,
    };
  } catch {
    return null;
  }
}

export async function saveCeremonyMemberSignature(
  orgSlug: string,
  input: {
    kind: 'signature' | 'initials';
    signatureKind: 'draw' | 'type';
    signatureTypedText?: string | null;
    signaturePngBase64: string;
  },
): Promise<boolean> {
  try {
    const scoped = clientForOrg(orgSlug);
    await scoped.sign.member_signature.upsert({
      ...input,
      idempotencyKey: crypto.randomUUID(),
    });
    return true;
  } catch {
    return false;
  }
}

export type SignTemplateStatus = 'draft' | 'active' | 'archived';

export interface SignTemplateRoleRecord {
  id: string;
  roleKey: string;
  signerRole: SignSignerRole;
  roleLabel: string;
  routingOrder: number;
  deliveryMode: SignDeliveryMode;
  requireEmailOtp: boolean;
  fixedUserId?: string | null | undefined;
}

export interface SignTemplateFieldRecord {
  id: string;
  templateRoleId: string;
  roleKey: string;
  docIndex?: number | undefined;
  fieldKey?: string | null | undefined;
  fieldType: SignFieldType;
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label: string | null;
  required: boolean;
  fontSizePt: number | null;
  options?: string[] | SignPricingTableConfig | null | undefined;
  condition?: SignFieldCondition | null | undefined;
  formula?: SignFieldFormula | null | undefined;
  validation?: SignFieldValidation | null | undefined;
}

export interface SignTemplateDocumentSummary {
  id: string | null;
  docIndex: number;
  title: string;
  fileId: string;
  sourceSha256: string;
  sourceDocxFileId?: string | null | undefined;
  sourceDocxSha256?: string | null | undefined;
  mergeVariables?: string[] | undefined;
  inspectStatus: SignInspectStatus;
  inspectError: string | null;
  pageCount: number | null;
  pageDimensions: Array<{ page: number; widthPt: number; heightPt: number; rotation: number }> | null;
  detectedTags: SignDetectedTag[];
  sizeBytes: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SignTemplateDirectLinkDetail {
  id: string;
  enabled: boolean;
  requireEmailOtp: boolean;
  listedOnPublicHub?: boolean | undefined;
  maxUses?: number | null | undefined;
  usesCount?: number | undefined;
  expiresAt?: string | null | undefined;
  intakeSchema?: SignDirectIntakeField[] | null | undefined;
  lastRotatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SignTemplateSummary {
  id: string;
  title: string;
  description: string | null;
  routingMode: SignRoutingMode;
  subject: string | null;
  message: string | null;
  expiresInHours: number | null;
  status: SignTemplateStatus;
  inspectStatus: SignInspectStatus;
  inspectError: string | null;
  pageCount: number | null;
  documentCount?: number | undefined;
  roleCount: number;
  nonCcRoleCount: number;
  signerRoleCount?: number | undefined;
  signerRolesWithoutFields?: number | undefined;
  signerRolesWithoutSignature?: number | undefined;
  anyDocumentInspectFailed?: boolean | undefined;
  anyDocumentInspectPending?: boolean | undefined;
  fieldCount: number;
  hasSourceDocx?: boolean;
  mergeVariables?: string[];
  isStarterReflow?: boolean | undefined;
  starterKind?: string | null | undefined;
  directLink: {
    enabled: boolean;
    requireEmailOtp: boolean;
    listedOnPublicHub?: boolean | undefined;
    maxUses?: number | null | undefined;
    usesCount?: number | undefined;
    expiresAt?: string | null | undefined;
    lastRotatedAt: string | null;
  } | null;
  version: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  approvalMode?: SignApprovalMode | undefined;
  approverCount?: number | undefined;
}

export interface SignTemplateDetail {
  template: {
    id: string;
    title: string;
    description: string | null;
    routingMode: SignRoutingMode;
    approvalMode?: SignApprovalMode | undefined;
    subject: string | null;
    message: string | null;
    expiresInHours: number | null;
    status: SignTemplateStatus;
    inspectStatus: SignInspectStatus;
    inspectError: string | null;
    sourceFileId: string;
    sourceSha256: string;
    sourceDocxFileId?: string | null;
    sourceDocxSha256?: string | null;
    mergeVariables?: string[];
    starterConfig?: unknown;
    pageCount: number | null;
    pageDimensions: Array<{ page: number; widthPt: number; heightPt: number; rotation: number }> | null;
    detectedTags?: SignDetectedTag[];
    shareSummaryWithSigners?: boolean;
    sharedSummary?: SignSharedSummary | null;
    version: number;
    archivedAt: string | null;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
  };
  documents?: SignTemplateDocumentSummary[] | undefined;
  roles: SignTemplateRoleRecord[];
  fields: SignTemplateFieldRecord[];
  approvers?: SignTemplateApproverRecord[] | undefined;
  directLink: SignTemplateDirectLinkDetail | null;
}

export class PublicSignError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

async function postPublicResponse(path: string, body: unknown): Promise<Response> {
  return fetch(apiUrl(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
}

async function postPublicJson<T>(path: string, body: unknown): Promise<T> {
  const response = await postPublicResponse(path, body);
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
    throw new PublicSignError(response.status, data.code ?? 'SIGN_LINK_INVALID', data.message);
  }
  return (await response.json()) as T;
}

function normalizePublicField(raw: Record<string, unknown>): PublicSignField {
  const rawAttachment =
    raw.attachment && typeof raw.attachment === 'object' ? (raw.attachment as Record<string, unknown>) : null;
  const attachment: PublicSignFieldAttachment | null =
    rawAttachment && typeof rawAttachment.fileId === 'string' && rawAttachment.fileId
      ? {
          fileId: rawAttachment.fileId,
          filename: typeof rawAttachment.filename === 'string' ? rawAttachment.filename : 'attachment',
          contentType: typeof rawAttachment.contentType === 'string' ? rawAttachment.contentType : 'application/pdf',
          sizeBytes: Number(rawAttachment.sizeBytes ?? 0),
          sha256: typeof rawAttachment.sha256 === 'string' ? rawAttachment.sha256 : '',
          uploadedAt: typeof rawAttachment.uploadedAt === 'string' ? rawAttachment.uploadedAt : null,
        }
      : null;
  return {
    id: String(raw.id ?? ''),
    documentId: typeof raw.documentId === 'string' ? raw.documentId : null,
    fieldKey: typeof raw.fieldKey === 'string' ? raw.fieldKey : null,
    fieldType: (raw.fieldType as SignFieldType) ?? 'signature',
    pageNumber: Number(raw.pageNumber ?? 1),
    xNorm: Number(raw.xNorm ?? 0),
    yNorm: Number(raw.yNorm ?? 0),
    wNorm: Number(raw.wNorm ?? 0.2),
    hNorm: Number(raw.hNorm ?? 0.08),
    label: typeof raw.label === 'string' ? raw.label : null,
    required: typeof raw.required === 'boolean' ? raw.required : true,
    fontSizePt: typeof raw.fontSizePt === 'number' ? raw.fontSizePt : null,
    valueText: typeof raw.valueText === 'string' ? raw.valueText : null,
    options: Array.isArray(raw.options)
      ? raw.options.filter((opt): opt is string => typeof opt === 'string')
      : raw.fieldType === 'pricing_table' && raw.options && typeof raw.options === 'object'
        ? (zSignPricingTableConfig.safeParse(raw.options).data ?? null)
        : null,
    condition:
      raw.condition && typeof raw.condition === 'object' ? (raw.condition as SignFieldCondition) : null,
    formula:
      raw.formula && typeof raw.formula === 'object' ? (raw.formula as SignFieldFormula) : null,
    validation:
      raw.validation && typeof raw.validation === 'object'
        ? (zSignFieldValidation.safeParse(raw.validation).data ?? null)
        : null,
    attachment,
  };
}

function normalizePublicSharedSummary(raw: unknown): SignSharedSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const summaryText = typeof obj.summaryText === 'string' && obj.summaryText.trim().length > 0 ? obj.summaryText.trim() : null;
  const rawTerms = Array.isArray(obj.keyTerms) ? obj.keyTerms : [];
  const keyTerms: SignSharedKeyTerm[] = rawTerms.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const item = entry as Record<string, unknown>;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const value = typeof item.value === 'string' ? item.value.trim() : '';
    if (!label || !value) return [];
    const pageNumber =
      typeof item.pageNumber === 'number' && Number.isInteger(item.pageNumber) && item.pageNumber >= 1
        ? item.pageNumber
        : null;
    const quoteExcerpt =
      typeof item.quoteExcerpt === 'string' && item.quoteExcerpt.trim().length > 0 ? item.quoteExcerpt.trim() : null;
    return [{ label, value, pageNumber, quoteExcerpt }];
  });
  if (summaryText === null && keyTerms.length === 0) return null;
  return { summaryText, keyTerms };
}

function normalizePublicDepositSummary(raw: unknown): SignPublicDepositSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.amount !== 'string' ||
    obj.currency !== 'VND' ||
    typeof obj.memoToken !== 'string' ||
    typeof obj.bankCode !== 'string' ||
    typeof obj.bankName !== 'string' ||
    typeof obj.accountNumber !== 'string' ||
    typeof obj.accountHolder !== 'string'
  ) {
    return null;
  }
  return {
    amount: obj.amount,
    currency: 'VND',
    memoToken: obj.memoToken,
    dueDays: typeof obj.dueDays === 'number' && Number.isInteger(obj.dueDays) ? obj.dueDays : null,
    note: typeof obj.note === 'string' ? obj.note : null,
    bankCode: obj.bankCode,
    bankName: obj.bankName,
    accountNumber: obj.accountNumber,
    accountHolder: obj.accountHolder,
    hasQrPng: Boolean(obj.hasQrPng),
    emvcoPayload: typeof obj.emvcoPayload === 'string' ? obj.emvcoPayload : null,
    signerNoticeAt: typeof obj.signerNoticeAt === 'string' ? obj.signerNoticeAt : null,
    signerNoticeNote: typeof obj.signerNoticeNote === 'string' ? obj.signerNoticeNote : null,
    signerProofFilename: typeof obj.signerProofFilename === 'string' ? obj.signerProofFilename : null,
    signerProofSha256: typeof obj.signerProofSha256 === 'string' ? obj.signerProofSha256 : null,
  };
}

const SIGN_EMBED_ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function resolveClientSignEmbedContext():
  | { mode: 'standalone' }
  | { mode: 'embed'; embedOrgSlug: string }
  | { mode: 'invalid_embed' } {
  if (typeof window === 'undefined') return { mode: 'standalone' };
  const params = new URLSearchParams(window.location.search);
  let framed = false;
  try {
    framed = window.parent !== window;
  } catch {
    framed = true;
  }
  const embedParam = params.get('embed') === '1';
  if (!framed && !embedParam) return { mode: 'standalone' };
  const rawOrg = params.get('org')?.trim().toLowerCase() ?? '';
  if (!embedParam || !SIGN_EMBED_ORG_SLUG_RE.test(rawOrg)) {
    return { mode: 'invalid_embed' };
  }
  return { mode: 'embed', embedOrgSlug: rawOrg };
}

// Public signing ceremony endpoints: token sits exclusively inside JSON POST bodies.
export const publicSignApi = {
  view: async (token: string, options?: { embedOrgSlug?: string | undefined }): Promise<PublicSignViewState> => {
    const embedContext = options?.embedOrgSlug
      ? { mode: 'embed' as const, embedOrgSlug: options.embedOrgSlug }
      : resolveClientSignEmbedContext();
    if (embedContext.mode === 'invalid_embed') {
      throw new PublicSignError(404, 'NOT_FOUND', 'Signing link not found');
    }
    const body =
      embedContext.mode === 'embed'
        ? { token, embedOrgSlug: embedContext.embedOrgSlug }
        : { token };
    const raw = await postPublicJson<Record<string, unknown>>('/api/sign/view', body);
    if (raw.state === 'ready') {
      const legacySigner = (raw.signer && typeof raw.signer === 'object' ? raw.signer : null) as Record<string, unknown> | null;
      const rawFields = Array.isArray(raw.fields) ? (raw.fields as Array<Record<string, unknown>>) : [];
      const rawDocs = Array.isArray(raw.documents) ? (raw.documents as Array<Record<string, unknown>>) : null;
      const documents = rawDocs
        ? rawDocs.flatMap((d): PublicSignPacketDocument[] => {
            const docIndex = Number(d.docIndex ?? 0);
            const rawPageCount = Number(d.pageCount ?? 1);
            if (!Number.isInteger(docIndex) || docIndex < 1) return [];
            const pageDimensions = Array.isArray(d.pageDimensions)
              ? (d.pageDimensions as Array<{ pageNumber: number; widthPt: number; heightPt: number }>)
              : [];
            const packetRole =
              d.packetRole === 'intro_deck'
                ? ('intro_deck' as const)
                : d.packetRole === 'signable'
                  ? ('signable' as const)
                  : undefined;
            const isReadOnly = d.isReadOnly === true ? true : undefined;
            return [
              {
                id: typeof d.id === 'string' ? d.id : null,
                docIndex,
                title: String(d.title ?? ''),
                pageCount: Number.isInteger(rawPageCount) && rawPageCount >= 1 ? rawPageCount : 1,
                pageDimensions,
                sourceSha256: typeof d.sourceSha256 === 'string' ? d.sourceSha256 : '',
                ...(packetRole !== undefined ? { packetRole } : {}),
                ...(isReadOnly !== undefined ? { isReadOnly } : {}),
              },
            ];
          })
        : undefined;
      const sharedSummary = normalizePublicSharedSummary(raw.sharedSummary);
      const branding = raw.branding !== undefined ? sanitizeSignPublicBranding(raw.branding) : undefined;
      const orgName = typeof raw.orgName === 'string' ? raw.orgName : '';
      const sellerContact = sanitizePublicSellerContact(raw.sellerContact, branding?.displayName || orgName);
      return {
        state: 'ready',
        orgName,
        ...(branding !== undefined ? { branding } : {}),
        ...(sellerContact ? { sellerContact } : {}),
        title: String(raw.title ?? ''),
        message: typeof raw.message === 'string' ? raw.message : null,
        signerName: typeof raw.signerName === 'string' ? raw.signerName : String(legacySigner?.name ?? ''),
        roleLabel: typeof raw.roleLabel === 'string' ? raw.roleLabel : String(legacySigner?.roleLabel ?? ''),
        signerRole: raw.signerRole === 'approver' || legacySigner?.signerRole === 'approver' ? 'approver' : 'signer',
        expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
        pageCount: Number(raw.pageCount ?? 1),
        ...(Array.isArray(raw.pageDimensions) ? { pageDimensions: raw.pageDimensions as Array<{ pageNumber: number; widthPt: number; heightPt: number }> } : {}),
        ...(documents && documents.length > 0 ? { documents } : {}),
        ...(typeof raw.requireEmailOtp === 'boolean' ? { requireEmailOtp: raw.requireEmailOtp } : {}),
        ...(typeof raw.otpVerified === 'boolean' ? { otpVerified: raw.otpVerified } : {}),
        ...(typeof raw.allowDelegation === 'boolean' ? { allowDelegation: raw.allowDelegation } : {}),
        ...(typeof raw.delegationCount === 'number' ? { delegationCount: raw.delegationCount } : {}),
        ...(raw.delegatedFromName === null || typeof raw.delegatedFromName === 'string'
          ? { delegatedFromName: raw.delegatedFromName as string | null }
          : {}),
        ...(raw.inPerson === true ? { inPerson: true } : {}),
        fields: rawFields.map(normalizePublicField),
        ...(raw.dependencyValues && typeof raw.dependencyValues === 'object'
          ? { dependencyValues: raw.dependencyValues as Record<string, SignDependencyFieldValue> }
          : {}),
        ...(raw.depositPreview &&
        typeof raw.depositPreview === 'object' &&
        (raw.depositPreview as Record<string, unknown>).amountMode === 'formula' &&
        typeof (raw.depositPreview as Record<string, unknown>).formulaFieldKey === 'string' &&
        typeof (raw.depositPreview as Record<string, unknown>).depositPercent === 'number'
          ? {
              depositPreview: {
                amountMode: 'formula' as const,
                formulaFieldKey: (raw.depositPreview as Record<string, unknown>).formulaFieldKey as string,
                depositPercent: (raw.depositPreview as Record<string, unknown>).depositPercent as number,
              },
            }
          : {}),
        ...(sharedSummary ? { sharedSummary } : {}),
        ...(typeof raw.commentsEnabled === 'boolean' ? { commentsEnabled: raw.commentsEnabled } : {}),
        ...(Array.isArray(raw.comments)
          ? { comments: raw.comments as SignPublicCommentItem[] }
          : {}),
        ...(Array.isArray(raw.installments)
          ? { installments: raw.installments as SignPublicInstallmentItem[] }
          : {}),
        ...(raw.installmentBank && typeof raw.installmentBank === 'object'
          ? { installmentBank: raw.installmentBank as SignPublicInstallmentBank }
          : {}),
      };
    }
    if (raw.state === 'already_completed') {
      const branding = raw.branding !== undefined ? sanitizeSignPublicBranding(raw.branding) : undefined;
      const rawSigners = Array.isArray(raw.signers)
        ? (raw.signers as Record<string, unknown>[])
            .filter(
              (entry): entry is Record<string, unknown> =>
                Boolean(entry && typeof entry === 'object' && typeof entry.name === 'string' && typeof entry.status === 'string'),
            )
            .map((entry): SignPublicSignerProgress => ({
              name: String(entry.name),
              roleLabel: typeof entry.roleLabel === 'string' ? entry.roleLabel : '',
              signerRole: entry.signerRole === 'approver' ? 'approver' : 'signer',
              routingOrder: typeof entry.routingOrder === 'number' ? entry.routingOrder : 1,
              status: String(entry.status),
              signedAt: typeof entry.signedAt === 'string' ? entry.signedAt : null,
            }))
        : undefined;
      return {
        state: 'already_completed',
        ...(typeof raw.orgName === 'string' ? { orgName: raw.orgName } : {}),
        ...(branding !== undefined ? { branding } : {}),
        title: String(raw.title ?? ''),
        status: String(raw.status ?? 'completed'),
        ...(raw.signerRole === 'approver' || raw.signerRole === 'signer' ? { signerRole: raw.signerRole } : {}),
        ...(typeof raw.signerName === 'string' && raw.signerName.trim() ? { signerName: raw.signerName.trim() } : {}),
        ...(typeof raw.roleLabel === 'string' && raw.roleLabel.trim() ? { roleLabel: raw.roleLabel.trim() } : {}),
        ...(raw.inPerson === true ? { inPerson: true } : {}),
        completedAt: typeof raw.completedAt === 'string' ? raw.completedAt : null,
        hasSealedPdf: raw.hasSealedPdf === true,
        hasCertificate: raw.hasCertificate === true,
        ...(typeof raw.sealedSha256 === 'string' && raw.sealedSha256.trim()
          ? { sealedSha256: raw.sealedSha256.trim() }
          : {}),
        ...(rawSigners && rawSigners.length > 0 ? { signers: rawSigners } : {}),
        deposit: normalizePublicDepositSummary(raw.deposit),
        ...(Array.isArray(raw.installments)
          ? { installments: raw.installments as SignPublicInstallmentItem[] }
          : {}),
        ...(raw.installmentBank && typeof raw.installmentBank === 'object'
          ? { installmentBank: raw.installmentBank as SignPublicInstallmentBank }
          : {}),
      };
    }
    if (raw.branding !== undefined) {
      return {
        ...(raw as Record<string, unknown>),
        branding: sanitizeSignPublicBranding(raw.branding),
      } as unknown as PublicSignViewState;
    }
    return raw as unknown as PublicSignViewState;
  },

  pdf: async (token: string, documentId?: string | null): Promise<Uint8Array> => {
    const response = await postPublicResponse('/api/sign/pdf', {
      token,
      ...(documentId ? { documentId } : {}),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new PublicSignError(response.status, data.code ?? 'SIGN_PDF_UNAVAILABLE', data.message);
    }
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  },

  downloadArtifact: async (token: string, artifact: 'sealed' | 'certificate'): Promise<Uint8Array> => {
    const response = await postPublicResponse('/api/sign/pdf', {
      token,
      artifact,
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new PublicSignError(response.status, data.code ?? 'SIGN_PDF_UNAVAILABLE', data.message);
    }
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  },

  requestOtp: (token: string, channel?: 'email' | 'sms' | 'zns') =>
    postPublicJson<{
      sent: boolean;
      expiresInMinutes?: number;
      maskedEmail?: string | null;
      channel?: 'email' | 'sms' | 'zns';
      maskedPhone?: string | null;
    }>('/api/sign/otp/request', channel && channel !== 'email' ? { token, channel } : { token }),

  verifyOtp: (token: string, otpCode: string) =>
    postPublicJson<{ ok: boolean; locked: boolean; attemptsRemaining: number; expired?: boolean; notReady?: boolean }>('/api/sign/otp/verify', {
      token,
      code: otpCode,
    }),

  verifyPasscode: async (
    token: string,
    passcode: string,
  ): Promise<{ verified: boolean; locked: boolean; lockedUntil: string | null; remainingAttempts: number }> => {
    const response = await postPublicResponse('/api/sign/passcode-verify', { token, passcode });
    const data = (await response.json().catch(() => ({}))) as {
      verified?: boolean;
      locked?: boolean;
      lockedUntil?: string | null;
      remainingAttempts?: number;
      code?: string;
      message?: string;
    };
    if (response.status === 200 || response.status === 401 || response.status === 423) {
      return {
        verified: Boolean(data.verified),
        locked: Boolean(data.locked),
        lockedUntil: typeof data.lockedUntil === 'string' ? data.lockedUntil : null,
        remainingAttempts: typeof data.remainingAttempts === 'number' ? data.remainingAttempts : 0,
      };
    }
    throw new PublicSignError(response.status, data.code ?? 'SIGN_PASSCODE_ERROR', data.message);
  },

  submit: (input: {
    token: string;
    consentAccepted: true;
    signatureKind?: 'draw' | 'type';
    signatureTypedText?: string;
    fields: readonly PublicFieldSubmission[];
  }) =>
    postPublicJson<{
      signerId: string;
      signerStatus: 'signed';
      envelopeStatus: 'sent' | 'in_progress' | 'completed';
      completed: boolean;
      signedAt: string;
      inPerson?: boolean;
      deposit?: SignPublicDepositSummary | null;
      installments?: readonly SignPublicInstallmentItem[];
      installmentBank?: SignPublicInstallmentBank | null;
    }>('/api/sign/submit', input),

  depositQr: async (token: string): Promise<Blob> => {
    const response = await postPublicResponse('/api/sign/deposit-qr', { token });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new PublicSignError(response.status, data.code ?? 'SIGN_DEPOSIT_QR_UNAVAILABLE', data.message);
    }
    return response.blob();
  },

  depositNotice: async (input: {
    token: string;
    note?: string | null;
    file?: File | null;
  }): Promise<SignPublicDepositNoticeResult> => {
    if (input.file) {
      const form = new FormData();
      form.set('token', input.token);
      if (input.note && input.note.trim().length > 0) {
        form.set('note', input.note.trim());
      }
      form.set('file', input.file, input.file.name || 'transfer-receipt');
      const response = await fetch(apiUrl('/api/sign/deposit-notice'), {
        method: 'POST',
        body: form,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
        const code = data.code ?? (response.status === 413 ? 'TOO_LARGE' : 'SIGN_DEPOSIT_NOTICE_FAILED');
        throw new PublicSignError(response.status, code, data.message);
      }
      return (await response.json()) as SignPublicDepositNoticeResult;
    }
    return postPublicJson<SignPublicDepositNoticeResult>('/api/sign/deposit-notice', {
      token: input.token,
      ...(input.note && input.note.trim().length > 0 ? { note: input.note.trim() } : {}),
    });
  },

  addComment: (input: {
    token: string;
    docIndex: number;
    pageNumber: number;
    quoteExcerpt?: string | null | undefined;
    body: string;
  }): Promise<SignPublicCommentResult> =>
    postPublicJson<SignPublicCommentResult>('/api/sign/comment', {
      token: input.token,
      docIndex: input.docIndex,
      pageNumber: input.pageNumber,
      ...(input.quoteExcerpt && input.quoteExcerpt.trim().length > 0
        ? { quoteExcerpt: input.quoteExcerpt.trim().slice(0, SIGN_COMMENT_QUOTE_MAX) }
        : {}),
      body: input.body.trim().slice(0, SIGN_COMMENT_BODY_MAX),
    }),

  recordEngagement: (input: {
    token: string;
    pageNumber: number;
    dwellMs: number;
    beacon?: boolean | undefined;
  }): void => {
    const pageNumber = Math.max(1, Math.min(500, Math.trunc(input.pageNumber)));
    const dwellMs = Math.max(100, Math.min(600_000, Math.trunc(input.dwellMs)));
    const url = apiUrl('/api/public/sign/engagement');
    const payload = JSON.stringify({ token: input.token, pageNumber, dwellMs });
    if (input.beacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      try {
        const sent = navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
        if (sent) return;
      } catch {
        // Fall through to keepalive fetch if sendBeacon fails.
      }
    }
    void fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      keepalive: true,
    }).catch(() => {});
  },

  decline: (input: { token: string; reason: string }) =>
    postPublicJson<{ signerId: string; signerStatus: 'declined'; envelopeStatus: 'declined'; declinedAt: string }>(
      '/api/sign/decline',
      input,
    ),

  submitChangeRequest: (input: {
    token: string;
    pageNumber: number;
    clauseExcerpt?: string | undefined;
    comment: string;
  }) =>
    postPublicJson<SignPublicChangeRequestResult>('/api/public/sign/change-request', {
      token: input.token,
      pageNumber: input.pageNumber,
      clauseExcerpt: input.clauseExcerpt ?? '',
      comment: input.comment,
    }),

  delegate: (input: { token: string; delegateName: string; delegateEmail: string; reason: string }) =>
    postPublicJson<{
      signerId: string;
      delegateName: string;
      maskedDelegateEmail: string | null;
      delegationCount: number;
      delegatedAt: string;
    }>('/api/sign/delegate', input),

  uploadAttachment: async (input: {
    token: string;
    fieldId: string;
    file: File;
  }): Promise<PublicSignFieldAttachment> => {
    const form = new FormData();
    form.set('token', input.token);
    form.set('fieldId', input.fieldId);
    form.set('file', input.file, input.file.name || 'attachment');
    const response = await fetch(apiUrl('/api/sign/attachment'), {
      method: 'POST',
      body: form,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      const code = data.code ?? (response.status === 413 ? 'TOO_LARGE' : 'SIGN_ATTACHMENT_FAILED');
      throw new PublicSignError(response.status, code, data.message);
    }
    return (await response.json()) as PublicSignFieldAttachment;
  },

  verifyPublic: async (input: { certificateCode: string; fileSha256: string }): Promise<PublicCertificateVerifyResponse> => {
    const response = await postPublicResponse('/api/sign/verify', input);
    // Public verify returns an opaque 404 across hash mismatch, unknown code, and MODULE_OFF.
    if (response.status === 404) {
      return { matched: false, certificateCode: input.certificateCode };
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new PublicSignError(response.status, data.code ?? 'VERIFY_FAILED', data.message);
    }
    const payload = (await response.json()) as PublicCertificateVerifyResponse;
    return {
      ...payload,
      certificateCode: payload.certificateCode ?? input.certificateCode,
    };
  },
};

export type PublicDirectSignViewState =
  | {
      state: 'passcode_required';
      passcodeRequired: true;
      orgName: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
      passcodeHint: string | null;
      passcodeLockedUntil: string | null;
      inPerson?: boolean;
    }
  | {
      state: 'otp_required';
      orgName: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
      description: string | null;
      roleLabel: string;
      signerRole: 'signer' | 'approver';
      requireEmailOtp: true;
    }
  | {
      state: 'ready';
      orgName: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
      description: string | null;
      message: string | null;
      roleLabel: string;
      signerRole: 'signer' | 'approver';
      emailRequired: boolean;
      requireEmailOtp: boolean;
      otpVerified: boolean;
      verifiedEmail: string | null;
      pageCount: number;
      pageDimensions?: Array<{ pageNumber: number; widthPt: number; heightPt: number }>;
      fieldCount: number;
      mergeVariables?: string[];
      formFields?: SignDirectFormField[];
      intakeSchema?: SignDirectIntakeField[] | null;
      hasCountersigner?: boolean;
      countersignerRoleLabel?: string | null;
      sharedSummary?: SignSharedSummary | null;
    }
  | {
      state: 'already_completed';
      orgName?: string;
      branding?: SignPublicBranding | null | undefined;
      title: string;
      status: string;
      signerRole?: 'signer' | 'approver';
      signerName?: string;
      roleLabel?: string;
      completedAt?: string | null;
      hasSealedPdf?: boolean;
      hasCertificate?: boolean;
      sealedSha256?: string | null;
      hasCountersigner?: boolean;
      countersignerRoleLabel?: string | null;
      signers?: readonly SignPublicSignerProgress[];
    };

export interface PublicDirectOtpRequestResult {
  sent: boolean;
  expiresInMinutes: number;
  maskedEmail: string | null;
}

export interface PublicDirectOtpVerifyResult {
  ok: boolean;
  locked: boolean;
  attemptsRemaining: number;
  expired?: boolean;
  notReady?: boolean;
  otpSessionToken?: string;
  verifiedEmail?: string;
}

export interface PublicDirectStartResult {
  envelopeId: string;
  signerId: string;
  signingToken: string;
  expiresAt: string;
}

// Public direct signing ceremony endpoints (/-/sign/d#<token>, #3551): token sits exclusively inside JSON POST bodies.
export const publicDirectSignApi = {
  view: async (token: string, otpSessionToken?: string | null): Promise<PublicDirectSignViewState> => {
    const raw = await postPublicJson<Record<string, unknown>>('/api/sign/direct/view', {
      token,
      ...(otpSessionToken ? { otpSessionToken } : {}),
    });
    return normalizePublicDirectView(raw);
  },

  pdf: async (token: string, otpSessionToken?: string | null): Promise<Uint8Array> => {
    const response = await postPublicResponse('/api/sign/direct/pdf', {
      token,
      ...(otpSessionToken ? { otpSessionToken } : {}),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new PublicSignError(response.status, data.code ?? 'SIGN_PDF_UNAVAILABLE', data.message);
    }
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  },

  requestOtp: (token: string, email: string) =>
    postPublicJson<PublicDirectOtpRequestResult>('/api/sign/direct/otp/request', { token, email }),

  verifyOtp: async (token: string, email: string, code: string): Promise<PublicDirectOtpVerifyResult> => {
    const response = await postPublicResponse('/api/sign/direct/otp/verify', { token, email, code });
    if (response.status === 200 || response.status === 401 || response.status === 423) {
      return (await response.json()) as PublicDirectOtpVerifyResult;
    }
    const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
    throw new PublicSignError(response.status, data.code ?? 'SIGN_LINK_INVALID', data.message);
  },

  start: (input: {
    token: string;
    name: string;
    email?: string | null;
    otpSessionToken?: string | null;
    mergeValues?: Record<string, string>;
    fieldValues?: SignDirectFieldValues;
    intakeValues?: Record<string, string>;
  }) =>
    postPublicJson<PublicDirectStartResult>('/api/sign/direct/start', {
      token: input.token,
      name: input.name,
      ...(input.email ? { email: input.email } : {}),
      ...(input.otpSessionToken ? { otpSessionToken: input.otpSessionToken } : {}),
      ...(input.mergeValues ? { mergeValues: input.mergeValues } : {}),
      ...(input.fieldValues ? { fieldValues: input.fieldValues } : {}),
      ...(input.intakeValues ? { intakeValues: input.intakeValues } : {}),
    }),
};

export interface PublicHubTemplateItem {
  templateId: string;
  title: string;
  description: string | null;
  roleLabel: string;
  signerRole: 'signer' | 'approver';
  requireEmailOtp: boolean;
  pageCount: number;
  hasMergeVariables?: boolean;
  hasCountersigner?: boolean;
}

export interface PublicHubListResponse {
  orgSlug: string;
  orgName: string;
  branding?: SignPublicBranding | null | undefined;
  items: PublicHubTemplateItem[];
}

function publicHubPathOf(orgSlug: string): string {
  return `/api/sign/public-hub/${encodeURIComponent(orgSlug.trim().toLowerCase())}`;
}

function normalizePublicDirectView(raw: Record<string, unknown>): PublicDirectSignViewState {
  const branding = raw.branding !== undefined ? sanitizeSignPublicBranding(raw.branding) : undefined;
  if (raw.state === 'already_completed') {
    const rawSigners = Array.isArray(raw.signers)
      ? (raw.signers as Record<string, unknown>[])
          .filter(
            (entry): entry is Record<string, unknown> =>
              Boolean(entry && typeof entry === 'object' && typeof entry.name === 'string' && typeof entry.status === 'string'),
          )
          .map((entry): SignPublicSignerProgress => ({
            name: String(entry.name),
            roleLabel: typeof entry.roleLabel === 'string' ? entry.roleLabel : '',
            signerRole: entry.signerRole === 'approver' ? 'approver' : 'signer',
            routingOrder: typeof entry.routingOrder === 'number' ? entry.routingOrder : 1,
            status: String(entry.status),
            signedAt: typeof entry.signedAt === 'string' ? entry.signedAt : null,
          }))
      : undefined;
    return {
      state: 'already_completed',
      ...(typeof raw.orgName === 'string' ? { orgName: raw.orgName } : {}),
      ...(branding !== undefined ? { branding } : {}),
      title: String(raw.title ?? ''),
      status: String(raw.status ?? 'completed'),
      ...(raw.signerRole === 'approver' || raw.signerRole === 'signer' ? { signerRole: raw.signerRole } : {}),
      ...(typeof raw.signerName === 'string' && raw.signerName.trim() ? { signerName: raw.signerName.trim() } : {}),
      ...(typeof raw.roleLabel === 'string' && raw.roleLabel.trim() ? { roleLabel: raw.roleLabel.trim() } : {}),
      completedAt: typeof raw.completedAt === 'string' ? raw.completedAt : null,
      hasSealedPdf: raw.hasSealedPdf === true,
      hasCertificate: raw.hasCertificate === true,
      ...(typeof raw.sealedSha256 === 'string' && raw.sealedSha256.trim()
        ? { sealedSha256: raw.sealedSha256.trim() }
        : {}),
      ...(typeof raw.hasCountersigner === 'boolean' ? { hasCountersigner: raw.hasCountersigner } : {}),
      ...(raw.countersignerRoleLabel !== undefined
        ? { countersignerRoleLabel: typeof raw.countersignerRoleLabel === 'string' ? raw.countersignerRoleLabel : null }
        : {}),
      ...(rawSigners && rawSigners.length > 0 ? { signers: rawSigners } : {}),
    };
  }
  if (raw.state === 'otp_required') {
    return {
      state: 'otp_required',
      orgName: typeof raw.orgName === 'string' ? raw.orgName : '',
      ...(branding !== undefined ? { branding } : {}),
      title: String(raw.title ?? ''),
      description: typeof raw.description === 'string' ? raw.description : null,
      roleLabel: typeof raw.roleLabel === 'string' ? raw.roleLabel : '',
      signerRole: raw.signerRole === 'approver' ? 'approver' : 'signer',
      requireEmailOtp: true,
    };
  }
  return {
    state: 'ready',
    orgName: typeof raw.orgName === 'string' ? raw.orgName : '',
    ...(branding !== undefined ? { branding } : {}),
    title: String(raw.title ?? ''),
    description: typeof raw.description === 'string' ? raw.description : null,
    message: typeof raw.message === 'string' ? raw.message : null,
    roleLabel: typeof raw.roleLabel === 'string' ? raw.roleLabel : '',
    signerRole: raw.signerRole === 'approver' ? 'approver' : 'signer',
    emailRequired: Boolean(raw.emailRequired),
    requireEmailOtp: Boolean(raw.requireEmailOtp),
    otpVerified: Boolean(raw.otpVerified),
    verifiedEmail: typeof raw.verifiedEmail === 'string' ? raw.verifiedEmail : null,
    pageCount: Number(raw.pageCount ?? 1),
    ...(Array.isArray(raw.pageDimensions)
      ? { pageDimensions: raw.pageDimensions as Array<{ pageNumber: number; widthPt: number; heightPt: number }> }
      : {}),
    fieldCount: Number(raw.fieldCount ?? 0),
    ...(Array.isArray(raw.mergeVariables)
      ? { mergeVariables: raw.mergeVariables.filter((v): v is string => typeof v === 'string') }
      : {}),
    ...(Array.isArray(raw.formFields)
      ? {
          formFields: raw.formFields.flatMap((entry): SignDirectFormField[] => {
            if (!entry || typeof entry !== 'object') return [];
            const item = entry as Record<string, unknown>;
            const ft = item.fieldType;
            if (
              typeof item.id !== 'string' ||
              (ft !== 'text' && ft !== 'date' && ft !== 'number' && ft !== 'checkbox' && ft !== 'dropdown' && ft !== 'radio')
            ) {
              return [];
            }
            return [
              {
                id: item.id,
                fieldKey: typeof item.fieldKey === 'string' ? item.fieldKey : null,
                fieldType: ft,
                label: typeof item.label === 'string' ? item.label : null,
                required: Boolean(item.required),
                options: Array.isArray(item.options)
                  ? item.options.filter((o): o is string => typeof o === 'string')
                  : null,
              },
            ];
          }),
        }
      : {}),
    ...(() => {
      const parsedIntake = zSignDirectIntakeSchema.safeParse(raw.intakeSchema);
      return parsedIntake.success ? { intakeSchema: parsedIntake.data } : { intakeSchema: null };
    })(),
    ...(typeof raw.hasCountersigner === 'boolean' ? { hasCountersigner: raw.hasCountersigner } : {}),
    ...(raw.countersignerRoleLabel !== undefined
      ? { countersignerRoleLabel: typeof raw.countersignerRoleLabel === 'string' ? raw.countersignerRoleLabel : null }
      : {}),
    ...(normalizePublicSharedSummary(raw.sharedSummary)
      ? { sharedSummary: normalizePublicSharedSummary(raw.sharedSummary) }
      : {}),
  };
}

// Public self-service template hub endpoints (/-/sign/p/$orgSlug, Slice 4d, #3820): zero cookies, zero Referer, zero raw link tokens.
export const publicHubSignApi = {
  list: async (orgSlug: string): Promise<PublicHubListResponse> => {
    const response = await fetch(apiUrl(publicHubPathOf(orgSlug)), {
      method: 'GET',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new PublicSignError(response.status, data.code ?? 'NOT_FOUND', data.message);
    }
    const raw = (await response.json()) as PublicHubListResponse;
    return raw.branding !== undefined
      ? { ...raw, branding: sanitizeSignPublicBranding(raw.branding) }
      : raw;
  },

  view: async (orgSlug: string, templateId: string, otpSessionToken?: string | null): Promise<PublicDirectSignViewState> => {
    const raw = await postPublicJson<Record<string, unknown>>(publicHubPathOf(orgSlug), {
      action: 'view',
      templateId,
      ...(otpSessionToken ? { otpSessionToken } : {}),
    });
    return normalizePublicDirectView(raw);
  },

  pdf: async (orgSlug: string, templateId: string, otpSessionToken?: string | null): Promise<Uint8Array> => {
    const response = await postPublicResponse(publicHubPathOf(orgSlug), {
      action: 'pdf',
      templateId,
      ...(otpSessionToken ? { otpSessionToken } : {}),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new PublicSignError(response.status, data.code ?? 'SIGN_PDF_UNAVAILABLE', data.message);
    }
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  },

  requestOtp: (orgSlug: string, templateId: string, email: string) =>
    postPublicJson<PublicDirectOtpRequestResult>(publicHubPathOf(orgSlug), {
      action: 'otp_request',
      templateId,
      email,
    }),

  verifyOtp: async (orgSlug: string, templateId: string, email: string, code: string): Promise<PublicDirectOtpVerifyResult> => {
    const response = await postPublicResponse(publicHubPathOf(orgSlug), {
      action: 'otp_verify',
      templateId,
      email,
      code,
    });
    if (response.status === 200 || response.status === 401 || response.status === 423) {
      return (await response.json()) as PublicDirectOtpVerifyResult;
    }
    const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
    throw new PublicSignError(response.status, data.code ?? 'SIGN_LINK_INVALID', data.message);
  },

  start: (input: {
    orgSlug: string;
    templateId: string;
    name: string;
    email?: string | null;
    otpSessionToken?: string | null;
    mergeValues?: Record<string, string>;
  }) =>
    postPublicJson<PublicDirectStartResult>(publicHubPathOf(input.orgSlug), {
      action: 'start',
      templateId: input.templateId,
      name: input.name,
      ...(input.email ? { email: input.email } : {}),
      ...(input.otpSessionToken ? { otpSessionToken: input.otpSessionToken } : {}),
      ...(input.mergeValues ? { mergeValues: input.mergeValues } : {}),
    }),
};

// Issuing or rotating a link is for the envelope's creator, an owner or an admin, whatever the kind (#4530: a meeting-minutes envelope is no longer an exception).
export function canManageEnvelopeLinks(input: {
  role: string | null | undefined;
  userId: string | null | undefined;
  createdBy: string | null | undefined;
}): boolean {
  if (!input.role) return false;
  if (input.role === 'owner' || input.role === 'admin') return true;
  if (input.role === 'member' && input.userId && input.createdBy === input.userId) return true;
  return false;
}

// Voiding an envelope is restricted to owners, admins, or the envelope creator (#4647).
export function canVoidEnvelope(input: {
  role: string | null | undefined;
  userId: string | null | undefined;
  createdBy: string | null | undefined;
}): boolean {
  if (!input.role) return false;
  if (input.role === 'owner' || input.role === 'admin') return true;
  if (input.role === 'member') {
    return Boolean(input.userId && input.createdBy === input.userId);
  }
  return false;
}
