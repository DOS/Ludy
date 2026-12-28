// SPDX-License-Identifier: AGPL-3.0-only
// Envelope detail, pure-JS PDF field placer, Vy AI proposal overlays, send confirmation, and audit evidence (#3325).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { FieldOptionsAndAttachmentEditor } from '../components/sign/field-options-editor.tsx';
import { FieldValidationEditor } from '../components/sign/field-validation-editor.tsx';
import { formatIctDateTime } from '../lib/sign-business-hours.ts';
import { scheduledSendAtOf } from '../lib/sign-send-later.ts';
import { FieldLogicEditor } from '../components/sign/field-logic-editor.tsx';
import { FieldOverlayLayer, PricingTableConfigEditor } from '../components/sign/field-placer.tsx';
import type { SignAiSuggestLogicResult, SignIntakeCheckResult } from '@ludy/kernel-contract';
import {
  DocxWarningsAlert,
  clearCreatedDocxWarnings,
  saveCreatedDocxWarnings,
} from '../components/sign/docx-conversion-notice.tsx';
import {
  clearAllCreatedDocxWarnings,
  clearPendingDocxListNotices,
  hasLocalDocxNoticeCandidate,
  probeLocalDocxNoticeCandidate,
  readCreatedDocxWarningsWithStatus,
  readPendingDocxListNotice,
  removePendingDocxListNotice,
  sanitizeDocxWarnings,
  type CreatedDocxWarningScope,
  type PendingCreatedDocxNotice,
} from '../lib/sign-docx-notices.ts';
import { EnvelopeChangeRequestsCard } from '../components/sign/envelope-change-requests-card.tsx';
import { EnvelopeCommentsCard } from '../components/sign/envelope-comments-card.tsx';
import { EnvelopeApprovalCard } from '../components/sign/envelope-approval-card.tsx';
import { EnvelopeKycCard } from '../components/sign/envelope-kyc-card.tsx';
import { EnvelopeAttachmentChecklistCard } from '../components/sign/envelope-attachment-checklist-card.tsx';
import { EnvelopeLineageCard } from '../components/sign/envelope-lineage-card.tsx';
import { RenewalTermsCompareCard } from '../components/sign/renewal-terms-compare-card.tsx';
import { EnvelopeObligationsCard } from '../components/sign/envelope-obligations-card.tsx';
import { EnvelopePlaybookCard } from '../components/sign/envelope-playbook-card.tsx';
import { isSaveAsTemplateEligible, SaveAsTemplateDialog } from '../components/sign/save-as-template-dialog.tsx';
import { isSaveAsReusableTemplateEligible } from '../lib/sign-template-filter.ts';
import { PdfCanvasViewer } from '../components/sign/pdf-canvas-viewer.tsx';
import { SignFieldPalettePanel, SignPrepareStudio } from '../components/sign/sign-prepare-studio.tsx';
import { SignPacketManager } from '../components/sign/sign-packet-manager.tsx';
import { SignPacketTabs } from '../components/sign/sign-packet-tabs.tsx';
import { PostSealBridgeCard } from '../components/sign/post-seal-bridge-card.tsx';
import {
  canShowHrContractPostSealCard,
  HrContractPostSealCard,
} from '../components/sign/hr-contract-post-seal-card.tsx';
import { SignHandoverPackageCard } from '../components/sign/sign-handover-package-card.tsx';
import {
  DualCaChallengePanel,
  selectLatestDualCaRequests,
} from '../components/sign/dual-ca-challenge-panel.tsx';
import { SignCompletionHandoffKit } from '../components/sign/sign-completion-handoff-kit.tsx';
import { clearCompletionKitDrafts, isCompletionHandoffEligible } from '../lib/sign-completion-handoff.ts';
import { SignDepositConfigCard } from '../components/sign/sign-deposit-config-card.tsx';
import { InstallmentScheduleCard } from '../components/sign/installment-schedule-card.tsx';
import { SignEnvelopeCadenceCard } from '../components/sign/sign-envelope-cadence-card.tsx';
import { SignSentProgressHero } from '../components/sign/sign-sent-progress-hero.tsx';
import { ExpiryCountdownBanner } from '../components/sign/expiry-countdown-banner.tsx';
import { DeclinedRecoveryCard } from '../components/sign/declined-recovery-card.tsx';
import { SignEnvelopeRecoveryBanner } from '../components/sign/SignEnvelopeRecoveryBanner.tsx';
import { isEnvelopeRecoverable } from '../features/sign/envelope-recovery.ts';
import { SignQuickFollowUpCard } from '../components/sign/SignQuickFollowUpCard.tsx';
import { SignerDeliveryHealthCard } from '../components/sign/signer-delivery-health-card.tsx';
import { AuditTimelineExport } from '../components/sign/audit-timeline-export.tsx';
import { SenderSharedSummaryEditor } from '../components/sign/shared-summary-card.tsx';
import {
  SignerPanel,
  mergeSignerDirectoryOptions,
  type AddSignerFormInput,
  type SignerCrmContactLike,
} from '../components/sign/signer-panel.tsx';
import type {
  DryRunDepositInput,
  DryRunDocumentInput,
  DryRunFieldInput,
  DryRunRoleInput,
} from '../lib/sign-signer-dry-run.ts';
import { SignQrModal } from '../components/sign/sign-qr-modal.tsx';
import { BusinessHoursSendPanel } from '../components/sign/business-hours-send-panel.tsx';
import { PreSendReadinessCard } from '../components/sign/pre-send-readiness-card.tsx';
import {
  SigningOrderPreview,
  computeActiveSignerSwapOrders,
} from '../components/sign/signing-order-preview.tsx';
import { SignSendPreflightChecklist } from '../components/sign/SignSendPreflightChecklist.tsx';
import {
  buildSendPreflightChecks,
  planSendPreflightJump,
  type SendPreflightJumpTarget,
} from '../features/sign/send-preflight.ts';
import { summarizeActingDelegateSigners } from '../features/sign/acting-delegate.ts';
import type { PreSendJumpTarget } from '../lib/sign-presend-validator.ts';
import { SignZaloHandoffPanel } from '../components/sign/sign-zalo-handoff-panel.tsx';
import { VyClauseTrigger } from '../components/sign/vy-clause-panel.tsx';
import { InviteMessagePresets, InviteMobilePreviewCard } from '../components/sign/invite-message-presets.tsx';
import { VyInviteComposer } from '../components/sign/vy-invite-composer.tsx';
import { EntityHeaderBar } from '../components/entity-header-bar.tsx';
import { Empty, ErrorText, isEmailAddress, ListSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { AiActionButton } from '../components/ai-action-button.tsx';
import {
  SignSessionMismatchError,
  canManageEnvelopeLinks,
  canVoidEnvelope,
  downloadSignEnvelopeDossierZip,
  downloadSignEnvelopeKycAuditPdf,
  downloadSignFile,
  downloadSignPdfBytes,
  fetchUserScopeForSession,
  normalizeAiAnalysis,
  readVerifiedSession,
  signApi,
  subscribeSignAuthStateChange,
  useEnvelopeApprovalState,
  useReopenEnvelopeApprovalMutation,
  useRequestEnvelopeApprovalMutation,
  useWithdrawEnvelopeApprovalMutation,
  type SignAiAnalysis,
  type SignApprovalMode,
  type SignApprovalStatus,
  type SignDocxToPdfWarning,
  type SignEnvelopeDocumentSummary,
  type SignEnvelopeExtendExpiryInput,
  type SignFieldRecord,
  type SignProposedField,
  type SignSharedSummary,
  type SignSignerRecord,
} from '../lib/sign-api.ts';
import { canManageSignCa } from '../lib/sign-viewer-role.ts';
import {
  SIGN_DELIVERY_MODES,
  autoFieldKeyFromLabel,
  checkSendReadiness,
  clampFieldBox,
  clearPlacedInitials,
  countInitialedPages,
  createDefaultPricingTableConfig,
  createPlacedFieldBox,
  isChoiceFieldType,
  isPricingTableFieldType,
  normalizeChoiceOptions,
  normalizeFieldPrefillValue,
  nudgeFieldBox,
  planDetectedTagsForSigners,
  planInitialAllPrecedingPages,
  planInitialsForAllSigners,
  SIGN_ATTACHMENT_CHECKLIST_PACKS,
  SIGN_FIELD_PREFILL_MAX_CHARS,
  planAttachmentChecklistPack,
  type SignAttachmentChecklistPackKey,
  resizeFieldBox,
  type DraftFieldPlacement,
  type InitialAllPosition,
  type InitialPageScope,
  type NormalizedBox,
  type SendReadinessIssue,
  type SignDeliveryMode,
  type SignFieldType,
  type SignRoutingMode,
} from '../lib/sign-fields.ts';
import {
  STUDIO_CONTACT_PRESETS,
  canEditDraftEnvelope,
  canRedoFieldHistory,
  canUndoFieldHistory,
  commitDraggedFieldHistory,
  createFieldHistory,
  hasStudioQueryParam,
  matchStudioHistoryShortcut,
  pushFieldHistory,
  redoFieldHistory,
  resolveContactPresetPrefillValue,
  cloneFieldPlacement,
  resolveUniqueContactFieldKey,
  undoFieldHistory,
  type FieldHistoryState,
  type StudioContactPresetId,
  type StudioCrmContactContext,
} from '../lib/sign-prepare-studio.ts';
import { buildInPersonSigningUrl, buildSigningUrl, copyTextToClipboard, rememberSignToken } from '../lib/sign-hash.ts';
import { extractPdfPagesText } from '../lib/sign-pdf.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import {
  canEditEnvelopeCadence,
  canExtendEnvelopeExpiry,
  getEligibleEmailRemindSigners,
  isSignerStalledAfterReminders,
} from '../lib/sign-reminders.ts';
import {
  buildSignZaloRemindDraft,
  canOfferSignZaloHandoff,
  getEligibleSignZaloSigners,
  isConfidentialSignSourceKind,
  type SignZaloHandoffMode,
} from '../lib/sign-zalo-handoff.ts';
import { parseInstallmentHandoffSearch } from '../lib/sign-installment-invoice.ts';
import { extractSignedPricingTable } from '../lib/sign-pricing-invoice.ts';
import { toast } from '../lib/toast.ts';

const SendLaterDialog = lazy(() =>
  import('../components/sign/send-later-dialog.tsx').then((m) => ({ default: m.SendLaterDialog })),
);
const CloneEnvelopeDialog = lazy(() =>
  import('../components/sign/clone-envelope-dialog.tsx').then((m) => ({ default: m.CloneEnvelopeDialog })),
);
const CloneForCounterpartyModal = lazy(() =>
  import('../components/sign/clone-for-counterparty-modal.tsx').then((m) => ({
    default: m.CloneForCounterpartyModal,
  })),
);
const FollowupEnvelopeDialog = lazy(() =>
  import('../components/sign/followup-envelope-dialog.tsx').then((m) => ({ default: m.FollowupEnvelopeDialog })),
);
const AddendumComposer = lazy(() =>
  import('../components/sign/addendum-composer.tsx').then((m) => ({ default: m.AddendumComposer })),
);
const RevisionEnvelopeDialog = lazy(() =>
  import('../components/sign/revision-envelope-dialog.tsx').then((m) => ({ default: m.RevisionEnvelopeDialog })),
);
const SignExtendExpiryDialog = lazy(() =>
  import('../components/sign/sign-extend-expiry-dialog.tsx').then((m) => ({ default: m.SignExtendExpiryDialog })),
);
const SignSmartRemindDialog = lazy(() =>
  import('../components/sign/sign-smart-remind-dialog.tsx').then((m) => ({ default: m.SignSmartRemindDialog })),
);
const EnvelopeEngagementCard = lazy(() =>
  import('../components/sign/envelope-engagement-card.tsx').then((m) => ({ default: m.EnvelopeEngagementCard })),
);
const SignCounterQrDialog = lazy(() =>
  import('../components/sign/sign-counter-qr-dialog.tsx').then((m) => ({ default: m.SignCounterQrDialog })),
);
const SignSignerDryRunDialog = lazy(() =>
  import('../components/sign/sign-signer-dry-run-dialog.tsx').then((m) => ({ default: m.SignSignerDryRunDialog })),
);
const SignEnvelopeCoverSheetDialog = lazy(() =>
  import('../components/sign/SignEnvelopeCoverSheetDialog.tsx').then((m) => ({
    default: m.SignEnvelopeCoverSheetDialog,
  })),
);
const FilingCoverSheetModal = lazy(() =>
  import('../components/sign/filing-cover-sheet-modal.tsx').then((m) => ({
    default: m.FilingCoverSheetModal,
  })),
);
const PostSignHandoverModal = lazy(() =>
  import('../components/sign/post-sign-handover-modal.tsx').then((m) => ({
    default: m.PostSignHandoverModal,
  })),
);
const CounterpartyHistoryDrawer = lazy(() =>
  import('../components/sign/counterparty-history-drawer.tsx').then((m) => ({
    default: m.CounterpartyHistoryDrawer,
  })),
);
const VersionDiffDialog = lazy(() =>
  import('../components/sign/version-diff-dialog.tsx').then((m) => ({ default: m.VersionDiffDialog })),
);
const VyClauseSheet = lazy(() =>
  import('../components/sign/vy-clause-panel.tsx').then((m) => ({ default: m.VyClauseSheet })),
);

function useEverOpened(open: boolean): boolean {
  const [everOpened, setEverOpened] = useState(open);
  useEffect(() => {
    if (open) {
      setEverOpened(true);
    }
  }, [open]);
  return open || everOpened;
}

export type ResolveDetailDocxWarningsResult =
  | {
      status: 'resolved';
      warnings: readonly SignDocxToPdfWarning[];
      org: string;
      userId: string;
    }
  | { status: 'none' }
  | { status: 'retryable_error' };

export async function resolveDetailDocxWarnings(deps: {
  envelopeId: string;
  slug: string;
  noticeOrg: string | null;
  currentUserId: string | null;
  pendingNotice?: PendingCreatedDocxNotice | null | undefined;
  resolveCurrentSessionId: () => Promise<string | null>;
  resolveUserScope?: (expectedSessionId?: string | null) => Promise<{
    orgId?: string | null | undefined;
    userId?: string | null | undefined;
    sessionId?: string | null | undefined;
  } | null>;
  isStillValid?: (() => boolean) | undefined;
}): Promise<ResolveDetailDocxWarningsResult> {
  if (!deps.envelopeId || !deps.slug) return { status: 'none' };
  const usesLiveStore = deps.pendingNotice === undefined;
  const initialProbe = usesLiveStore
    ? probeLocalDocxNoticeCandidate(deps.envelopeId, deps.slug)
    : 'present';
  if (initialProbe === 'none') {
    return { status: 'none' };
  }
  if (initialProbe === 'storage_error') {
    return { status: 'retryable_error' };
  }
  if (deps.isStillValid && !deps.isStillValid()) return { status: 'none' };

  let liveSessionId: string | null;
  try {
    liveSessionId = await deps.resolveCurrentSessionId();
  } catch {
    return { status: 'retryable_error' };
  }
  if (deps.isStillValid && !deps.isStillValid()) {
    return { status: 'none' };
  }
  if (!liveSessionId) {
    return { status: 'none' };
  }

  let resolvedOrgId: string | null = deps.noticeOrg;
  let resolvedUserId: string | null = deps.currentUserId;
  if (deps.resolveUserScope) {
    let fetched: {
      orgId?: string | null | undefined;
      userId?: string | null | undefined;
      sessionId?: string | null | undefined;
    } | null;
    try {
      fetched = await deps.resolveUserScope(liveSessionId);
    } catch (err) {
      if (err instanceof SignSessionMismatchError) {
        return { status: 'none' };
      }
      return { status: 'retryable_error' };
    }
    if (!fetched) return { status: 'none' };
    if (fetched.sessionId && fetched.sessionId !== liveSessionId) {
      return { status: 'none' };
    }
    resolvedOrgId = fetched.orgId ?? null;
    resolvedUserId = fetched.userId ?? null;
  }

  let finalSessionId: string | null;
  try {
    finalSessionId = await deps.resolveCurrentSessionId();
  } catch {
    return { status: 'retryable_error' };
  }
  if (!finalSessionId || finalSessionId !== liveSessionId) {
    return { status: 'none' };
  }
  if (!resolvedOrgId || !resolvedUserId) {
    return { status: 'none' };
  }
  if (deps.isStillValid && !deps.isStillValid()) {
    return { status: 'none' };
  }

  const storedResult = readCreatedDocxWarningsWithStatus(deps.envelopeId, {
    org: resolvedOrgId,
    userId: resolvedUserId,
  });
  if (storedResult.warnings.length > 0) {
    if (usesLiveStore) {
      removePendingDocxListNotice(deps.envelopeId);
    }
    return {
      status: 'resolved',
      warnings: storedResult.warnings,
      org: resolvedOrgId,
      userId: resolvedUserId,
    };
  }

  const candidateNotice = usesLiveStore
    ? readPendingDocxListNotice(deps.envelopeId, deps.slug)
    : deps.pendingNotice;
  if (!candidateNotice) {
    if (!storedResult.storageReadable) {
      return { status: 'retryable_error' };
    }
    return { status: 'none' };
  }
  if (candidateNotice.envelopeId !== deps.envelopeId || candidateNotice.slug !== deps.slug) {
    return { status: 'none' };
  }
  if (!candidateNotice.userId && !candidateNotice.sessionId) return { status: 'none' };
  if (candidateNotice.sessionId && liveSessionId !== candidateNotice.sessionId) {
    clearPendingDocxListNotices({ mismatchSessionId: liveSessionId });
    return { status: 'none' };
  }
  if (candidateNotice.userId && resolvedUserId !== candidateNotice.userId) {
    clearPendingDocxListNotices({ mismatchUserId: resolvedUserId });
    return { status: 'none' };
  }
  const cleanWarnings = sanitizeDocxWarnings(candidateNotice.warnings);
  if (cleanWarnings.length === 0) return { status: 'none' };

  // Verify request validity and live pending status immediately before persisting so concurrent resolves or dismissals cannot resurrect warnings.
  if (deps.isStillValid && !deps.isStillValid()) {
    return { status: 'none' };
  }
  if (usesLiveStore && !readPendingDocxListNotice(deps.envelopeId, deps.slug)) {
    return { status: 'none' };
  }

  const persisted = saveCreatedDocxWarnings(deps.envelopeId, cleanWarnings, {
    org: resolvedOrgId,
    userId: resolvedUserId,
  });
  if (persisted) {
    removePendingDocxListNotice(deps.envelopeId);
  }
  return {
    status: 'resolved',
    warnings: cleanWarnings,
    org: resolvedOrgId,
    userId: resolvedUserId,
  };
}

function toDraftPlacements(fields: readonly SignFieldRecord[]): DraftFieldPlacement[] {
  return fields.map((f) => ({
    localId: f.id,
    documentId: f.documentId ?? null,
    signerId: f.signerId,
    fieldType: f.fieldType,
    pageNumber: f.pageNumber,
    xNorm: f.xNorm,
    yNorm: f.yNorm,
    wNorm: f.wNorm,
    hNorm: f.hNorm,
    label: f.label,
    required: f.required,
    proposedByAi: f.proposedByAi,
    fontSizePt: f.fontSizePt,
    options: Array.isArray(f.options) ? [...f.options] : (f.options ?? null),
    fieldKey: f.fieldKey ?? null,
    condition: f.condition ?? null,
    formula: f.formula ?? null,
    validation: f.validation ?? null,
    prefillValue: f.fieldType === 'text' ? (f.valueText ?? null) : null,
  }));
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

export function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const yyyy = String(date.getFullYear()).padStart(4, '0');
  return `${yyyy}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())}T${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`;
}

export function fromDatetimeLocalValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export { canManageEnvelopeLinks, canVoidEnvelope };

/**
 * Resolves active Doc 1 source file ID, SHA-256, and reusable in-memory bytes for
 * evidence/obligation/playbook actions when original Doc 1 was removed from a draft packet.
 */
export function resolvePrimaryEnvelopeSource(
  envelope: { sourceFileId: string | null; sourceSha256: string; sealedFileId: string | null },
  documents: ReadonlyArray<{ fileId: string | null; sourceSha256: string; docIndex: number }>,
  activeDoc: { docIndex: number } | null,
  loadedPdfBytes: Uint8Array | null,
): {
  sourceFileId: string | null;
  sourceSha256: string;
  reusableDoc1Bytes: Uint8Array | null;
} {
  const doc1 = documents[0] ?? null;
  const sourceFileId = doc1?.fileId ?? envelope.sourceFileId;
  const sourceSha256 = doc1?.sourceSha256 ?? envelope.sourceSha256;
  const viewingDoc1Original = !envelope.sealedFileId && activeDoc?.docIndex === 1;
  return {
    sourceFileId,
    sourceSha256,
    reusableDoc1Bytes: viewingDoc1Original ? loadedPdfBytes : null,
  };
}

export type EnvelopeStudioSendDisabledReasonKey =
  | `sendConfirm.readyHints.${SendReadinessIssue}`
  | `approval.banners.${SignApprovalStatus}.body`
  | 'approval.staleAlertBody';

/**
 * Resolves the disabled-Send explanation key for SignPrepareStudio so approval-blocked
 * envelopes never fall through to the generic missing-signature hint.
 */
export function resolveEnvelopeStudioSendDisabledReasonKey(params: {
  readinessIssue: SendReadinessIssue | null;
  configuredApproversCount: number;
  approvalStatus: SignApprovalStatus;
  approvalContentStale: boolean;
}): EnvelopeStudioSendDisabledReasonKey | null {
  const { readinessIssue, configuredApproversCount, approvalStatus, approvalContentStale } = params;
  if (readinessIssue !== null) {
    return `sendConfirm.readyHints.${readinessIssue}`;
  }
  if (approvalStatus === 'pending') {
    return 'approval.banners.pending.body';
  }
  if (approvalStatus === 'changes_requested') {
    return 'approval.banners.changes_requested.body';
  }
  if (approvalStatus === 'approved') {
    return approvalContentStale ? 'approval.staleAlertBody' : null;
  }
  if (configuredApproversCount > 0) {
    return 'approval.banners.none.body';
  }
  return null;
}

export function filterPendingProposalsForSigners(
  proposals: readonly SignProposedField[],
  signers: readonly SignSignerRecord[],
  dismissedProposalIds: readonly string[],
): SignProposedField[] {
  const assignableIds = new Set(signers.filter((s) => s.signerRole !== 'cc').map((s) => s.id));
  const dismissed = new Set(dismissedProposalIds);
  return proposals.filter((p) => assignableIds.has(p.signerId) && !dismissed.has(p.proposalId));
}

function DetailSidebarSection({
  title,
  badge,
  defaultOpen = false,
  autoOpen = false,
  testId,
  children,
}: {
  title: string;
  badge?: ReactNode;
  defaultOpen?: boolean;
  autoOpen?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen || autoOpen);

  useEffect(() => {
    if (autoOpen) {
      setOpen(true);
    }
  }, [autoOpen]);

  return (
    <DisclosureCard
      title={title}
      badge={badge}
      open={open}
      onOpenChange={setOpen}
      data-testid={testId}
    >
      <div className="[&_[data-slot=card]]:border-0 [&_[data-slot=card]]:bg-transparent [&_[data-slot=card]]:py-2 [&_[data-slot=card]]:shadow-none [&_[data-slot=card]]:ring-0 [&_[data-slot=card-title]]:hidden">
        {children}
      </div>
    </DisclosureCard>
  );
}

export function MintedZaloLinksCard({
  mintedLinks,
  signers,
  onOpenQr,
}: {
  mintedLinks: ReadonlyArray<{ signerId: string; url: string }>;
  signers: readonly Pick<SignSignerRecord, 'id' | 'name'>[];
  onOpenQr: (target: { url: string; signerName: string }, trigger: HTMLButtonElement) => void;
}) {
  const t = useTranslations('sign');
  if (mintedLinks.length === 0) return null;
  return (
    <Card data-testid="minted-zalo-links-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">{t('actions.copyZalo')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {mintedLinks.map((entry) => {
          const signerName = signers.find((s) => s.id === entry.signerId)?.name ?? entry.signerId;
          return (
            <div key={entry.signerId} className="flex flex-wrap items-end gap-2">
              <CopyField
                value={entry.url}
                label={signerName}
                copyLabel={t('actions.copyZalo')}
                onCopied={() => toast(t('actions.linkCopiedToast'))}
                className="min-w-0 flex-1"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 shrink-0"
                onClick={(event) => onOpenQr({ url: entry.url, signerName }, event.currentTarget)}
                data-testid={`zalo-link-qr-btn-${entry.signerId}`}
              >
                {t('qrHandoff.showQrButton')}
              </Button>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

export function InPersonSessionBody({
  session,
  qrOpen,
  onQrOpenChange,
  qrTriggerRef,
}: {
  session: {
    signerId: string;
    signerName: string;
    url: string;
    expiresAt: string;
  };
  qrOpen: boolean;
  onQrOpenChange: (open: boolean) => void;
  qrTriggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslations('sign');
  const f = useFormat();
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <CopyField
          value={session.url}
          label={t('inPersonDialog.urlLabel')}
          copyLabel={t('inPersonDialog.copyIncognitoButton')}
          onCopied={() => toast(t('inPersonDialog.copiedIncognitoToast'))}
        />
        <p className="text-xs text-muted-foreground">
          {t('inPersonDialog.expiresAtHint', { time: f.dateTime(session.expiresAt) })}
        </p>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Button
          ref={qrTriggerRef}
          type="button"
          variant="secondary"
          className="min-h-11 flex-1"
          onClick={() => onQrOpenChange(true)}
          data-testid="in-person-qr-btn"
        >
          {t('qrHandoff.inPersonButton')}
        </Button>
        <Button
          type="button"
          className="min-h-11 flex-1"
          onClick={() => {
            window.open(session.url, '_blank', 'noopener,noreferrer');
          }}
          data-testid="in-person-open-tab-btn"
        >
          {t('inPersonDialog.openIsolatedTabButton')}
        </Button>
      </div>
      <SignQrModal
        open={qrOpen}
        onOpenChange={onQrOpenChange}
        title={t('qrHandoff.inPersonModalTitle')}
        description={t('qrHandoff.inPersonModalDescription', { signer: session.signerName })}
        url={session.url}
        signerName={session.signerName}
        inPerson
        triggerRef={qrTriggerRef}
        testId="in-person-qr-modal"
      />
    </div>
  );
}

export function SignEnvelopeDetailPage() {
  const t = useTranslations('sign');
  const common = useTranslations('common');
  const f = useFormat();
  const navigate = useNavigate();
  const { slug = '', id = '' } = useParams({ strict: false }) as { slug?: string; id?: string };

  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1.0);
  const [activeDocKey, setActiveDocKey] = useState('doc-1');
  const [detectedPages, setDetectedPages] = useState<number | null>(null);
  const [activeSignerId, setActiveSignerId] = useState<string | null>(null);
  const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
  const [initialAllPosition, setInitialAllPosition] = useState<InitialAllPosition>('bottom-right');
  const [initialAllScope, setInitialAllScope] = useState<InitialPageScope>('preceding');
  const [fieldHistory, setFieldHistory] = useState<FieldHistoryState>(() => createFieldHistory([]));
  const draftFields = fieldHistory.present;
  const canUndoFields = canUndoFieldHistory(fieldHistory);
  const canRedoFields = canRedoFieldHistory(fieldHistory);
  const [snappingEnabled, setSnappingEnabled] = useState(true);
  const [studioOpen, setStudioOpen] = useState(() =>
    typeof window !== 'undefined' ? hasStudioQueryParam(window.location.search) : false,
  );
  const studioTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [addingSelfSigner, setAddingSelfSigner] = useState(false);
  const [fieldsDirty, setFieldsDirty] = useState(false);
  const [dirtyMetaFields, setDirtyMetaFields] = useState<
    ReadonlySet<'title' | 'subject' | 'message' | 'expiresAt' | 'autoRemindBeforeExpiry'>
  >(new Set());
  const metaDirty = dirtyMetaFields.size > 0;
  const fieldsEditRevRef = useRef(0);
  const metaEditRevRef = useRef(0);
  const metaBaseVersionRef = useRef<number | null>(null);
  const pendingActiveSignerIdRef = useRef<string | null>(null);
  const [dismissedProposalIds, setDismissedProposalIds] = useState<string[]>([]);
  const [aiAnalysisOverride, setAiAnalysisOverride] = useState<SignAiAnalysis | null>(null);

  const [titleInput, setTitleInput] = useState('');
  const [subjectInput, setSubjectInput] = useState('');
  const [messageInput, setMessageInput] = useState('');
  const [expiresAtInput, setExpiresAtInput] = useState('');
  const [autoRemindInput, setAutoRemindInput] = useState(true);
  const [sendDialogOpen, setSendDialogOpen] = useState(false);
  const [reorderPending, setReorderPending] = useState(false);
  const [sendLaterOpen, setSendLaterOpen] = useState(false);
  const [smartRemindOpen, setSmartRemindOpen] = useState(false);
  const [smartRemindSignerId, setSmartRemindSignerId] = useState<string | null>(null);
  const [followupOpen, setFollowupOpen] = useState(false);
  const [addendumOpen, setAddendumOpen] = useState(false);
  const mountAddendumDialog = useEverOpened(addendumOpen);
  const addendumTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [cloneCounterpartyOpen, setCloneCounterpartyOpen] = useState(false);
  const mountCloneCounterpartyDialog = useEverOpened(cloneCounterpartyOpen);
  const cloneCounterpartyTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [cloneDialogOpen, setCloneDialogOpen] = useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [diffParentId, setDiffParentId] = useState<string | null>(null);
  const [vyOpen, setVyOpen] = useState(false);
  const mountVySheet = useEverOpened(vyOpen);
  const [vyLogicResult, setVyLogicResult] = useState<SignAiSuggestLogicResult | null>(null);
  const vyTriggerRef = useRef<HTMLButtonElement>(null);
  const [voidDialogOpen, setVoidDialogOpen] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [mintedLinks, setMintedLinks] = useState<Array<{ signerId: string; url: string }>>([]);
  const [qrModalTarget, setQrModalTarget] = useState<{ url: string; signerName: string } | null>(null);
  const qrModalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [inPersonQrOpen, setInPersonQrOpen] = useState(false);
  const inPersonQrTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [correctTarget, setCorrectTarget] = useState<SignSignerRecord | null>(null);
  const [correctName, setCorrectName] = useState('');
  const [correctEmail, setCorrectEmail] = useState('');
  const [correctPhone, setCorrectPhone] = useState('');
  const [correctDeliveryMode, setCorrectDeliveryMode] = useState<SignDeliveryMode>('link');
  const [correctRequireOtp, setCorrectRequireOtp] = useState(false);
  const [correctFormError, setCorrectFormError] = useState<string | null>(null);
  const [inPersonSignerId, setInPersonSignerId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'documents' | 'actions' | 'audit' | 'obligations'>('documents');
  const [counterQrSignerId, setCounterQrSignerId] = useState<string | null>(null);
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const mountDryRunDialog = useEverOpened(dryRunOpen);
  const dryRunTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [coverSheetOpen, setCoverSheetOpen] = useState(false);
  const mountCoverSheetDialog = useEverOpened(coverSheetOpen);
  const coverSheetTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [filingCoverOpen, setFilingCoverOpen] = useState(false);
  const mountFilingCoverModal = useEverOpened(filingCoverOpen);
  const filingCoverTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [postSignHandoverOpen, setPostSignHandoverOpen] = useState(false);
  const mountPostSignHandoverModal = useEverOpened(postSignHandoverOpen);
  const postSignHandoverTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [counterpartyHistoryOpen, setCounterpartyHistoryOpen] = useState(false);
  const mountCounterpartyHistoryDrawer = useEverOpened(counterpartyHistoryOpen);
  const counterpartyHistoryTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setDetailTab('documents');
    setDryRunOpen(false);
    setCoverSheetOpen(false);
    setFilingCoverOpen(false);
    setPostSignHandoverOpen(false);
    setCounterpartyHistoryOpen(false);
    setAddendumOpen(false);
    setCloneCounterpartyOpen(false);
    setStudioOpen(typeof window !== 'undefined' ? hasStudioQueryParam(window.location.search) : false);
  }, [slug, id]);
  const kycSectionRef = useRef<HTMLDivElement | null>(null);
  const [inPersonSession, setInPersonSession] = useState<{
    signerId: string;
    signerName: string;
    url: string;
    expiresAt: string;
  } | null>(null);
  const inPersonDialogGenRef = useRef(0);
  const inPersonSignerIdRef = useRef<string | null>(null);

  const selectInPersonDialogSigner = useCallback((nextSignerId: string | null) => {
    inPersonDialogGenRef.current += 1;
    inPersonSignerIdRef.current = nextSignerId;
    setInPersonSignerId(nextSignerId);
    setInPersonSession(null);
    setInPersonQrOpen(false);
  }, []);

  useEffect(() => {
    selectInPersonDialogSigner(null);
    setCounterQrSignerId(null);
    return () => {
      inPersonDialogGenRef.current += 1;
      inPersonSignerIdRef.current = null;
    };
  }, [id, selectInPersonDialogSigner]);

  const packetPanelId = `${useId()}-packet-panel`;
  const hasMeQuery = Boolean((orpc as { me?: { get?: { queryOptions?: () => unknown } } }).me?.get?.queryOptions);
  const meQuery = useQuery(
    hasMeQuery
      ? orpc.me.get.queryOptions()
      : { queryKey: ['me', 'get', 'noop'], queryFn: async () => null, enabled: false },
  );

  const hasOrgQuery = Boolean((orpc as { org?: { get?: { queryOptions?: () => unknown } } }).org?.get?.queryOptions);
  const orgQuery = useQuery(
    hasOrgQuery
      ? orpc.org.get.queryOptions()
      : { queryKey: ['org', 'get', 'noop'], queryFn: async () => null, enabled: false },
  );
  useModulesVersion();
  const activeModules = (() => {
    try {
      const mods = installedModules();
      return Array.isArray(mods) ? mods : [];
    } catch {
      return [];
    }
  })();
  const socialOn = activeModules.includes('social');
  const crmOn = activeModules.includes('crm');
  const hasFinance = activeModules.includes('finance');
  const hasCrm = activeModules.includes('crm');
  const reminderSettingsOrpc = (
    orpc as { sign?: { reminderSettings?: typeof orpc.sign.reminderSettings } } | undefined
  )?.sign?.reminderSettings;
  const reminderSettingsQuery = useQuery(
    reminderSettingsOrpc
      ? {
          ...reminderSettingsOrpc.get.queryOptions({ input: {} }),
          enabled: Boolean(slug),
          staleTime: 60_000,
          retry: false,
        }
      : {
          queryKey: ['sign', 'reminderSettings', 'get', 'detail-noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const zaloRemindEnabled = reminderSettingsQuery.data?.settings?.zaloRemindEnabled ?? true;
  const [extendExpiryOpen, setExtendExpiryOpen] = useState(false);
  const [zaloFocusState, setZaloFocusState] = useState<{
    mode: SignZaloHandoffMode;
    signerId: string | null;
    key: number;
  }>({ mode: 'invite', signerId: null, key: 0 });
  const focusZaloRemind = useCallback((signerId?: string) => {
    setZaloFocusState((prev) => ({ mode: 'remind', signerId: signerId ?? null, key: prev.key + 1 }));
  }, []);
  const canWriteSign = orgQuery.data
    ? orgQuery.data.role === 'owner' || orgQuery.data.role === 'admin' || orgQuery.data.role === 'member'
    : true;

  const detailQuery = useQuery({
    queryKey: ['sign', 'envelope', id],
    queryFn: () => signApi.getEnvelope(id),
    enabled: Boolean(id),
    refetchInterval: (query) => {
      const env = query.state.data?.envelope;
      if (!env) return false;
      const anyDocPending = Boolean(query.state.data?.documents?.some((d) => d.inspectStatus === 'pending'));
      if (env.inspectStatus === 'pending' || anyDocPending) return 3000;
      if (env.status === 'completed' && (env.sealStatus === null || env.sealStatus === 'pending')) return 3000;
      if (env.status === 'sent' || env.status === 'in_progress') return 8000;
      return false;
    },
  });

  const envelope = detailQuery.data?.envelope ?? null;
  const approvalQuery = useEnvelopeApprovalState(id, {
    enabled: Boolean(id) && Boolean(envelope),
  });
  const [pendingApprovalConfig, setPendingApprovalConfig] = useState<{
    approvalMode: SignApprovalMode;
    approvers: Array<{ userId: string; stepOrder: number }>;
  } | null>(null);
  const approvalStatus = approvalQuery.data?.approvalStatus ?? envelope?.approvalStatus ?? 'none';
  const savedApproverSteps =
    approvalQuery.data?.configuredApprovers ??
    envelope?.approvalSteps?.filter((s) => s.round === 0) ??
    [];
  const configuredApproversCount = pendingApprovalConfig
    ? pendingApprovalConfig.approvers.length
    : savedApproverSteps.length;
  const currentUserIdForApproval = meQuery.data?.userId ?? null;
  const headerHasSelfApprover = Boolean(
    currentUserIdForApproval &&
      (pendingApprovalConfig
        ? pendingApprovalConfig.approvers.some((a) => a.userId === currentUserIdForApproval)
        : savedApproverSteps.some((s) => s.approverUserId === currentUserIdForApproval)),
  );
  const approvalContentStale = Boolean(approvalQuery.data?.contentChangedSinceApproval);
  const documents = useMemo<readonly SignEnvelopeDocumentSummary[]>(() => {
    const rawDocs = detailQuery.data?.documents;
    if (rawDocs && rawDocs.length > 0) return rawDocs;
    if (!envelope) return [];
    return [
      {
        id: null,
        docIndex: 1,
        title: envelope.title,
        fileId: envelope.sourceFileId,
        sourceSha256: envelope.sourceSha256,
        inspectStatus: envelope.inspectStatus,
        inspectError: envelope.inspectError,
        pageCount: envelope.pageCount,
        pageDimensions: envelope.pageDimensions,
        detectedTags: envelope.detectedTags ?? [],
        sizeBytes: null,
        createdAt: envelope.createdAt,
        updatedAt: envelope.updatedAt,
      },
    ];
  }, [detailQuery.data?.documents, envelope]);
  const doc1Id = documents[0]?.id ?? null;
  const parentDiffEnvelopeQuery = useQuery({
    queryKey: ['sign', 'envelope', 'parent-diff', diffParentId],
    queryFn: () => signApi.getEnvelope(diffParentId!),
    enabled: Boolean(diffParentId),
  });
  const diffEnvelopes = useMemo(() => {
    const items: Array<{ id: string; title: string; sourceFileId: string | null }> = [];
    const parentEnv = parentDiffEnvelopeQuery.data?.envelope;
    if (parentEnv) {
      items.push({ id: parentEnv.id, title: parentEnv.title, sourceFileId: parentEnv.sourceFileId });
    }
    if (envelope) {
      items.push({ id: envelope.id, title: envelope.title, sourceFileId: envelope.sourceFileId });
    }
    return items;
  }, [parentDiffEnvelopeQuery.data?.envelope, envelope]);
  const signers = useMemo(() => detailQuery.data?.signers ?? [], [detailQuery.data?.signers]);
  const assignableSigners = useMemo(() => signers.filter((s) => s.signerRole !== 'cc'), [signers]);
  const signingSigners = useMemo(() => signers.filter((s) => s.signerRole === 'signer'), [signers]);
  const currentLocationSearch = typeof window !== 'undefined' ? window.location.search : '';
  const installmentHandoff = useMemo(
    () => parseInstallmentHandoffSearch(currentLocationSearch),
    [currentLocationSearch],
  );
  const installmentFallbackTotal = useMemo(
    () => extractSignedPricingTable(detailQuery.data?.fields)?.grandTotal ?? null,
    [detailQuery.data?.fields],
  );
  const primaryInstallmentBuyer = assignableSigners[0] ?? null;
  const isDraft = envelope?.status === 'draft';
  const dryRunRoles = useMemo<readonly DryRunRoleInput[]>(
    () =>
      dryRunOpen
        ? signers.map((s) => ({
            id: s.id,
            signerRole: s.signerRole,
            roleLabel: s.roleLabel,
            name: s.name,
            routingOrder: s.routingOrder,
            deliveryMode: s.deliveryMode,
            requireEmailOtp: s.requireEmailOtp,
            hasPasscode: s.hasPasscode,
            passcodeHint: s.passcodeHint,
            email: s.email,
            phone: s.phone,
          }))
        : [],
    [dryRunOpen, signers],
  );
  const dryRunFields = useMemo<readonly DryRunFieldInput[]>(() => {
    if (!dryRunOpen) return [];
    if (isDraft) {
      return draftFields.map((df) => ({
        id: df.localId,
        signerId: df.signerId,
        documentId: df.documentId ?? null,
        docIndex: df.docIndex,
        fieldKey: df.fieldKey ?? null,
        fieldType: df.fieldType,
        pageNumber: df.pageNumber,
        xNorm: df.xNorm,
        yNorm: df.yNorm,
        label: df.label,
        required: df.required,
        options: df.options,
        condition: df.condition ?? null,
        formula: df.formula ?? null,
        valueText: df.fieldType === 'text' ? (df.prefillValue ?? null) : null,
      }));
    }
    return (detailQuery.data?.fields ?? []).map((sf) => ({
      id: sf.id,
      signerId: sf.signerId,
      documentId: sf.documentId ?? null,
      fieldKey: sf.fieldKey ?? null,
      fieldType: sf.fieldType,
      pageNumber: sf.pageNumber,
      xNorm: sf.xNorm,
      yNorm: sf.yNorm,
      label: sf.label,
      required: sf.required,
      options: sf.options,
      condition: sf.condition ?? null,
      formula: sf.formula ?? null,
      valueText: sf.valueText,
      valueChecked: sf.valueChecked,
      hasAttachment: Boolean(sf.attachmentFileId),
      attachmentFilename: sf.attachmentFilename ?? null,
    }));
  }, [dryRunOpen, isDraft, draftFields, detailQuery.data?.fields]);
  const dryRunDocuments = useMemo<readonly DryRunDocumentInput[]>(
    () =>
      dryRunOpen
        ? documents.map((doc) => ({
            id: doc.id,
            docIndex: doc.docIndex,
            title: doc.title,
            pageCount: doc.pageCount,
          }))
        : [],
    [dryRunOpen, documents],
  );
  const dryRunDeposit = useMemo<DryRunDepositInput | null>(() => {
    const dep = detailQuery.data?.deposit;
    if (!dryRunOpen || !dep) return null;
    return {
      amountMode: dep.amountMode,
      amount: dep.amount,
      formulaFieldKey: dep.formulaFieldKey,
      depositPercent: dep.depositPercent,
      memoToken: dep.memoToken,
      dueDays: dep.dueDays,
    };
  }, [dryRunOpen, detailQuery.data?.deposit]);
  const hasUploadedAttachments = Boolean(detailQuery.data?.fields.some((fItem) => Boolean(fItem.attachmentFileId)));
  const kycGateQuery = useQuery({
    queryKey: ['sign', 'kyc', id],
    queryFn: () => signApi.listKycChecks(id),
    enabled: Boolean(id) && Boolean(envelope) && !isDraft && hasUploadedAttachments,
  });
  const showKycSection = Boolean(
    !isDraft &&
      hasUploadedAttachments &&
      !kycGateQuery.isPending &&
      (Boolean(kycGateQuery.error) || (kycGateQuery.data?.items.length ?? 0) > 0),
  );
  const roleHere = meQuery.data?.orgs.find((o) => o.slug === slug)?.role ?? orgQuery.data?.role;
  const locale = useLocale();
  const [envelopeIntakeCheckState, setEnvelopeIntakeCheckState] = useState<{
    envelopeId: string;
    result: SignIntakeCheckResult | null;
    error: string | null;
  }>({ envelopeId: '', result: null, error: null });
  const envelopeIntakeCheckMutation = useMutation({
    mutationFn: (vars: { envelopeId: string; language: 'vi' | 'en' }) => signApi.checkIntake(vars),
    onSuccess: (result, vars) => {
      setEnvelopeIntakeCheckState({ envelopeId: vars.envelopeId, result, error: null });
    },
    onError: (err, vars) => {
      setEnvelopeIntakeCheckState({ envelopeId: vars.envelopeId, result: null, error: errorMessage(err) });
    },
  });
  const currentUserId = meQuery.data?.userId ?? null;
  const noticeOrg =
    meQuery.data?.orgs.find((o) => o.slug === slug)?.orgId ??
    (orgQuery.data?.slug === slug ? orgQuery.data.orgId : null);
  const noticeScopeKey = `${noticeOrg ?? ''}\0${currentUserId ?? ''}\0${id}`;
  const detailDocxNoticeReqRef = useRef(0);
  const detailDocxRetryCountRef = useRef(0);
  const [detailDocxVerifyEpoch, setDetailDocxVerifyEpoch] = useState(0);
  const [docxWarningsState, setDocxWarningsState] = useState<{
    key: string;
    scope: CreatedDocxWarningScope | null;
    warnings: readonly SignDocxToPdfWarning[];
  }>(() => ({
    key: '',
    scope: null,
    warnings: [],
  }));
  const docxWarnings =
    docxWarningsState.key === noticeScopeKey &&
    docxWarningsState.scope !== null &&
    (!noticeOrg || docxWarningsState.scope.org === noticeOrg) &&
    (!currentUserId || docxWarningsState.scope.userId === currentUserId)
      ? docxWarningsState.warnings
      : [];
  const canManageLinks = meQuery.data
    ? canManageEnvelopeLinks({
        role: roleHere,
        userId: currentUserId,
        createdBy: envelope?.createdBy,
      })
    : orgQuery.data
      ? orgQuery.data.role === 'owner' || orgQuery.data.role === 'admin'
      : false;
  const canVoid = meQuery.data
    ? canVoidEnvelope({
        role: roleHere,
        userId: currentUserId,
        createdBy: envelope?.createdBy,
      })
    : orgQuery.data
      ? orgQuery.data.role === 'owner' || orgQuery.data.role === 'admin'
      : false;
  // The draft of a meeting-minutes envelope is read by every reader of the meeting but changed and sent only by its creator, an owner or an admin (#4530); the server refuses the others with 403.
  const canChangeDraft = envelope?.sourceKind !== 'meeting_minutes' || canManageLinks;
  const isApprovalLocked = isDraft && (approvalStatus === 'pending' || approvalStatus === 'approved');
  const canEditDraft = canEditDraftEnvelope({
    isDraft,
    canChangeDraft,
    isApprovalLocked,
    role: roleHere,
  });
  // Reminding the signers and starting an in-person session follow the same rule on a meeting-minutes envelope (#4530).
  const canRemind =
    canChangeDraft &&
    (meQuery.data ? Boolean(roleHere && roleHere !== 'viewer') : orgQuery.data ? canWriteSign : false);
  const canCorrectRecipients = Boolean(
    envelope &&
      (envelope.status === 'sent' || envelope.status === 'in_progress') &&
      meQuery.data &&
      (roleHere === 'owner' || roleHere === 'admin' || (currentUserId !== null && envelope.createdBy === currentUserId)),
  );
  const eligibleEmailSigners = useMemo(() => getEligibleEmailRemindSigners(signers), [signers]);
  const hasStalledSigner = useMemo(
    () =>
      Boolean(
        envelope &&
          signers.some((s) =>
            isSignerStalledAfterReminders(s, {
              status: envelope.status,
              autoRemindCadenceEnabled: envelope.autoRemindCadenceEnabled,
              reminderMaxCount: envelope.reminderMaxCount,
            }),
          ),
      ),
    [envelope, signers],
  );
  const canEditCadence = Boolean(
    envelope &&
      canChangeDraft &&
      canEditEnvelopeCadence({
        role: roleHere,
        currentUserId,
        createdBy: envelope.createdBy,
        status: envelope.status,
      }),
  );
  const canExtendExpiry = Boolean(
    envelope &&
      canChangeDraft &&
      canExtendEnvelopeExpiry({
        role: roleHere,
        currentUserId,
        createdBy: envelope.createdBy,
        status: envelope.status,
        expiresAt: envelope.expiresAt,
      }),
  );
  const canRemindViaZalo = Boolean(
    envelope &&
      socialOn &&
      canManageLinks &&
      zaloRemindEnabled &&
      !isConfidentialSignSourceKind(envelope.sourceKind) &&
      (envelope.status === 'sent' || envelope.status === 'in_progress') &&
      canOfferSignZaloHandoff({
        sourceKind: envelope.sourceKind,
        status: envelope.status,
        sealStatus: envelope.sealStatus,
        expiresAt: envelope.expiresAt,
        signers,
        canManageLinks,
        socialInstalled: socialOn,
        zaloRemindEnabled,
      }),
  );
  const hasWriterRole = meQuery.data
    ? Boolean(roleHere && roleHere !== 'viewer')
    : orgQuery.data
      ? canWriteSign
      : false;
  const isEnvelopeExpired = Boolean(
    envelope?.expiresAt &&
      Number.isFinite(Date.parse(envelope.expiresAt)) &&
      Date.parse(envelope.expiresAt) <= Date.now(),
  );
  const eligibleZaloReminderSigners = useMemo(
    () => getEligibleSignZaloSigners(signers).filter((s) => !(s.userId && s.userId !== currentUserId)),
    [signers, currentUserId],
  );
  const canCopyZaloReminder = Boolean(
    envelope &&
      canManageLinks &&
      !isEnvelopeExpired &&
      !isConfidentialSignSourceKind(envelope.sourceKind) &&
      (envelope.status === 'sent' || envelope.status === 'in_progress') &&
      eligibleZaloReminderSigners.length > 0,
  );
  const canDuplicateEnvelope = Boolean(
    envelope && hasWriterRole && !isConfidentialSignSourceKind(envelope.sourceKind),
  );
  const canCloneForCounterparty = Boolean(
    canDuplicateEnvelope &&
      envelope &&
      (envelope.status === 'sent' || envelope.status === 'in_progress' || envelope.status === 'completed'),
  );
  const canSaveAsTemplate = Boolean(
    envelope &&
      isSaveAsTemplateEligible({ status: envelope.status, sourceKind: envelope.sourceKind, canWrite: hasWriterRole }),
  );
  const canSaveAsReusableTemplate = Boolean(
    envelope &&
      isSaveAsReusableTemplateEligible({
        status: envelope.status,
        sourceKind: envelope.sourceKind,
        canWrite: hasWriterRole,
      }),
  );

  const signerDirectoryQuery = useQuery({
    queryKey: ['sign', 'signer-directory', slug],
    queryFn: () => signApi.listSignerDirectory({ limit: 30 }),
    enabled: Boolean(slug && hasWriterRole && ((isDraft && canEditDraft) || cloneDialogOpen)),
    staleTime: 0,
  });

  const hasCrmContactsOrpc = Boolean(
    (orpc as { crm?: { contacts?: { list?: { queryOptions?: (args: unknown) => unknown } } } }).crm?.contacts?.list
      ?.queryOptions,
  );
  const crmContactsForDirectoryQuery = useQuery(
    hasCrmContactsOrpc
      ? {
          ...orpc.crm.contacts.list.queryOptions({ input: { limit: 30 } }),
          enabled: Boolean(slug && crmOn && hasWriterRole && ((isDraft && canEditDraft) || cloneDialogOpen)),
          staleTime: 60_000,
        }
      : {
          queryKey: ['sign', 'signer-directory', 'crm-noop', slug],
          queryFn: async () => ({ items: [] as SignerCrmContactLike[] }),
          enabled: false,
        },
  );
  const directoryOptions = useMemo(
    () =>
      hasWriterRole
        ? mergeSignerDirectoryOptions(
            signerDirectoryQuery.data?.items ?? [],
            (crmContactsForDirectoryQuery.data?.items ?? []) as readonly SignerCrmContactLike[],
            orgQuery.data?.slug === slug ? (orgQuery.data.members ?? []) : [],
          )
        : [],
    [hasWriterRole, slug, signerDirectoryQuery.data, crmContactsForDirectoryQuery.data, orgQuery.data],
  );

  const duplicateEnvelopeMutation = useMutation({
    mutationFn: (opts?: { envelopeId?: string; title?: string } | void) =>
      signApi.duplicateEnvelope({
        envelopeId: opts?.envelopeId ?? id,
        ...(opts?.title ? { title: opts.title } : {}),
      }),
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      await queryClient.invalidateQueries({ queryKey: ['sign', 'signer-directory'] });
      toast(t('actions.duplicatedToast'));
      if (slug) {
        void navigate({
          to: '/$slug/sign/envelopes/$id',
          params: { slug, id: res.envelopeId },
        });
      }
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  useEffect(() => {
    fieldsEditRevRef.current = 0;
    metaEditRevRef.current = 0;
    metaBaseVersionRef.current = null;
    pendingActiveSignerIdRef.current = null;
    setFieldHistory(createFieldHistory([]));
    setFieldsDirty(false);
    setDirtyMetaFields(new Set());
    setSelectedFieldId(null);
    setDismissedProposalIds([]);
    setAiAnalysisOverride(null);
    setActiveDocKey('doc-1');
    setDetectedPages(null);
    setPageNumber(1);
    setMintedLinks([]);
    setQrModalTarget(null);
    setInPersonQrOpen(false);
    setCloneDialogOpen(false);
    setExtendExpiryOpen(false);
    setSmartRemindOpen(false);
    setZaloFocusState({ mode: 'invite', signerId: null, key: 0 });
    setPendingApprovalConfig(null);
    detailDocxRetryCountRef.current = 0;
  }, [slug, id]);

  useEffect(() => {
    const reqId = (detailDocxNoticeReqRef.current += 1);
    setDocxWarningsState({
      key: noticeScopeKey,
      scope: null,
      warnings: [],
    });
    if (!id || !slug || !hasLocalDocxNoticeCandidate(id, slug)) {
      detailDocxRetryCountRef.current = 0;
      return;
    }
    let cancelled = false;
    let verifying = true;
    let activeVerifiedScopeKey: string | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRetry = () => {
      if (cancelled || detailDocxNoticeReqRef.current !== reqId) return;
      const attempt = detailDocxRetryCountRef.current;
      if (attempt >= 4) return;
      const delays = [1500, 3000, 6000, 10000] as const;
      detailDocxRetryCountRef.current = attempt + 1;
      retryTimer = setTimeout(() => {
        if (!cancelled && detailDocxNoticeReqRef.current === reqId) {
          setDetailDocxVerifyEpoch((v) => v + 1);
        }
      }, delays[attempt] ?? 10000);
    };
    const triggerReverify = () => {
      if (!cancelled && detailDocxNoticeReqRef.current === reqId) {
        setDetailDocxVerifyEpoch((v) => v + 1);
      }
    };
    const handleOnline = () => {
      if (cancelled || detailDocxNoticeReqRef.current !== reqId) return;
      detailDocxRetryCountRef.current = 0;
      triggerReverify();
    };
    const handleFocus = () => {
      if (cancelled || verifying || detailDocxNoticeReqRef.current !== reqId) return;
      void readVerifiedSession()
        .then(({ sessionId: liveSessionId }) => {
          if (cancelled || detailDocxNoticeReqRef.current !== reqId) return;
          if (liveSessionId && activeVerifiedScopeKey === liveSessionId) {
            return;
          }
          activeVerifiedScopeKey = null;
          detailDocxRetryCountRef.current = 0;
          setDocxWarningsState({ key: noticeScopeKey, scope: null, warnings: [] });
          triggerReverify();
        })
        .catch(() => {
          if (!cancelled && detailDocxNoticeReqRef.current === reqId) {
            activeVerifiedScopeKey = null;
            detailDocxRetryCountRef.current = 0;
            setDocxWarningsState({ key: noticeScopeKey, scope: null, warnings: [] });
            triggerReverify();
          }
        });
    };
    const unsubscribeAuth = subscribeSignAuthStateChange((event) => {
      if (cancelled) return;
      if (event === 'SIGNED_OUT') {
        clearAllCreatedDocxWarnings();
        // A handoff note typed on this browser must not survive into the next member's session (#8381).
        clearCompletionKitDrafts();
      }
      activeVerifiedScopeKey = null;
      detailDocxRetryCountRef.current = 0;
      setDocxWarningsState({ key: noticeScopeKey, scope: null, warnings: [] });
      triggerReverify();
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('focus', handleFocus);
    }

    void resolveDetailDocxWarnings({
      envelopeId: id,
      slug,
      noticeOrg,
      currentUserId,
      resolveCurrentSessionId: async () => {
        const verified = await readVerifiedSession();
        activeVerifiedScopeKey = verified.sessionId;
        return verified.sessionId;
      },
      resolveUserScope: (expectedSessionId) => fetchUserScopeForSession(slug, expectedSessionId),
      isStillValid: () => !cancelled && detailDocxNoticeReqRef.current === reqId,
    })
      .then((result) => {
        verifying = false;
        if (cancelled || detailDocxNoticeReqRef.current !== reqId) {
          return;
        }
        if (result.status === 'retryable_error') {
          activeVerifiedScopeKey = null;
          scheduleRetry();
          return;
        }
        detailDocxRetryCountRef.current = 0;
        if (result.status === 'none') {
          return;
        }
        if (currentUserId && result.userId !== currentUserId) {
          activeVerifiedScopeKey = null;
          void queryClient.invalidateQueries({ queryKey: orpc.me.get.queryKey() });
          setDocxWarningsState({ key: noticeScopeKey, scope: null, warnings: [] });
          return;
        }
        setDocxWarningsState({
          key: noticeScopeKey,
          scope: { org: result.org, userId: result.userId },
          warnings: result.warnings,
        });
      })
      .catch(() => {
        verifying = false;
        activeVerifiedScopeKey = null;
      });
    return () => {
      cancelled = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      unsubscribeAuth();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('focus', handleFocus);
      }
    };
  }, [id, slug, noticeOrg, currentUserId, noticeScopeKey, detailDocxVerifyEpoch]);

  useEffect(() => {
    if (!detailQuery.data || fieldsDirty) return;
    setFieldHistory(createFieldHistory(toDraftPlacements(detailQuery.data.fields)));
  }, [detailQuery.data, fieldsDirty]);

  useEffect(() => {
    if (!detailQuery.data) return;
    const env = detailQuery.data.envelope;
    if (!dirtyMetaFields.has('title')) setTitleInput(env.title);
    if (!dirtyMetaFields.has('subject')) setSubjectInput(env.subject ?? '');
    if (!dirtyMetaFields.has('message')) setMessageInput(env.message ?? '');
    if (!dirtyMetaFields.has('expiresAt')) setExpiresAtInput(toDatetimeLocalValue(env.expiresAt));
    if (!dirtyMetaFields.has('autoRemindBeforeExpiry')) setAutoRemindInput(env.autoRemindBeforeExpiry ?? true);
    if (dirtyMetaFields.size === 0) {
      metaBaseVersionRef.current = env.version;
    }
  }, [detailQuery.data, dirtyMetaFields]);

  useEffect(() => {
    const pendingId = pendingActiveSignerIdRef.current;
    if (pendingId) {
      if (assignableSigners.some((s) => s.id === pendingId)) {
        pendingActiveSignerIdRef.current = null;
        setActiveSignerId(pendingId);
      }
      return;
    }
    if (assignableSigners.length === 0) {
      setActiveSignerId(null);
      return;
    }
    if (!activeSignerId || !assignableSigners.some((s) => s.id === activeSignerId)) {
      setActiveSignerId(assignableSigners[0]!.id);
    }
  }, [assignableSigners, activeSignerId]);

  const activeDoc = useMemo(
    () => documents.find((d) => (d.id ?? 'doc-1') === activeDocKey) ?? documents[0] ?? null,
    [documents, activeDocKey],
  );
  const activeDocId = activeDoc?.id ?? null;
  const resolvedActiveDocKey = activeDoc ? (activeDoc.id ?? 'doc-1') : 'doc-1';
  const isViewingSealedUnified = Boolean(envelope?.sealedFileId);
  const pdfFileId = envelope?.sealedFileId ?? activeDoc?.fileId ?? envelope?.sourceFileId ?? null;
  const pdfQuery = useQuery({
    queryKey: ['sign', 'pdf', pdfFileId],
    queryFn: () => downloadSignPdfBytes(pdfFileId!),
    enabled: Boolean(pdfFileId),
    staleTime: 5 * 60_000,
  });
  const primarySource = envelope
    ? resolvePrimaryEnvelopeSource(envelope, documents, activeDoc, pdfQuery.data ?? null)
    : null;
  const coverSheetEnvelope = useMemo(
    () =>
      envelope
        ? { ...envelope, sourceSha256: primarySource?.sourceSha256 ?? envelope.sourceSha256 }
        : null,
    [envelope, primarySource?.sourceSha256],
  );
  const counterpartyHistoryEnvelope = useMemo(
    () =>
      envelope
        ? {
            id: envelope.id,
            title: envelope.title,
            sourceKind: envelope.sourceKind,
            signers,
          }
        : null,
    [envelope, signers],
  );
  const currentOrgMemberEmails = useMemo(() => {
    const emails: string[] = [];
    for (const member of orgQuery.data?.members ?? []) {
      if (member.email) emails.push(member.email);
    }
    if (orgQuery.data?.contactEmail) emails.push(orgQuery.data.contactEmail);
    if (meQuery.data?.email) emails.push(meQuery.data.email);
    return emails;
  }, [orgQuery.data?.members, orgQuery.data?.contactEmail, meQuery.data?.email]);

  const aiQuery = useQuery({
    queryKey: ['sign', 'ai', id],
    queryFn: () => signApi.getAiAnalysis(id),
    enabled: Boolean(id),
  });

  const eventsQuery = useQuery({
    queryKey: ['sign', 'events', id, envelope?.version ?? 0],
    queryFn: () => signApi.getEnvelopeEvents(id),
    enabled: Boolean(id) && envelope !== null && envelope.status !== 'draft',
  });

  const verifyQuery = useQuery({
    queryKey: ['sign', 'verify', id, envelope?.version ?? 0, envelope?.sealStatus ?? 'none'],
    queryFn: () => signApi.verifyEnvelope(id),
    enabled: Boolean(id) && envelope !== null && envelope.status !== 'draft',
  });

  const isCompletedAndSealed = envelope?.status === 'completed' && envelope?.sealStatus === 'sealed';

  const caSettingsQuery = useQuery({
    queryKey: ['sign', 'ca-settings'],
    queryFn: () => signApi.getCaSettings(),
    enabled: Boolean(isCompletedAndSealed),
  });

  const memberCaSettingsQuery = useQuery({
    queryKey: ['sign', 'member-ca-settings'],
    queryFn: () => signApi.getMemberCaSettings(),
    enabled: Boolean(isCompletedAndSealed),
  });

  const caRequestsQuery = useQuery({
    queryKey: ['sign', 'ca-requests', id],
    queryFn: () => signApi.listCaRequests(id),
    enabled: Boolean(id) && Boolean(isCompletedAndSealed),
    refetchInterval: (query) => {
      const hasPending = query.state.data?.items.some(
        (r) => r.status === 'pending' || (r.status === 'signed' && !r.padesFileId),
      );
      return hasPending ? 3000 : false;
    },
  });

  const activeCaConnection = useMemo(() => {
    const conns = caSettingsQuery.data?.connections.filter((c) => c.status === 'active') ?? [];
    return conns.find((c) => c.provider !== 'sandbox') ?? conns[0] ?? null;
  }, [caSettingsQuery.data]);

  const activeMemberCaConnection = useMemo(() => {
    const conns = memberCaSettingsQuery.data?.connections.filter((c) => c.status === 'active') ?? [];
    return conns.find((c) => c.provider !== 'sandbox') ?? conns[0] ?? null;
  }, [memberCaSettingsQuery.data]);

  const caRequestItems = caRequestsQuery.data?.items ?? [];
  const { latestOrgCaRequest, latestMemberCaRequest } = selectLatestDualCaRequests(caRequestItems, {
    activeMemberCaConnectionId: activeMemberCaConnection?.id,
  });
  const signedCaRequests = caRequestItems.filter(
    (r) => r.status === 'signed' && Boolean(r.padesFileId),
  );
  const latestActiveMemberCaRequest =
    caRequestItems.find((r) => r.memberCaConnectionId != null && r.memberCaConnectionId === activeMemberCaConnection?.id) ??
    null;
  const latestActiveOrgCaRequest =
    caRequestItems.find((r) => r.caConnectionId != null && r.caConnectionId === activeCaConnection?.id) ??
    null;
  const canInitiateCa = canManageSignCa(orgQuery.data?.role) && activeCaConnection !== null;
  const canInitiateMemberCa =
    Boolean(orgQuery.data?.role && orgQuery.data.role !== 'viewer') && activeMemberCaConnection !== null;

  const initiateCaMutation = useMutation({
    mutationFn: (input: { caScope: 'org'; caConnectionId: string } | { caScope: 'member'; memberCaConnectionId: string }) =>
      signApi.initiateCaRequest({ envelopeId: id, ...input }),
    onSuccess: async () => {
      toast(t('ca.initiatingToast'));
      await queryClient.invalidateQueries({ queryKey: ['sign', 'ca-requests', id] });
      await invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const invalidateAll = async () => {
    await queryClient.invalidateQueries({ queryKey: ['sign', 'envelope', id] });
    await queryClient.invalidateQueries({ queryKey: ['sign', 'envelope-approval', id] });
    const approvalListKey = (
      orpc as { sign?: { envelope?: { approval?: { list?: { key?: (args: { input: { envelopeId: string } }) => readonly unknown[] } } } } }
    ).sign?.envelope?.approval?.list?.key?.({ input: { envelopeId: id } });
    if (approvalListKey) {
      await queryClient.invalidateQueries({ queryKey: approvalListKey });
    }
    await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
    await queryClient.invalidateQueries({ queryKey: ['sign', 'signer-directory'] });
    await queryClient.invalidateQueries({ queryKey: ['sign', 'events', id] });
    await queryClient.invalidateQueries({ queryKey: ['sign', 'verify', id] });
    await queryClient.invalidateQueries({ queryKey: ['today'] });
    await queryClient.invalidateQueries({ queryKey: orpc.today.list.queryKey() });
  };

  const syncMetaBaseVersion = (nextVersion: number) => {
    if (metaBaseVersionRef.current !== null) {
      metaBaseVersionRef.current = nextVersion;
    }
  };

  const saveFieldsMutation = useMutation({
    mutationFn: async (fieldsToSave: readonly DraftFieldPlacement[]) => {
      const revision = fieldsEditRevRef.current;
      const result = await signApi.setFields(
        id,
        fieldsToSave.map((fItem) => ({
          ...(fItem.documentId ? { documentId: fItem.documentId } : {}),
          signerId: fItem.signerId,
          fieldType: fItem.fieldType,
          pageNumber: fItem.pageNumber,
          xNorm: fItem.xNorm,
          yNorm: fItem.yNorm,
          wNorm: fItem.wNorm,
          hNorm: fItem.hNorm,
          ...(fItem.label?.trim() ? { label: fItem.label.trim() } : {}),
          required: fItem.required,
          proposedByAi: fItem.proposedByAi,
          ...(fItem.fontSizePt ? { fontSizePt: fItem.fontSizePt } : {}),
          ...(isChoiceFieldType(fItem.fieldType)
            ? { options: normalizeChoiceOptions(Array.isArray(fItem.options) ? fItem.options : null) }
            : isPricingTableFieldType(fItem.fieldType)
              ? {
                  options:
                    fItem.options && !Array.isArray(fItem.options)
                      ? fItem.options
                      : createDefaultPricingTableConfig(),
                }
              : {}),
          ...(fItem.fieldKey?.trim() ? { fieldKey: fItem.fieldKey.trim() } : {}),
          ...(fItem.condition ? { condition: fItem.condition } : { condition: null }),
          ...(fItem.fieldType === 'formula'
            ? { formula: fItem.formula ?? { expression: '', decimals: 0, currency: 'VND' } }
            : { formula: null }),
          ...(fItem.fieldType === 'text' && fItem.validation
            ? { validation: fItem.validation }
            : { validation: null }),
          ...(fItem.fieldType === 'text'
            ? { prefillValue: normalizeFieldPrefillValue(fItem.prefillValue) }
            : {}),
        })),
      );
      return { result, revision };
    },
    onSuccess: async ({ result, revision }) => {
      syncMetaBaseVersion(result.version);
      toast(t('actions.fieldsSavedToast'));
      await invalidateAll();
      if (fieldsEditRevRef.current === revision) {
        setFieldsDirty(false);
      }
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const markMetaFieldDirty = (
    field: 'title' | 'subject' | 'message' | 'expiresAt' | 'autoRemindBeforeExpiry',
  ) => {
    metaEditRevRef.current += 1;
    setDirtyMetaFields((prev) => {
      if (prev.size === 0 && envelope) {
        metaBaseVersionRef.current = envelope.version;
      }
      if (prev.has(field)) return prev;
      const next = new Set(prev);
      next.add(field);
      return next;
    });
  };

  const buildMetadataPayload = (fallbackTitle: string) => ({
    ...(dirtyMetaFields.has('title') ? { title: titleInput.trim() || fallbackTitle } : {}),
    ...(dirtyMetaFields.has('subject') ? { subject: subjectInput.trim() || null } : {}),
    ...(dirtyMetaFields.has('message') ? { message: messageInput.trim() || null } : {}),
    ...(dirtyMetaFields.has('expiresAt') ? { expiresAt: fromDatetimeLocalValue(expiresAtInput) } : {}),
    ...(dirtyMetaFields.has('autoRemindBeforeExpiry') ? { autoRemindBeforeExpiry: autoRemindInput } : {}),
  });

  const prepPagesMutation = useMutation({
    mutationFn: async (vars: {
      pages: Array<{ sourcePage: number; rotateDeg: 0 | 90 | 180 | 270 }>;
      confirmDropAffectedFields: boolean;
    }) =>
      signApi.prepEnvelopePages({
        envelopeId: id,
        ...(activeDocId ? { documentId: activeDocId } : {}),
        pages: vars.pages,
        confirmDropAffectedFields: vars.confirmDropAffectedFields,
      }),
    onSuccess: (result) => {
      setPageNumber((prev) => Math.max(1, Math.min(prev, result.pageCount)));
      setDetectedPages(result.pageCount);
      setFieldsDirty(false);
      setAiAnalysisOverride(null);
      void queryClient.invalidateQueries({ queryKey: ['sign', 'envelope', id] });
      void queryClient.invalidateQueries({ queryKey: ['sign', 'ai', id] });
      toast(t('prepareStudio.pagePrep.appliedToast'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const updateMetaMutation = useMutation({
    mutationFn: async (input: {
      routingMode?: SignRoutingMode;
      allowDelegation?: boolean;
      title?: string;
      subject?: string | null;
      message?: string | null;
      expiresAt?: string | null;
      autoRemindBeforeExpiry?: boolean;
    }) => {
      const metaRevision = metaEditRevRef.current;
      const hasTextMeta =
        'title' in input ||
        'subject' in input ||
        'message' in input ||
        'expiresAt' in input ||
        'autoRemindBeforeExpiry' in input;
      const expectedVersion = hasTextMeta
        ? (metaBaseVersionRef.current ?? envelope?.version)
        : envelope?.version;
      const result = await signApi.updateEnvelope({
        envelopeId: id,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...input,
      });
      return { result, metaRevision, hasTextMeta };
    },
    onSuccess: async ({ result, metaRevision, hasTextMeta }) => {
      syncMetaBaseVersion(result.version);
      toast(t('draftSavedToast'));
      if (hasTextMeta && metaEditRevRef.current === metaRevision) {
        metaBaseVersionRef.current = result.version;
        setDirtyMetaFields(new Set());
      }
      await invalidateAll();
    },
    onError: async (err) => {
      toast(errorMessage(err), 'error');
      const fresh = await detailQuery.refetch();
      if (fresh.data) {
        metaBaseVersionRef.current = fresh.data.envelope.version;
      }
    },
  });

  const acknowledgeDeclineMutation = useMutation({
    mutationFn: () => signApi.acknowledgeDecline(id),
    onSuccess: async () => {
      toast(t('actions.declineAcknowledgedToast'));
      await invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const saveCadenceMutation = useMutation({
    mutationFn: async (input: {
      autoRemindCadenceEnabled: boolean;
      reminderFirstDays: number;
      reminderRepeatDays: number;
      reminderMaxCount: number;
      reminderCustomNote: string | null;
    }) =>
      signApi.setEnvelopeReminderSchedule({
        envelopeId: id,
        ...input,
        ...(envelope?.version !== undefined ? { expectedVersion: envelope.version } : {}),
      }),
    onSuccess: async (res) => {
      syncMetaBaseVersion(res.version);
      toast(t('reminders.envelope.savedToast'));
      await invalidateAll();
    },
    onError: async (err) => {
      toast(errorMessage(err), 'error');
      const fresh = await detailQuery.refetch();
      if (fresh.data) {
        metaBaseVersionRef.current = fresh.data.envelope.version;
      }
    },
  });

  const smartRemindMutation = useMutation({
    mutationFn: (input: { signerId?: string | undefined; subject: string | null; message: string | null }) =>
      signApi.remindEnvelope(id, input.signerId, {
        subject: input.subject,
        message: input.message,
      }),
    onSuccess: async (res) => {
      toast(t('reminders.smartRemind.sentToast', { count: res.remindedSignerIds.length }));
      setSmartRemindOpen(false);
      await invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const extendExpiryMutation = useMutation({
    mutationFn: async (input: Omit<SignEnvelopeExtendExpiryInput, 'envelopeId' | 'idempotencyKey'>) =>
      signApi.extendEnvelopeExpiry({
        envelopeId: id,
        ...input,
      }),
    onSuccess: async (res) => {
      syncMetaBaseVersion(res.version);
      setExtendExpiryOpen(false);
      toast(
        res.expiresAt === null
          ? t('reminders.extendExpiry.clearedToast')
          : t('reminders.extendExpiry.savedToast'),
      );
      await invalidateAll();
    },
    onError: async (err) => {
      toast(errorMessage(err), 'error');
      const fresh = await detailQuery.refetch();
      if (fresh.data) {
        metaBaseVersionRef.current = fresh.data.envelope.version;
      }
    },
  });

  const analyzeMutation = useMutation({
    mutationFn: async () => {
      const resolved = envelope
        ? resolvePrimaryEnvelopeSource(envelope, documents, activeDoc, pdfQuery.data ?? null)
        : null;
      const doc1FileId = resolved?.sourceFileId ?? null;
      const rawPdf =
        resolved?.reusableDoc1Bytes ??
        (doc1FileId
          ? await downloadSignPdfBytes(doc1FileId)
          : null);
      let pages: Array<{ page: number; text: string }> | undefined;
      if (rawPdf) {
        try {
          const extracted = await extractPdfPagesText(rawPdf);
          if (extracted.length > 0) pages = extracted;
        } catch {
          // Fall back cleanly if client PDF text extraction fails on a malformed file.
        }
      }
      return signApi.analyzeAi(id, pages, resolved?.sourceSha256);
    },
    onSuccess: (res) => {
      if (res) {
        setAiAnalysisOverride(res);
        setDismissedProposalIds([]);
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
      if (typeof err === 'object' && err !== null && 'status' in err && (err as { status?: unknown }).status === 409) {
        void detailQuery.refetch();
      }
    },
  });

  const suggestLogicMutation = useMutation({
    mutationFn: async () => {
      if (fieldsDirty) {
        await saveFieldsMutation.mutateAsync(draftFields);
      }
      return signApi.suggestAiLogic(id);
    },
    onSuccess: (res) => {
      setVyLogicResult(res);
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const saveUnsavedDraftChanges = async () => {
    if (metaDirty) {
      await updateMetaMutation.mutateAsync(buildMetadataPayload(envelope?.title ?? ''));
    }
    if (fieldsDirty) {
      await saveFieldsMutation.mutateAsync(draftFields);
    }
  };

  const saveReusableTemplateMutation = useMutation({
    mutationFn: async () => {
      if (isDraft) {
        await saveUnsavedDraftChanges();
      }
      return signApi.createTemplateFromEnvelope({
        envelopeId: id,
        roleLabelStyle: locale.startsWith('en') ? 'signer_en' : 'party_vi',
      });
    },
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
      toast(t('saveAsTemplate.oneClickSavedToast'), 'success', {
        action: {
          label: t('saveAsTemplate.openTemplateAction'),
          run: () => {
            if (slug) {
              void navigate({
                to: '/$slug/sign/templates',
                params: { slug },
                search: { template: res.templateId },
              });
            }
          },
        },
      });
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const sendMutation = useMutation({
    mutationFn: async () => {
      await saveUnsavedDraftChanges();
      return signApi.sendEnvelope(id);
    },
    onSuccess: async (res) => {
      setSendDialogOpen(false);
      toast(t('sendConfirm.sentToast'));
      setMintedLinks(res.links.map((item) => ({ signerId: item.signerId, url: buildSigningUrl(item.token) })));
      await invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const headerRequestApprovalMutation = useRequestEnvelopeApprovalMutation();
  const headerWithdrawApprovalMutation = useWithdrawEnvelopeApprovalMutation();
  const headerReopenApprovalMutation = useReopenEnvelopeApprovalMutation();

  const handleHeaderRequestApproval = async () => {
    try {
      await saveUnsavedDraftChanges();
      await headerRequestApprovalMutation.mutateAsync({
        envelopeId: id,
        ...(pendingApprovalConfig && pendingApprovalConfig.approvers.length > 0
          ? {
              approvalMode: pendingApprovalConfig.approvalMode,
              approvers: pendingApprovalConfig.approvers,
            }
          : {}),
      });
      setPendingApprovalConfig(null);
      toast(t('approval.toasts.requested'));
      await invalidateAll();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleHeaderWithdrawApproval = async () => {
    try {
      await headerWithdrawApprovalMutation.mutateAsync({ envelopeId: id });
      toast(t('approval.toasts.withdrawn'));
      await invalidateAll();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleHeaderReopenApproval = async () => {
    try {
      await headerReopenApprovalMutation.mutateAsync({ envelopeId: id });
      toast(t('approval.toasts.reopened'));
      await invalidateAll();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const prepareRevisionMutation = useMutation({
    mutationFn: saveUnsavedDraftChanges,
    onSuccess: () => setRevisionOpen(true),
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const voidMutation = useMutation({
    mutationFn: (reason: string) => signApi.voidEnvelope(id, reason.trim() || undefined),
    onSuccess: async () => {
      setVoidDialogOpen(false);
      setVoidReason('');
      toast(t('voidDialog.voidedToast'));
      await invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const canEditSharedSummary = useMemo(() => {
    if (!envelope || isApprovalLocked) return false;
    if (envelope.status !== 'draft' && envelope.status !== 'sent' && envelope.status !== 'in_progress') {
      return false;
    }
    const me = meQuery.data;
    if (!me) return true;
    const orgSummary = me.orgs.find((o) => o.slug === slug);
    if (!orgSummary) return false;
    if (orgSummary.role === 'owner' || orgSummary.role === 'admin') return true;
    return orgSummary.role === 'member' && envelope.createdBy !== null && me.userId === envelope.createdBy;
  }, [envelope, isApprovalLocked, meQuery.data, slug]);

  const sharedSummaryMutation = useMutation({
    mutationFn: (payload: { shareSummaryWithSigners: boolean; sharedSummary: SignSharedSummary | null }) =>
      signApi.setEnvelopeSharedSummary({
        envelopeId: id,
        shareSummaryWithSigners: payload.shareSummaryWithSigners,
        sharedSummary: payload.sharedSummary,
        ...(envelope ? { expectedVersion: envelope.version } : {}),
      }),
    onSuccess: async () => {
      toast(t('sharedSummary.savedToast'));
      await invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const openCorrectRecipientDialog = (signer: SignSignerRecord) => {
    setCorrectTarget(signer);
    setCorrectName(signer.name);
    setCorrectEmail(signer.email ?? '');
    setCorrectPhone(signer.phone ?? '');
    setCorrectDeliveryMode(signer.deliveryMode);
    setCorrectRequireOtp(signer.requireEmailOtp);
    setCorrectFormError(null);
  };

  const correctRecipientMutation = useMutation({
    mutationFn: async (payload: {
      signerId: string;
      name: string;
      email: string | null;
      phone: string | null;
      deliveryMode: SignDeliveryMode;
      requireEmailOtp: boolean;
    }) => {
      return signApi.correctSignerRecipient({
        envelopeId: id,
        ...payload,
      });
    },
    onSuccess: async (res) => {
      setCorrectTarget(null);
      setCorrectFormError(null);
      if (res.link) {
        const url = buildSigningUrl(res.link.token);
        setMintedLinks((prev) => [...prev.filter((item) => item.signerId !== res.signerId), { signerId: res.signerId, url }]);
        await copyTextToClipboard(url);
        toast(t('correctDialog.savedLinkToast'));
      } else {
        setMintedLinks((prev) => prev.filter((item) => item.signerId !== res.signerId));
        toast(res.mailStatus ? t('correctDialog.savedEmailToast') : t('correctDialog.savedWaitingToast'));
      }
      await invalidateAll();
    },
    onError: (err) => setCorrectFormError(errorMessage(err)),
  });

  const handleCorrectRecipientSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!correctTarget) return;
    setCorrectFormError(null);
    const trimmedName = correctName.trim();
    const trimmedEmail = correctEmail.trim();
    const trimmedPhone = correctPhone.trim();
    if (!trimmedName) {
      setCorrectFormError(t('signer.nameLabel'));
      return;
    }
    const nextOtp = correctTarget.signerRole === 'cc' ? false : correctRequireOtp;
    if ((correctDeliveryMode === 'email' || nextOtp) && !isEmailAddress(trimmedEmail)) {
      setCorrectFormError(t('signer.emailNeededForOtp'));
      return;
    }
    if (trimmedEmail && !isEmailAddress(trimmedEmail)) {
      setCorrectFormError(t('signer.emailNeededForOtp'));
      return;
    }
    correctRecipientMutation.mutate({
      signerId: correctTarget.id,
      name: trimmedName,
      email: trimmedEmail || null,
      phone: trimmedPhone || null,
      deliveryMode: correctDeliveryMode,
      requireEmailOtp: nextOtp,
    });
  };

  const startInPersonMutation = useMutation({
    mutationFn: async ({ signerId, dialogGen }: { signerId: string; dialogGen: number }) => {
      const res = await signApi.startInPersonSigning(id, signerId);
      const signerName = signers.find((s) => s.id === signerId)?.name ?? '';
      return {
        dialogGen,
        signerId,
        signerName,
        url: buildInPersonSigningUrl(res.token),
        expiresAt: res.expiresAt,
      };
    },
    onSuccess: async ({ dialogGen, ...session }) => {
      setMintedLinks((prev) => prev.filter((item) => item.signerId !== session.signerId));
      if (inPersonDialogGenRef.current === dialogGen && inPersonSignerIdRef.current === session.signerId) {
        setInPersonSession(session);
        toast(t('inPersonDialog.startedToast'));
      }
      await invalidateAll();
    },
    onError: (err, vars) => {
      if (inPersonDialogGenRef.current !== vars.dialogGen || inPersonSignerIdRef.current !== vars.signerId) {
        return;
      }
      toast(errorMessage(err), 'error');
    },
  });

  const startSelfSignMutation = useMutation({
    mutationFn: async (signerId: string) => signApi.startSelfSign(id, signerId),
    onSuccess: (res) => {
      rememberSignToken(res.token);
      window.location.assign(res.ceremonyPath);
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });
  const effectiveAi = useMemo(
    () => normalizeAiAnalysis(aiAnalysisOverride ?? aiQuery.data ?? null),
    [aiAnalysisOverride, aiQuery.data],
  );
  const pendingProposals = useMemo(
    () => filterPendingProposalsForSigners(effectiveAi?.proposedFields ?? [], signers, dismissedProposalIds),
    [effectiveAi, signers, dismissedProposalIds],
  );

  const effectivePageCount = Math.max(
    1,
    (isViewingSealedUnified
      ? envelope?.pageCount
      : activeDoc?.pageCount ?? (activeDoc?.docIndex === 1 ? envelope?.pageCount : null)) ??
      detectedPages ??
      1,
  );
  const fieldsForActiveDoc = useMemo(() => {
    if (isViewingSealedUnified) return [];
    return draftFields.filter((f) => (f.documentId ?? doc1Id ?? null) === activeDocId);
  }, [draftFields, doc1Id, activeDocId, isViewingSealedUnified]);
  const sealedOverlayFields = useMemo(() => {
    if (!isViewingSealedUnified) return [];
    let offset = 0;
    const offsetByKey = new Map<string, number>();
    for (const doc of documents) {
      offsetByKey.set(doc.id ?? 'doc-1', offset);
      offset += Math.max(0, doc.pageCount ?? 0);
    }
    return draftFields.map((f) => ({
      ...f,
      pageNumber: (offsetByKey.get(f.documentId ?? doc1Id ?? 'doc-1') ?? 0) + f.pageNumber,
    }));
  }, [isViewingSealedUnified, documents, draftFields, doc1Id]);
  const viewerFields = isViewingSealedUnified ? sealedOverlayFields : fieldsForActiveDoc;
  const selectedField = draftFields.find((item) => item.localId === selectedFieldId) ?? null;
  const detectedTags = useMemo(
    () =>
      isViewingSealedUnified
        ? []
        : activeDoc?.detectedTags ?? (activeDoc?.docIndex === 1 ? envelope?.detectedTags ?? [] : []),
    [isViewingSealedUnified, activeDoc, envelope?.detectedTags],
  );
  const tagPlan = useMemo(
    () =>
      planDetectedTagsForSigners({
        detectedTags,
        signers,
        existingFields: fieldsForActiveDoc,
        pageCount: effectivePageCount,
      }),
    [detectedTags, signers, fieldsForActiveDoc, effectivePageCount],
  );

  const readinessIssue = envelope
    ? checkSendReadiness({
        inspectStatus: envelope.inspectStatus,
        documents,
        signers,
        fields: draftFields,
      })
    : 'NOT_INSPECTED';

  const [sendPreflightNowMs, setSendPreflightNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (sendDialogOpen) {
      setSendPreflightNowMs(Date.now());
    }
  }, [sendDialogOpen]);

  const effectivePreflightExpiresAt = dirtyMetaFields.has('expiresAt')
    ? fromDatetimeLocalValue(expiresAtInput)
    : (envelope?.expiresAt ?? null);
  const effectivePreflightAutoRemindExpiry = dirtyMetaFields.has('autoRemindBeforeExpiry')
    ? autoRemindInput
    : (envelope?.autoRemindBeforeExpiry ?? false);
  const sendPreflightInput = useMemo(
    () => ({
      signers,
      fields: draftFields,
      expiresAt: effectivePreflightExpiresAt,
      deposit: detailQuery.data?.deposit ?? null,
      reminder: {
        autoRemindBeforeExpiry: effectivePreflightAutoRemindExpiry,
        autoRemindCadenceEnabled: envelope?.autoRemindCadenceEnabled ?? false,
        reminderFirstDays: envelope?.reminderFirstDays ?? null,
        reminderRepeatDays: envelope?.reminderRepeatDays ?? null,
        reminderMaxCount: envelope?.reminderMaxCount ?? null,
      },
    }),
    [
      signers,
      draftFields,
      effectivePreflightExpiresAt,
      detailQuery.data?.deposit,
      effectivePreflightAutoRemindExpiry,
      envelope?.autoRemindCadenceEnabled,
      envelope?.reminderFirstDays,
      envelope?.reminderRepeatDays,
      envelope?.reminderMaxCount,
    ],
  );
  const sendPreflightReport = useMemo(
    () =>
      buildSendPreflightChecks({
        ...sendPreflightInput,
        nowMs: sendPreflightNowMs,
      }),
    [sendPreflightInput, sendPreflightNowMs],
  );

  const handleJumpToSendPreflightFix = (target: SendPreflightJumpTarget) => {
    const plan = planSendPreflightJump(target, studioOpen);
    setSendDialogOpen(false);
    if (plan.shouldCloseStudio) {
      setStudioOpen(false);
    }
    setDetailTab('documents');
    if (target.signerId) {
      pendingActiveSignerIdRef.current = null;
      setActiveSignerId(target.signerId);
    }
    if (plan.shouldFocusMainPage && typeof document !== 'undefined') {
      const safeSignerId = target.signerId && /^[A-Za-z0-9_-]+$/.test(target.signerId) ? target.signerId : null;
      const focusAction = () => {
        const focusEl =
          target.focusSection === 'meta'
            ? document.getElementById('env-expires-at-input') ??
              document.getElementById('env-title-input') ??
              document.querySelector<HTMLElement>('[data-testid="sign-detail-settings-section"]')
            : target.focusSection === 'signers'
              ? (safeSignerId
                  ? document.querySelector<HTMLElement>(`[data-testid="signer-select-${safeSignerId}"]`)
                  : null) ?? document.querySelector<HTMLElement>('[data-testid="signer-list"]')
              : document.querySelector<HTMLElement>('[data-testid="sign-open-studio-btn"]') ??
                (safeSignerId
                  ? document.querySelector<HTMLElement>(`[data-testid="signer-select-${safeSignerId}"]`)
                  : null);
        if (focusEl) {
          focusEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          focusEl.focus();
        }
      };
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        if (plan.shouldCloseStudio) {
          // Wait one extra frame after Prepare Studio unmounts and finishes its focus return.
          window.requestAnimationFrame(() => {
            window.requestAnimationFrame(focusAction);
          });
        } else {
          window.requestAnimationFrame(focusAction);
        }
      } else {
        focusAction();
      }
    }
  };

  // eSign Slice 81 (#8503): send later. The same gates as Send now decide whether a draft can be scheduled.
  const scheduledSendAt = envelope ? scheduledSendAtOf(envelope) : null;
  const scheduledSendLabel = scheduledSendAt
    ? formatIctDateTime(Date.parse(scheduledSendAt), locale === 'en' ? 'en' : 'vi')
    : null;
  const canScheduleSend =
    Boolean(envelope) &&
    isDraft &&
    hasWriterRole &&
    envelope?.sourceKind !== 'meeting_minutes' &&
    envelope?.sourceKind !== 'external_archived' &&
    readinessIssue === null &&
    ((canEditDraft && configuredApproversCount === 0 && approvalStatus === 'none') ||
      (canChangeDraft && canManageLinks && approvalStatus === 'approved' && !approvalContentStale));
  const canManageSchedule = Boolean(scheduledSendAt) && isDraft && canChangeDraft && hasWriterRole;
  const cancelScheduleMutation = useMutation({
    mutationFn: () => signApi.cancelEnvelopeScheduledSend({ envelopeId: id }),
    onSuccess: async () => {
      toast(t('sendLater.cancelledToast'));
      await invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });
  // The schedule live region mounts empty and only speaks when the schedule changes after the first
  // load, so opening a scheduled draft announces nothing.
  const [scheduleAnnouncement, setScheduleAnnouncement] = useState('');
  const seenScheduleRef = useRef<{ loaded: boolean; value: string | null }>({ loaded: false, value: null });
  useEffect(() => {
    if (!envelope) return;
    const seen = seenScheduleRef.current;
    if (seen.loaded && seen.value === scheduledSendAt) return;
    seenScheduleRef.current = { loaded: true, value: scheduledSendAt };
    if (!seen.loaded) return;
    setScheduleAnnouncement(
      scheduledSendAt && scheduledSendLabel
        ? t('sendLater.bannerBody', { time: scheduledSendLabel })
        : t('sendLater.cancelledToast'),
    );
  }, [envelope, scheduledSendAt, scheduledSendLabel, t]);

  const hasAllSignerSignatures = useMemo(() => {
    if (assignableSigners.length === 0) return false;
    const sigSignerIds = new Set(
      draftFields
        .filter((fItem) => fItem.fieldType === 'signature' || fItem.fieldType === 'stamp')
        .map((fItem) => fItem.signerId),
    );
    return assignableSigners.every((s) => s.signerRole !== 'signer' || sigSignerIds.has(s.id));
  }, [assignableSigners, draftFields]);

  const handleSelectDocument = (documentId: string | null, _docIndex: number, targetPage = 1) => {
    setActiveDocKey(documentId ?? 'doc-1');
    setDetectedPages(null);
    setSelectedFieldId(null);
    setPageNumber(Math.max(1, targetPage));
  };

  useEffect(() => {
    if (pageNumber > effectivePageCount) {
      setPageNumber(effectivePageCount);
    }
  }, [pageNumber, effectivePageCount]);

  const updateDraftFields = (
    updater: (prev: DraftFieldPlacement[]) => DraftFieldPlacement[],
    options?: { recordHistory?: boolean },
  ) => {
    fieldsEditRevRef.current += 1;
    if (options?.recordHistory === false) {
      setFieldHistory((prev) => ({
        ...prev,
        present: updater([...prev.present]),
      }));
    } else {
      setFieldHistory((prev) => pushFieldHistory(prev, updater([...prev.present])));
    }
    setFieldsDirty(true);
  };

  const handleUndoFields = useCallback(() => {
    fieldsEditRevRef.current += 1;
    setFieldHistory((prev) => undoFieldHistory(prev));
    setFieldsDirty(true);
  }, []);

  const handleRedoFields = useCallback(() => {
    fieldsEditRevRef.current += 1;
    setFieldHistory((prev) => redoFieldHistory(prev));
    setFieldsDirty(true);
  }, []);

  useEffect(() => {
    if (selectedFieldId && !draftFields.some((item) => item.localId === selectedFieldId)) {
      setSelectedFieldId(null);
    }
  }, [draftFields, selectedFieldId]);

  useEffect(() => {
    if (!canEditDraft || studioOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchStudioHistoryShortcut(event);
      if (action === 'undo' && canUndoFields) {
        event.preventDefault();
        handleUndoFields();
      } else if (action === 'redo' && canRedoFields) {
        event.preventDefault();
        handleRedoFields();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [canEditDraft, studioOpen, canUndoFields, canRedoFields, handleUndoFields, handleRedoFields]);

  const resolveProposalSignerId = (proposedSignerId: string): string =>
    assignableSigners.some((s) => s.id === proposedSignerId) ? proposedSignerId : '';

  const defaultChoiceOptions = () => [
    t('fields.defaultOptionN', { index: '1' }),
    t('fields.defaultOptionN', { index: '2' }),
  ];

  const handleAddField = (
    fieldType: SignFieldType,
    coords?: { pageNumber: number; xCenterNorm: number; yCenterNorm: number },
    labelOverride?: string,
  ) => {
    if (!canEditDraft || !activeSignerId) return;
    const targetPage = coords?.pageNumber ?? pageNumber;
    const existingOnPageCount = fieldsForActiveDoc.filter((item) => item.pageNumber === targetPage).length;
    const box = createPlacedFieldBox({
      fieldType,
      ...(coords ? { xCenterNorm: coords.xCenterNorm, yCenterNorm: coords.yCenterNorm } : {}),
      existingOnPageCount,
    });
    const localId = `draft-${globalThis.crypto.randomUUID()}`;
    const label =
      labelOverride !== undefined
        ? labelOverride
        : fieldType === 'attachment'
          ? t('fields.attachmentPresets.idCard')
          : null;
    updateDraftFields((prev) => {
      const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
      const fieldKey = autoFieldKeyFromLabel(label, fieldType, existingKeys);
      return [
        ...prev,
        {
          localId,
          documentId: activeDocId,
          signerId: activeSignerId,
          fieldType,
          pageNumber: targetPage,
          ...box,
          label,
          required: fieldType === 'formula' ? false : true,
          proposedByAi: false,
          options: isChoiceFieldType(fieldType)
            ? defaultChoiceOptions()
            : isPricingTableFieldType(fieldType)
              ? createDefaultPricingTableConfig()
              : null,
          fieldKey,
          condition: null,
          formula: fieldType === 'formula' ? { expression: '0', decimals: 0, currency: 'VND' } : null,
        },
      ];
    });
    setSelectedFieldId(localId);
  };

  const handleAddContactPreset = (
    presetId: StudioContactPresetId,
    coords?: { pageNumber: number; xCenterNorm: number; yCenterNorm: number },
  ) => {
    if (!canEditDraft || !activeSignerId) return;
    const preset = STUDIO_CONTACT_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    const targetPage = coords?.pageNumber ?? pageNumber;
    const existingOnPageCount = fieldsForActiveDoc.filter((item) => item.pageNumber === targetPage).length;
    const box = createPlacedFieldBox({
      fieldType: 'text',
      ...(coords ? { xCenterNorm: coords.xCenterNorm, yCenterNorm: coords.yCenterNorm } : {}),
      existingOnPageCount,
    });
    const activeSignerRecord = signers.find((s) => s.id === activeSignerId) ?? null;
    const crmItems = (crmContactsForDirectoryQuery.data?.items ?? []) as readonly StudioCrmContactContext[];
    const prefillValue = resolveContactPresetPrefillValue(preset.id, activeSignerRecord, crmItems);
    const localId = `draft-${globalThis.crypto.randomUUID()}`;
    const label = t(`prepareStudio.contactPresets.${preset.id}`);
    updateDraftFields((prev) => {
      const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
      const fieldKey = resolveUniqueContactFieldKey(preset.fieldKey, existingKeys);
      return [
        ...prev,
        {
          localId,
          documentId: activeDocId,
          signerId: activeSignerId,
          fieldType: 'text',
          pageNumber: targetPage,
          ...box,
          label,
          required: true,
          proposedByAi: false,
          options: null,
          fieldKey,
          condition: null,
          formula: null,
          prefillValue,
        },
      ];
    });
    setSelectedFieldId(localId);
  };

  const handleUpdateFieldPrefill = (fieldId: string, nextValue: string | null) => {
    if (!canEditDraft) return;
    const bounded = nextValue === null ? null : nextValue.slice(0, SIGN_FIELD_PREFILL_MAX_CHARS);
    updateDraftFields((prev) =>
      prev.map((item) =>
        item.localId === fieldId && item.fieldType === 'text'
          ? { ...item, prefillValue: bounded && bounded.length > 0 ? bounded : null }
          : item,
      ),
    );
  };

  const handleAddAttachmentPack = (packKey: SignAttachmentChecklistPackKey) => {
    if (!canEditDraft || !activeSignerId) return;
    const presetKeys = SIGN_ATTACHMENT_CHECKLIST_PACKS[packKey];
    const labels = presetKeys.map((key) => t(`fields.attachmentPresets.${key}`));
    const planned = planAttachmentChecklistPack({
      signerId: activeSignerId,
      pageNumber,
      labels,
      existingFields: fieldsForActiveDoc,
    });
    if (planned.length === 0) return;
    const placed: DraftFieldPlacement[] = planned.map((item) => ({
      localId: `draft-${globalThis.crypto.randomUUID()}`,
      documentId: activeDocId,
      signerId: item.signerId,
      fieldType: 'attachment',
      pageNumber: item.pageNumber,
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
      label: item.label,
      required: true,
      proposedByAi: false,
      options: null,
      fieldKey: item.fieldKey,
      condition: null,
      formula: null,
    }));
    updateDraftFields((prev) => [...prev, ...placed]);
    setSelectedFieldId(placed[0]!.localId);
    toast(
      t('fields.attachmentPackAddedToast', {
        pack: t(`fields.attachmentPacks.${packKey}`),
        count: String(placed.length),
      }),
    );
  };

  const initialCoverage = useMemo(
    () =>
      countInitialedPages({
        fields: fieldsForActiveDoc,
        pageCount: effectivePageCount,
        scope: initialAllScope,
        signerId: activeSignerId,
      }),
    [fieldsForActiveDoc, effectivePageCount, initialAllScope, activeSignerId],
  );
  const docInitialsCount = useMemo(
    () => fieldsForActiveDoc.filter((f) => f.fieldType === 'initials').length,
    [fieldsForActiveDoc],
  );

  const handleInitialAllPrecedingPages = () => {
    if (!canEditDraft || !activeSignerId || effectivePageCount < 2) return;
    const plan = planInitialAllPrecedingPages({
      signerId: activeSignerId,
      pageCount: effectivePageCount,
      existingFields: fieldsForActiveDoc,
      position: initialAllPosition,
      scope: initialAllScope,
    });
    if (plan.targetPages === 0) {
      toast(t('fields.initialAllNoTargetPagesToast'));
      return;
    }
    if (plan.added.length === 0) {
      toast(t('fields.initialAllAlreadyPlacedToast'));
      return;
    }
    const placed: DraftFieldPlacement[] = plan.added.map((item) => ({
      localId: `draft-${globalThis.crypto.randomUUID()}`,
      documentId: activeDocId,
      signerId: item.signerId,
      fieldType: 'initials',
      pageNumber: item.pageNumber,
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
      label: item.label,
      required: item.required,
      proposedByAi: false,
    }));
    updateDraftFields((prev) => [...prev, ...placed]);
    setSelectedFieldId(placed[0]!.localId);
    setPageNumber(placed[0]!.pageNumber);
    toast(t('fields.initialAllAddedToast', { count: String(placed.length) }));
  };

  const handleInitialAllSigners = () => {
    if (!canEditDraft || signingSigners.length < 2 || effectivePageCount < 2) return;
    const plan = planInitialsForAllSigners({
      signers: signingSigners,
      pageCount: effectivePageCount,
      existingFields: fieldsForActiveDoc,
      position: initialAllPosition,
      scope: initialAllScope,
    });
    if (plan.targetPages === 0) {
      toast(t('fields.initialAllNoTargetPagesToast'));
      return;
    }
    if (plan.added.length === 0) {
      toast(t('fields.initialAllAlreadyPlacedToast'));
      return;
    }
    const placed: DraftFieldPlacement[] = plan.added.map((item) => ({
      localId: `draft-${globalThis.crypto.randomUUID()}`,
      documentId: activeDocId,
      signerId: item.signerId,
      fieldType: 'initials',
      pageNumber: item.pageNumber,
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
      label: item.label,
      required: item.required,
      proposedByAi: false,
    }));
    updateDraftFields((prev) => [...prev, ...placed]);
    setSelectedFieldId(placed[0]!.localId);
    setPageNumber(placed[0]!.pageNumber);
    toast(
      t('fields.initialAllSignersAddedToast', {
        count: String(placed.length),
        signers: String(plan.signerCount),
      }),
    );
  };

  const handleClearPlacedInitials = () => {
    if (!canEditDraft) return;
    const { remaining, removedCount } = clearPlacedInitials(draftFields, {
      documentId: activeDocId,
      fallbackDocumentId: doc1Id,
    });
    if (removedCount === 0) return;
    const remainingIds = new Set(remaining.map((item) => item.localId));
    updateDraftFields(() => remaining);
    if (selectedFieldId && !remainingIds.has(selectedFieldId)) {
      setSelectedFieldId(null);
    }
    toast(t('fields.initialClearedToast', { count: String(removedCount) }));
  };

  const handleUpdateFieldBox = (localId: string, nextBox: NormalizedBox) => {
    updateDraftFields(
      (prev) => prev.map((item) => (item.localId === localId ? { ...item, ...clampFieldBox(nextBox) } : item)),
      { recordHistory: false },
    );
  };

  const handleCommitFieldBox = useCallback(
    (localId: string, originBox: NormalizedBox, finalBox: NormalizedBox) => {
      const clampedOrigin = clampFieldBox(originBox);
      const clampedFinal = clampFieldBox(finalBox);
      if (
        clampedOrigin.xNorm === clampedFinal.xNorm &&
        clampedOrigin.yNorm === clampedFinal.yNorm &&
        clampedOrigin.wNorm === clampedFinal.wNorm &&
        clampedOrigin.hNorm === clampedFinal.hNorm
      ) {
        setFieldHistory((prev) => ({
          ...prev,
          present: prev.present.map((item) =>
            item.localId === localId ? { ...item, ...clampedOrigin } : item,
          ),
        }));
        return;
      }
      fieldsEditRevRef.current += 1;
      setFieldHistory((prev) => {
        const beforeDrag = prev.present.map((item) =>
          item.localId === localId ? { ...item, ...clampedOrigin } : item,
        );
        const afterDrag = prev.present.map((item) =>
          item.localId === localId ? { ...item, ...clampedFinal } : item,
        );
        return commitDraggedFieldHistory(prev, beforeDrag, afterDrag);
      });
      setFieldsDirty(true);
    },
    [],
  );

  const handleNudgeOrResizeFieldBox = (localId: string, nextBox: NormalizedBox) => {
    updateDraftFields((prev) =>
      prev.map((item) => (item.localId === localId ? { ...item, ...clampFieldBox(nextBox) } : item)),
    );
  };

  const handleDeleteField = (localId: string) => {
    updateDraftFields((prev) => prev.filter((item) => item.localId !== localId));
    if (selectedFieldId === localId) setSelectedFieldId(null);
  };

  const handleDuplicateField = (sourceLocalId: string, nextBox: NormalizedBox) => {
    if (!canEditDraft) return;
    if (!draftFields.some((item) => item.localId === sourceLocalId)) return;
    const newLocalId = `dup-${globalThis.crypto.randomUUID()}`;
    updateDraftFields((prev) => {
      const source = prev.find((item) => item.localId === sourceLocalId);
      if (!source) return prev;
      const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
      const fieldKey = autoFieldKeyFromLabel(source.label, source.fieldType, existingKeys);
      const clone = cloneFieldPlacement(source);
      return [
        ...prev,
        {
          ...clone,
          ...clampFieldBox(nextBox),
          localId: newLocalId,
          fieldKey,
          proposedByAi: false,
        },
      ];
    });
    setSelectedFieldId(newLocalId);
  };

  const handleCopyFieldToNextPage = (
    sourceLocalId: string,
    targetPage: number,
    nextBox: NormalizedBox,
  ) => {
    if (!canEditDraft) return;
    if (!Number.isInteger(targetPage) || targetPage < 1 || targetPage > effectivePageCount) return;
    if (!draftFields.some((item) => item.localId === sourceLocalId)) return;
    const newLocalId = `dup-${globalThis.crypto.randomUUID()}`;
    updateDraftFields((prev) => {
      const source = prev.find((item) => item.localId === sourceLocalId);
      if (!source) return prev;
      const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
      const fieldKey = autoFieldKeyFromLabel(source.label, source.fieldType, existingKeys);
      const clone = cloneFieldPlacement(source);
      return [
        ...prev,
        {
          ...clone,
          ...clampFieldBox(nextBox),
          pageNumber: targetPage,
          localId: newLocalId,
          fieldKey,
          proposedByAi: false,
        },
      ];
    });
    setSelectedFieldId(newLocalId);
  };

  const handleBatchDeleteFields = (localIds: readonly string[]) => {
    if (!canEditDraft || localIds.length === 0) return;
    const idSet = new Set(localIds);
    updateDraftFields((prev) => prev.filter((item) => !idSet.has(item.localId)));
    if (selectedFieldId && idSet.has(selectedFieldId)) setSelectedFieldId(null);
  };

  const handleBatchUpdateFieldBoxes = (
    updates: readonly { readonly fieldId: string; readonly box: NormalizedBox }[],
  ) => {
    if (!canEditDraft || updates.length === 0) return;
    const byId = new Map<string, NormalizedBox>(updates.map((u) => [u.fieldId, clampFieldBox(u.box)]));
    updateDraftFields((prev) =>
      prev.map((item) => {
        const nextBox = byId.get(item.localId);
        return nextBox ? { ...item, ...nextBox } : item;
      }),
    );
  };

  const handleApplyProposal = (proposal: SignProposedField, adjustedBox?: NormalizedBox) => {
    if (!canEditDraft) return;
    const signerId = resolveProposalSignerId(proposal.signerId);
    if (!signerId) return;
    const box = clampFieldBox(adjustedBox ?? proposal);
    const localId = `prop-${globalThis.crypto.randomUUID()}`;
    const cleanedOpts = isChoiceFieldType(proposal.fieldType) ? normalizeChoiceOptions(proposal.options) : [];
    const doc1PageCount = Math.max(1, documents[0]?.pageCount ?? envelope?.pageCount ?? effectivePageCount);
    updateDraftFields((prev) => {
      const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
      const fieldKey = autoFieldKeyFromLabel(proposal.label, proposal.fieldType, existingKeys);
      return [
        ...prev,
        {
          localId,
          documentId: doc1Id,
          signerId,
          fieldType: proposal.fieldType,
          pageNumber: Math.min(doc1PageCount, Math.max(1, proposal.pageNumber)),
          ...box,
          label: proposal.label,
          required: proposal.required,
          proposedByAi: true,
          options: isChoiceFieldType(proposal.fieldType)
            ? (cleanedOpts.length > 0 ? cleanedOpts : defaultChoiceOptions())
            : null,
          fieldKey,
          condition: null,
          formula: proposal.fieldType === 'formula' ? { expression: '0', decimals: 0, currency: 'VND' } : null,
        },
      ];
    });
    setDismissedProposalIds((prev) => [...prev, proposal.proposalId]);
    setSelectedFieldId(localId);
  };

  const handleApplyAllProposals = () => {
    if (!canEditDraft || pendingProposals.length === 0) return;
    const nextFields: DraftFieldPlacement[] = [];
    const appliedIds: string[] = [];
    const doc1PageCount = Math.max(1, documents[0]?.pageCount ?? envelope?.pageCount ?? effectivePageCount);
    for (const proposal of pendingProposals) {
      const signerId = resolveProposalSignerId(proposal.signerId);
      if (!signerId) continue;
      const box = clampFieldBox(proposal);
      const cleanedOpts = isChoiceFieldType(proposal.fieldType) ? normalizeChoiceOptions(proposal.options) : [];
      nextFields.push({
        localId: `prop-${globalThis.crypto.randomUUID()}`,
        documentId: doc1Id,
        signerId,
        fieldType: proposal.fieldType,
        pageNumber: Math.min(doc1PageCount, Math.max(1, proposal.pageNumber)),
        ...box,
        label: proposal.label,
        required: proposal.required,
        proposedByAi: true,
        options: isChoiceFieldType(proposal.fieldType)
          ? (cleanedOpts.length > 0 ? cleanedOpts : defaultChoiceOptions())
          : null,
      });
      appliedIds.push(proposal.proposalId);
    }
    if (nextFields.length === 0) return;
    updateDraftFields((prev) => {
      const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
      const keyed = nextFields.map((nf) => {
        const fieldKey = autoFieldKeyFromLabel(nf.label, nf.fieldType, existingKeys);
        existingKeys.add(fieldKey);
        return {
          ...nf,
          fieldKey,
          condition: null,
          formula: nf.fieldType === 'formula' ? { expression: '0', decimals: 0 as const, currency: 'VND' as const } : null,
        };
      });
      return [...prev, ...keyed];
    });
    setDismissedProposalIds((prev) => [...prev, ...appliedIds]);
  };

  const handleApplyDetectedTags = () => {
    if (!canEditDraft || tagPlan.applicable.length === 0) return;
    const placed: DraftFieldPlacement[] = tagPlan.applicable.map((item) => ({
      localId: `tag-${globalThis.crypto.randomUUID()}`,
      documentId: activeDocId,
      signerId: item.signerId,
      fieldType: item.fieldType,
      pageNumber: item.pageNumber,
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
      label: item.label,
      required: item.required,
      proposedByAi: false,
      options: isChoiceFieldType(item.fieldType)
        ? (item.options && item.options.length > 0 ? item.options : defaultChoiceOptions())
        : null,
    }));
    updateDraftFields((prev) => {
      const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
      const keyed = placed.map((item) => {
        const fieldKey = autoFieldKeyFromLabel(item.label, item.fieldType, existingKeys);
        existingKeys.add(fieldKey);
        return {
          ...item,
          fieldKey,
          condition: null,
          formula: item.fieldType === 'formula' ? { expression: '0', decimals: 0 as const, currency: 'VND' as const } : null,
        };
      });
      return [...prev, ...keyed];
    });
    setSelectedFieldId(placed[0]!.localId);
    setPageNumber(placed[0]!.pageNumber);
    toast(t('tags.appliedToast', { count: String(placed.length) }));
  };

  const handleAddSigner = async (input: AddSignerFormInput) => {
    let addedSignerId: string | null = null;
    try {
      let nextRoutingOrder =
        signers.reduce((max, signer) => Math.max(max, signer.routingOrder), 0) + 1;
      if (envelope?.sourceKind === 'hr_contract') {
        const usedOrders = new Set(signers.map((signer) => signer.routingOrder));
        nextRoutingOrder = 1;
        while (usedOrders.has(nextRoutingOrder)) {
          nextRoutingOrder += 1;
        }
      }
      const { enableAllowDelegation, ...signerPayload } = input;
      const res = await signApi.addSigner({
        envelopeId: id,
        routingOrder: nextRoutingOrder,
        ...signerPayload,
      });
      syncMetaBaseVersion(res.version);
      if (enableAllowDelegation && !envelope?.allowDelegation) {
        try {
          const updated = await signApi.updateEnvelope({
            envelopeId: id,
            expectedVersion: res.version,
            allowDelegation: true,
          });
          syncMetaBaseVersion(updated.version);
        } catch (metaErr) {
          toast(errorMessage(metaErr), 'error');
        }
      }
      if (input.signerRole !== 'cc') {
        addedSignerId = res.signerId;
        pendingActiveSignerIdRef.current = addedSignerId;
      }
      await invalidateAll();
      if (addedSignerId && pendingActiveSignerIdRef.current === addedSignerId) {
        setActiveSignerId(addedSignerId);
      }
    } catch (err) {
      if (addedSignerId && pendingActiveSignerIdRef.current === addedSignerId) {
        pendingActiveSignerIdRef.current = null;
      }
      toast(errorMessage(err), 'error');
      throw err;
    }
  };

  const handleRemoveSigner = async (signerId: string) => {
    if (pendingActiveSignerIdRef.current === signerId) {
      pendingActiveSignerIdRef.current = null;
    }
    try {
      const removed = await signApi.removeSigner(id, signerId);
      syncMetaBaseVersion(removed.version);
      setFieldHistory((prev) =>
        pushFieldHistory(
          prev,
          prev.present.filter((item) => item.signerId !== signerId),
        ),
      );
      await invalidateAll();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleMoveSigner = async (signerId: string, direction: -1 | 1) => {
    if (reorderPending) return;
    const idx = signers.findIndex((s) => s.id === signerId);
    const swapIdx = idx + direction;
    if (idx === -1 || swapIdx < 0 || swapIdx >= signers.length) return;
    const reordered = [...signers];
    const current = reordered[idx]!;
    reordered[idx] = reordered[swapIdx]!;
    reordered[swapIdx] = current;
    setReorderPending(true);
    try {
      const reorderedRes = await signApi.reorderSigners(
        id,
        reordered.map((s, orderIdx) => ({ signerId: s.id, routingOrder: orderIdx + 1 })),
      );
      syncMetaBaseVersion(reorderedRes.version);
      await invalidateAll();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setReorderPending(false);
    }
  };

  const handleMoveActiveSigner = async (signerId: string, direction: -1 | 1) => {
    if (reorderPending) return;
    const nextOrders = computeActiveSignerSwapOrders(signers, signerId, direction);
    if (!nextOrders) return;
    setReorderPending(true);
    try {
      const reorderedRes = await signApi.reorderSigners(id, nextOrders);
      syncMetaBaseVersion(reorderedRes.version);
      await invalidateAll();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setReorderPending(false);
    }
  };

  const handleCopyZaloLink = async (signerId: string) => {
    try {
      const minted = await signApi.createSignerLink(id, signerId);
      const url = buildSigningUrl(minted.token);
      setMintedLinks((prev) => [...prev.filter((item) => item.signerId !== signerId), { signerId, url }]);
      if (await copyTextToClipboard(url)) {
        toast(t('actions.linkCopiedToast'));
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleCopyZaloReminder = async (input: { signerId?: string | undefined; customNote?: string | null | undefined }) => {
    if (!envelope || !canCopyZaloReminder) return;
    const targetSigner =
      (input.signerId ? eligibleZaloReminderSigners.find((s) => s.id === input.signerId) : undefined) ??
      eligibleZaloReminderSigners.find((s) => s.deliveryMode === 'link') ??
      eligibleZaloReminderSigners[0];
    if (!targetSigner) {
      toast(t('actions.noActiveSignerToast'));
      return;
    }
    try {
      const minted = await signApi.createSignerLink(id, targetSigner.id);
      const url = buildSigningUrl(minted.token);
      setMintedLinks((prev) => [...prev.filter((item) => item.signerId !== targetSigner.id), { signerId: targetSigner.id, url }]);
      const draft = buildSignZaloRemindDraft({
        envelopeTitle: envelope.title,
        signerName: targetSigner.name,
        signingUrl: url,
        requireEmailOtp: targetSigner.requireEmailOtp,
        expiresAtText: envelope.expiresAt ? f.dateTime(envelope.expiresAt) : null,
        autoReminderCount: targetSigner.autoReminderCount,
        reminderMaxCount: envelope.reminderMaxCount,
        customNote: input.customNote ?? null,
        locale: locale === 'en' ? 'en' : 'vi',
      });
      if (await copyTextToClipboard(draft.text || url)) {
        toast(t('actions.zaloReminderCopiedToast'));
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const openSmartRemindDialog = (signerId: string | null = null) => {
    smartRemindMutation.reset();
    setSmartRemindSignerId(signerId);
    setSmartRemindOpen(true);
  };

  const handleRemindSigner = async (signerId: string) => {
    openSmartRemindDialog(signerId);
  };

  const [downloadingDossierZip, setDownloadingDossierZip] = useState(false);

  const handleDownload = async (fileId: string | null, filename: string) => {
    if (!fileId) return;
    try {
      const blob = await downloadSignFile(fileId);
      triggerDownload(blob, filename);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleDownloadDossierZip = async () => {
    if (!envelope || downloadingDossierZip) return;
    setDownloadingDossierZip(true);
    try {
      const blob = await downloadSignEnvelopeDossierZip(envelope.id, slug || undefined);
      triggerDownload(blob, `${envelope.certificateCode ?? envelope.id}-dossier.zip`);
      toast(t('dossier.singleDownloadToast'));
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setDownloadingDossierZip(false);
    }
  };

  const handleDownloadWatermarkedKycPdf = async () => {
    if (!envelope) return;
    try {
      const blob = await downloadSignEnvelopeKycAuditPdf(envelope.id, undefined, slug || undefined);
      triggerDownload(blob, `${envelope.certificateCode ?? envelope.id}-kyc-watermarked.pdf`);
      toast(t('kyc.downloadWatermarkedPdfToast'));
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const copyDigest = async (value: string) => {
    if (await copyTextToClipboard(value)) {
      toast(t('evidence.copiedToast'));
    }
  };

  if (detailQuery.isLoading) return <ListSkeleton rows={5} />;
  if (detailQuery.isError) return <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>;
  if (!envelope) return null;

  const canCreateFollowup =
    envelope.status === 'completed' &&
    envelope.sourceKind !== 'meeting_minutes' &&
    Boolean(roleHere && roleHere !== 'viewer') &&
    (envelope.sourceKind !== 'hr_contract' || roleHere === 'owner' || roleHere === 'admin');
  const canCreateRevision =
    envelope.status !== 'completed' &&
    envelope.sourceKind !== 'meeting_minutes' &&
    envelope.relationshipKind !== 'renewal' &&
    envelope.relationshipKind !== 'termination' &&
    Boolean(roleHere && roleHere !== 'viewer') &&
    (envelope.sourceKind !== 'hr_contract' || roleHere === 'owner' || roleHere === 'admin');
  const parentCanVoidForRevision =
    canVoid && envelope.status !== 'declined' && envelope.status !== 'expired' && envelope.status !== 'voided';
  const canUseClauseComments =
    envelope.sourceKind !== 'hr_contract' && envelope.sourceKind !== 'meeting_minutes';
  const canWriteClauseComments = Boolean(
    canUseClauseComments && (meQuery.data ? Boolean(roleHere && roleHere !== 'viewer') : orgQuery.data ? canWriteSign : false),
  );

  const hasSecondaryDownloadMenu = Boolean(
    canDuplicateEnvelope ||
      (!isDraft &&
        (primarySource?.sourceFileId ||
          envelope.sourceFileId ||
          envelope.sealedFileId ||
          envelope.certificateFileId ||
          envelope.certificateCode)),
  );

  const vyConfidentialBlocked = isConfidentialSignSourceKind(envelope.sourceKind);
  const currentUserAlreadySigner = Boolean(
    currentUserId && assignableSigners.some((s) => s.userId === currentUserId),
  );
  const canAddSelfSigner = Boolean(
    canEditDraft && hasWriterRole && meQuery.data && !currentUserAlreadySigner,
  );
  const handleAddSelfSigner = async () => {
    const me = meQuery.data;
    if (!me || addingSelfSigner || !canAddSelfSigner) return;
    setAddingSelfSigner(true);
    try {
      const displayName =
        me.displayName?.trim() ||
        me.email.split('@')[0]?.trim() ||
        t('prepareStudio.selfSignerFallbackName');
      await handleAddSigner({
        name: displayName,
        ...(isEmailAddress(me.email) ? { email: me.email } : {}),
        signerRole: 'signer',
        deliveryMode: 'link',
        requireEmailOtp: false,
      });
    } finally {
      setAddingSelfSigner(false);
    }
  };

  const fieldInspectorNode =
    canEditDraft && selectedField ? (
      <Card data-testid="field-inspector-card">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">{t('fields.selectedLabel')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="space-y-1">
            <Label htmlFor="field-assignee-select" className="text-xs">
              {t('fields.assignedSignerSelect')}
            </Label>
            <NativeSelect
              id="field-assignee-select"
              value={selectedField.signerId}
              className="w-full"
              onChange={(e) => {
                const nextSignerId = e.target.value;
                updateDraftFields((prev) =>
                  prev.map((item) => (item.localId === selectedField.localId ? { ...item, signerId: nextSignerId } : item)),
                );
              }}
            >
              {signers
                .filter((s) => s.signerRole !== 'cc' || s.id === selectedField.signerId)
                .map((s) => (
                  <NativeSelectOption key={s.id} value={s.id}>
                    {s.name}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
          </div>

          <div className="space-y-1">
            <Label htmlFor="field-label-input" className="text-xs">
              {t('fields.fieldLabelInput')}
            </Label>
            <Input
              id="field-label-input"
              value={selectedField.label ?? ''}
              onChange={(e) => {
                const nextLabel = e.target.value;
                updateDraftFields((prev) =>
                  prev.map((item) =>
                    item.localId === selectedField.localId ? { ...item, label: nextLabel || null } : item,
                  ),
                );
              }}
            />
          </div>

          {selectedField.fieldType === 'text' ? (
            <div className="space-y-1" data-testid="field-prefill-inspector">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="field-prefill-input" className="text-xs">
                  {t('prepareStudio.senderPrefill.inspectorLabel')}
                </Label>
                {selectedField.prefillValue?.trim() ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 px-2 text-xs"
                    data-testid="field-prefill-clear-btn"
                    onClick={() => handleUpdateFieldPrefill(selectedField.localId, null)}
                  >
                    {t('prepareStudio.senderPrefill.clearButton')}
                  </Button>
                ) : null}
              </div>
              <Input
                id="field-prefill-input"
                value={selectedField.prefillValue ?? ''}
                maxLength={SIGN_FIELD_PREFILL_MAX_CHARS}
                placeholder={t('prepareStudio.senderPrefill.inspectorPlaceholder')}
                className="min-h-11 text-xs"
                data-testid="field-prefill-input"
                onChange={(e) => handleUpdateFieldPrefill(selectedField.localId, e.target.value || null)}
              />
              <p className="text-xs text-muted-foreground">{t('prepareStudio.senderPrefill.inspectorHint')}</p>
            </div>
          ) : null}

          <label htmlFor="field-required-checkbox" className="flex cursor-pointer items-center gap-2">
            <Checkbox
              id="field-required-checkbox"
              checked={selectedField.required}
              onCheckedChange={(checked) => {
                updateDraftFields((prev) =>
                  prev.map((item) =>
                    item.localId === selectedField.localId ? { ...item, required: Boolean(checked) } : item,
                  ),
                );
              }}
            />
            <span>{t('fields.requiredToggle')}</span>
          </label>

          <FieldOptionsAndAttachmentEditor
            field={selectedField}
            onChangeOptions={(nextOptions) => {
              updateDraftFields((prev) =>
                prev.map((item) =>
                  item.localId === selectedField.localId ? { ...item, options: nextOptions } : item,
                ),
              );
            }}
            onChangeLabel={(nextLabel) => {
              updateDraftFields((prev) =>
                prev.map((item) =>
                  item.localId === selectedField.localId ? { ...item, label: nextLabel } : item,
                ),
              );
            }}
          />

          {isPricingTableFieldType(selectedField.fieldType) ? (
            <PricingTableConfigEditor
              value={selectedField.options}
              onChange={(nextConfig) => {
                updateDraftFields((prev) =>
                  prev.map((item) =>
                    item.localId === selectedField.localId ? { ...item, options: nextConfig } : item,
                  ),
                );
              }}
            />
          ) : null}

          <FieldValidationEditor
            fieldType={selectedField.fieldType}
            validation={selectedField.validation}
            onChangeValidation={(nextValidation) => {
              updateDraftFields((prev) =>
                prev.map((item) =>
                  item.localId === selectedField.localId ? { ...item, validation: nextValidation } : item,
                ),
              );
            }}
          />

          <FieldLogicEditor
            field={{
              localId: selectedField.localId,
              ownerId: selectedField.signerId,
              fieldType: selectedField.fieldType,
              label: selectedField.label,
              options: selectedField.options,
              fieldKey: selectedField.fieldKey ?? null,
              condition: selectedField.condition ?? null,
              formula: selectedField.formula ?? null,
            }}
            allFields={draftFields.map((item) => ({
              localId: item.localId,
              ownerId: item.signerId,
              fieldType: item.fieldType,
              label: item.label,
              options: item.options,
              fieldKey: item.fieldKey ?? null,
              condition: item.condition ?? null,
              formula: item.formula ?? null,
            }))}
            owners={signers.map((s) => ({
              id: s.id,
              label: s.name,
              routingOrder: s.routingOrder,
            }))}
            routingMode={envelope.routingMode}
            onChangeFieldKey={(nextKey) => {
              updateDraftFields((prev) =>
                prev.map((item) =>
                  item.localId === selectedField.localId ? { ...item, fieldKey: nextKey } : item,
                ),
              );
            }}
            onChangeCondition={(nextCond) => {
              updateDraftFields((prev) =>
                prev.map((item) =>
                  item.localId === selectedField.localId ? { ...item, condition: nextCond } : item,
                ),
              );
            }}
            onChangeFormula={(nextFormula) => {
              updateDraftFields((prev) =>
                prev.map((item) =>
                  item.localId === selectedField.localId ? { ...item, formula: nextFormula } : item,
                ),
              );
            }}
          />

          <p className="text-muted-foreground">{t('fields.nudgeHint')}</p>
          <div className="grid grid-cols-2 gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => handleNudgeOrResizeFieldBox(selectedField.localId, nudgeFieldBox(selectedField, -0.02, 0))}
            >
              {t('fields.moveLeft')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => handleNudgeOrResizeFieldBox(selectedField.localId, nudgeFieldBox(selectedField, 0.02, 0))}
            >
              {t('fields.moveRight')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => handleNudgeOrResizeFieldBox(selectedField.localId, nudgeFieldBox(selectedField, 0, -0.02))}
            >
              {t('fields.moveUp')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => handleNudgeOrResizeFieldBox(selectedField.localId, nudgeFieldBox(selectedField, 0, 0.02))}
            >
              {t('fields.moveDown')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => handleNudgeOrResizeFieldBox(selectedField.localId, resizeFieldBox(selectedField, 0.02, 0))}
            >
              {t('fields.wider')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => handleNudgeOrResizeFieldBox(selectedField.localId, resizeFieldBox(selectedField, -0.02, 0))}
            >
              {t('fields.narrower')}
            </Button>
          </div>

          <Button
            type="button"
            size="sm"
            variant="destructive"
            className="min-h-11 w-full"
            onClick={() => handleDeleteField(selectedField.localId)}
          >
            {t('fields.deleteField')}
          </Button>
        </CardContent>
      </Card>
    ) : null;

  return (
    <Tabs
      value={detailTab}
      onValueChange={(value) => setDetailTab(value as 'documents' | 'actions' | 'audit' | 'obligations')}
      className="min-w-0 max-w-full space-y-4"
    >
      <ScreenTitle name={envelope.title} />
      <EntityHeaderBar
        className="max-w-full rounded-xl border border-border px-4 py-2 sm:px-6 [&>div]:min-w-0 [&>div]:max-w-full [&>div]:shrink [&>div]:flex-wrap"
        back={
          <Link to="/$slug/sign/envelopes" params={{ slug }} className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
            {t('actions.backToList')}
          </Link>
        }
        title={envelope.title}
        badge={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{t(`statuses.${envelope.status}`)}</Badge>
            {isDraft || envelope.inspectStatus !== 'passed' ? (
              <Badge variant="secondary">{t(`inspectStatuses.${envelope.inspectStatus}`)}</Badge>
            ) : null}
            {envelope.sourceKind === 'external_archived' ? (
              <Badge variant="outline" data-testid="sign-external-archived-badge">
                {t('externalArchive.badge')}
              </Badge>
            ) : null}
            {envelope.allowDelegation ? (
              <Badge variant="outline" data-testid="sign-allow-delegation-badge">
                {t('allowDelegationBadge')}
              </Badge>
            ) : null}
            {(() => {
              const actingSummary = summarizeActingDelegateSigners(signers);
              return actingSummary.count > 0 ? (
                <Badge variant="warning" data-testid="sign-acting-delegate-header-badge">
                  {t('actingDelegateHeaderBadge', { count: String(actingSummary.count) })}
                </Badge>
              ) : null;
            })()}
            {envelope.sourceKind !== 'external_archived' && (envelope.sealStatus || envelope.status === 'completed') ? (
              <Badge variant="secondary">{t(`sealStatuses.${envelope.sealStatus ?? 'pending'}`)}</Badge>
            ) : null}
          </div>
        }
        tabs={
          <TabsList
            variant="line"
            className="flex w-full max-w-full flex-wrap justify-start gap-1 group-data-horizontal/tabs:h-auto"
            data-testid="sign-detail-tabs"
          >
            <TabsTrigger value="documents" className="flex-none px-2.5 py-1.5" data-testid="sign-detail-tab-documents">
              {t('detailTabs.documents')}
            </TabsTrigger>
            <TabsTrigger value="actions" className="flex-none px-2.5 py-1.5" data-testid="sign-detail-tab-actions">
              {t('detailTabs.actions')}
            </TabsTrigger>
            <TabsTrigger value="audit" className="flex-none px-2.5 py-1.5" data-testid="sign-detail-tab-audit">
              {t('detailTabs.audit')}
            </TabsTrigger>
            <TabsTrigger value="obligations" className="flex-none px-2.5 py-1.5" data-testid="sign-detail-tab-obligations">
              {t('detailTabs.obligations')}
            </TabsTrigger>
          </TabsList>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <VyClauseTrigger
              open={vyOpen}
              onToggle={() => setVyOpen((v) => !v)}
              buttonRef={vyTriggerRef}
              proposalCount={pendingProposals.length}
            />
            <Button
              ref={coverSheetTriggerRef}
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setCoverSheetOpen(true)}
              data-testid="sign-envelope-cover-sheet-open-btn"
            >
              {t('coverSheet.openButton')}
            </Button>
            <Button
              ref={counterpartyHistoryTriggerRef}
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setCounterpartyHistoryOpen(true)}
              data-testid="sign-counterparty-history-open-btn"
            >
              {t('counterpartyHistory.openButton')}
            </Button>
            {envelope.status === 'completed' ? (
              <>
                <Button
                  ref={filingCoverTriggerRef}
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setFilingCoverOpen(true)}
                  data-testid="sign-filing-cover-sheet-open-btn"
                >
                  {t('filingCover.openButton')}
                </Button>
                <Button
                  ref={postSignHandoverTriggerRef}
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setPostSignHandoverOpen(true)}
                  data-testid="sign-post-sign-handover-open-btn"
                >
                  {t('postSignHandover.openButton')}
                </Button>
              </>
            ) : null}
            {envelope.sourceKind !== 'external_archived' && signers.length > 0 ? (
              <Button
                ref={dryRunTriggerRef}
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setDryRunOpen(true)}
                data-testid="sign-envelope-dry-run-open-btn"
              >
                {t('signerDryRun.openButton')}
              </Button>
            ) : null}
            {canEditDraft ? (
              <>
                <Button
                  ref={studioTriggerRef}
                  type="button"
                  variant="secondary"
                  className="min-h-11"
                  onClick={() => setStudioOpen(true)}
                  data-testid="sign-open-studio-btn"
                >
                  {t('prepareStudio.openButton')}
                </Button>
                {!studioOpen ? (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!fieldsDirty}
                      loading={saveFieldsMutation.isPending}
                      onClick={() => saveFieldsMutation.mutate(draftFields)}
                      data-testid="sign-save-fields-btn"
                    >
                      {t('actions.saveFields')}
                    </Button>
                    {configuredApproversCount === 0 && approvalStatus === 'none' ? (
                      <Button
                        type="button"
                        className="max-md:min-h-11"
                        disabled={readinessIssue !== null}
                        onClick={() => setSendDialogOpen(true)}
                        data-testid="sign-send-open-btn"
                      >
                        {t('actions.send')}
                      </Button>
                    ) : configuredApproversCount > 0 &&
                      (approvalStatus === 'none' || approvalStatus === 'changes_requested') ? (
                      <Button
                        type="button"
                        className="max-md:min-h-11"
                        disabled={readinessIssue !== null || headerHasSelfApprover || headerRequestApprovalMutation.isPending}
                        loading={headerRequestApprovalMutation.isPending}
                        onClick={() => void handleHeaderRequestApproval()}
                        data-testid="sign-approval-header-request-btn"
                      >
                        {approvalStatus === 'changes_requested'
                          ? t('approval.actions.resubmitForApproval')
                          : t('approval.actions.submitForApproval')}
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : null}
            {canScheduleSend && !scheduledSendAt ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={sendMutation.isPending}
                onClick={() => setSendLaterOpen(true)}
                data-testid="sign-send-later-open-btn"
              >
                {t('sendLater.openButton')}
              </Button>
            ) : null}
            {isDraft && canChangeDraft && canManageLinks && approvalStatus === 'pending' ? (
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11"
                loading={headerWithdrawApprovalMutation.isPending}
                onClick={() => void handleHeaderWithdrawApproval()}
                data-testid="sign-approval-header-withdraw-btn"
              >
                {t('approval.actions.withdraw')}
              </Button>
            ) : null}
            {isDraft && canChangeDraft && canManageLinks && approvalStatus === 'approved' ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className="max-md:min-h-11"
                  loading={headerReopenApprovalMutation.isPending}
                  disabled={sendMutation.isPending}
                  onClick={() => void handleHeaderReopenApproval()}
                  data-testid="sign-approval-header-reopen-btn"
                >
                  {t('approval.actions.reopen')}
                </Button>
                {!approvalContentStale ? (
                  <Button
                    type="button"
                    className="max-md:min-h-11"
                    loading={sendMutation.isPending}
                    disabled={readinessIssue !== null || sendMutation.isPending}
                    onClick={() => void sendMutation.mutate()}
                    data-testid="sign-send-now-approved-btn"
                  >
                    {t('approval.actions.sendNow')}
                  </Button>
                ) : null}
              </>
            ) : null}
            {canRemind &&
            (envelope.status === 'sent' || envelope.status === 'in_progress') &&
            eligibleEmailSigners.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => openSmartRemindDialog(null)}
                data-testid="sign-smart-remind-open-btn"
              >
                {t('reminders.smartRemind.openButton')}
              </Button>
            ) : null}
            {canExtendExpiry ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => {
                  extendExpiryMutation.reset();
                  setExtendExpiryOpen(true);
                }}
                data-testid="sign-extend-expiry-open-btn"
              >
                {t('reminders.extendExpiry.openButton')}
              </Button>
            ) : null}
            {canCloneForCounterparty ? (
              <Button
                ref={cloneCounterpartyTriggerRef}
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setCloneCounterpartyOpen(true)}
                data-testid="sign-clone-for-counterparty-open-btn"
              >
                {t('cloneCounterparty.openButton')}
              </Button>
            ) : null}
            {canCreateFollowup ? (
              <>
                <Button
                  ref={addendumTriggerRef}
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setAddendumOpen(true)}
                  data-testid="sign-detail-addendum-btn"
                >
                  {t('addendumComposer.openButton')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() => setFollowupOpen(true)}
                  data-testid="sign-detail-followup-btn"
                >
                  {t('followup.openButton')}
                </Button>
              </>
            ) : null}
            {canCreateRevision ? (
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11"
                loading={prepareRevisionMutation.isPending}
                disabled={
                  prepareRevisionMutation.isPending ||
                  updateMetaMutation.isPending ||
                  saveFieldsMutation.isPending
                }
                onClick={() => {
                  if (metaDirty || fieldsDirty) {
                    prepareRevisionMutation.mutate();
                  } else {
                    setRevisionOpen(true);
                  }
                }}
                data-testid="sign-detail-revision-btn"
              >
                {t('revision.openButton')}
              </Button>
            ) : null}
            {canSaveAsReusableTemplate ? (
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11"
                loading={saveReusableTemplateMutation.isPending}
                disabled={
                  saveReusableTemplateMutation.isPending ||
                  saveFieldsMutation.isPending ||
                  updateMetaMutation.isPending
                }
                onClick={() => saveReusableTemplateMutation.mutate()}
                data-testid="sign-save-reusable-template-btn"
              >
                {t('saveAsTemplate.oneClickButton')}
              </Button>
            ) : null}
            {canVoid && (envelope.status === 'sent' || envelope.status === 'in_progress') ? (
              <Button
                type="button"
                variant="outline"
                className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive max-md:min-h-11"
                onClick={() => setVoidDialogOpen(true)}
              >
                {t('actions.void')}
              </Button>
            ) : null}
            {envelope.status === 'declined' ? (
              envelope.declineAcknowledgedAt ? (
                <Badge variant="outline" data-testid="sign-decline-acked-badge">
                  {t('actions.declineAcknowledgedBadge')}
                </Badge>
              ) : queryClient.getQueryData(orpc.org.get.queryKey())?.role !== 'viewer' ? (
                <Button
                  type="button"
                  variant="outline"
                  loading={acknowledgeDeclineMutation.isPending}
                  onClick={() => acknowledgeDeclineMutation.mutate()}
                  data-testid="sign-ack-decline-btn"
                >
                  {t('actions.acknowledgeDecline')}
                </Button>
              ) : null
            ) : null}
            {hasSecondaryDownloadMenu ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  className={cn(buttonVariants({ variant: 'outline' }), 'gap-1.5 max-md:min-h-11')}
                  data-testid="sign-detail-more-menu-btn"
                >
                  <span>{t('detailSections.moreActions')}</span>
                  <NavIcon name="expand" className="text-muted-foreground" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-auto min-w-52">
                  {canDuplicateEnvelope ? (
                    <DropdownMenuItem
                      disabled={duplicateEnvelopeMutation.isPending}
                      onClick={() => duplicateEnvelopeMutation.mutate()}
                      data-testid="sign-duplicate-envelope-btn"
                    >
                      {t('actions.duplicate')}
                    </DropdownMenuItem>
                  ) : null}
                  {canDuplicateEnvelope ? (
                    <DropdownMenuItem
                      onClick={() => setCloneDialogOpen(true)}
                      data-testid="sign-clone-custom-btn"
                    >
                      {t('cloneDialog.menuTrigger')}
                    </DropdownMenuItem>
                  ) : null}
                  {canSaveAsTemplate ? (
                    <DropdownMenuItem
                      onClick={() => setSaveTemplateOpen(true)}
                      data-testid="sign-save-as-template-btn"
                    >
                      {t('saveAsTemplate.menuTrigger')}
                    </DropdownMenuItem>
                  ) : null}
                  {!isDraft && (primarySource?.sourceFileId ?? envelope.sourceFileId) ? (
                    <DropdownMenuItem
                      onClick={() =>
                        void handleDownload(primarySource?.sourceFileId ?? envelope.sourceFileId, `${envelope.id}-source.pdf`)
                      }
                    >
                      {t('actions.downloadOriginal')}
                    </DropdownMenuItem>
                  ) : null}
                  {!isDraft && envelope.sealedFileId ? (
                    <DropdownMenuItem
                      onClick={() =>
                        void handleDownload(envelope.sealedFileId, `${envelope.certificateCode ?? envelope.id}-sealed.pdf`)
                      }
                    >
                      {t('actions.downloadSealed')}
                    </DropdownMenuItem>
                  ) : null}
                  {!isDraft && envelope.certificateFileId ? (
                    <DropdownMenuItem
                      onClick={() =>
                        void handleDownload(
                          envelope.certificateFileId,
                          `${envelope.certificateCode ?? envelope.id}-certificate.json`,
                        )
                      }
                    >
                      {t('actions.downloadCertificate')}
                    </DropdownMenuItem>
                  ) : null}
                  {!isDraft ? (
                    <DropdownMenuItem
                      disabled={downloadingDossierZip}
                      onClick={() => void handleDownloadDossierZip()}
                    >
                      {t('actions.downloadDossierZip')}
                    </DropdownMenuItem>
                  ) : null}
                  {!isDraft && envelope.certificateCode ? (
                    <DropdownMenuItem onClick={() => void copyDigest(envelope.certificateCode!)}>
                      {t('detailSections.copyCertificateCode')}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        }
      />

      {mountVySheet ? (
        <Suspense fallback={null}>
          <VyClauseSheet
            open={vyOpen}
            onClose={() => setVyOpen(false)}
            triggerRef={vyTriggerRef}
            aiAnalysis={effectiveAi}
            pendingProposals={pendingProposals}
            editable={canEditDraft}
            analyzing={analyzeMutation.isPending}
            onAnalyze={() => analyzeMutation.mutate()}
            onJumpToPage={(targetPage) => {
              const doc1Pages = Math.max(1, documents[0]?.pageCount ?? envelope.pageCount ?? effectivePageCount);
              setActiveDocKey(doc1Id ?? 'doc-1');
              setPageNumber(Math.min(doc1Pages, Math.max(1, targetPage)));
              setDetailTab('documents');
              setVyOpen(false);
            }}
            onApplyAllProposals={handleApplyAllProposals}
          />
        </Suspense>
      ) : null}

      {envelope.sourceKind === 'hr_contract' ? (
        <Alert data-testid="sign-hr-contract-nd337-banner">
          <AlertTitle>{t('hrContractNd337.title')}</AlertTitle>
          <AlertDescription>{t('hrContractNd337.body')}</AlertDescription>
        </Alert>
      ) : null}

      {docxWarnings.length > 0 ? (
        <DocxWarningsAlert
          warnings={docxWarnings}
          onDismiss={() => {
            detailDocxNoticeReqRef.current += 1;
            const activeScope = docxWarningsState.key === noticeScopeKey ? docxWarningsState.scope : null;
            if (id && activeScope) {
              clearCreatedDocxWarnings(id, activeScope);
              removePendingDocxListNotice(id);
            }
            setDocxWarningsState({ key: noticeScopeKey, scope: null, warnings: [] });
          }}
        />
      ) : null}

      {envelope.sourceKind === 'external_archived' ? (
        <Alert data-testid="sign-external-archived-banner">
          <AlertTitle>{t('externalArchive.bannerTitle')}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{t('externalArchive.bannerBody')}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-9"
              onClick={() => setDetailTab('obligations')}
              data-testid="sign-external-extract-obligations-btn"
            >
              {t('externalArchive.extractCta')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {envelope.inspectStatus === 'pending' ? (
        <Alert>
          <AlertDescription>
            {envelope.sourceKind === 'external_archived'
              ? t('externalArchive.inspectPendingHint')
              : t('inspectPendingBanner')}
          </AlertDescription>
        </Alert>
      ) : null}
      {envelope.inspectStatus === 'failed' ? <ErrorText>{t('inspectFailedBanner')}</ErrorText> : null}
      {envelope.sourceKind !== 'external_archived' &&
      envelope.status === 'completed' &&
      (envelope.sealStatus === null || envelope.sealStatus === 'pending') ? (
        <Alert>
          <AlertDescription>{t('sealPendingBanner')}</AlertDescription>
        </Alert>
      ) : null}
      {envelope.status === 'completed' && envelope.sealStatus === 'failed' ? (
        <ErrorText>{t('sealFailedBanner')}</ErrorText>
      ) : null}
      {canEditDraft && readinessIssue ? (
        <p className="text-xs text-muted-foreground" data-testid="sign-readiness-hint">
          {t(`sendConfirm.readyHints.${readinessIssue}`)}
        </p>
      ) : null}

      {isDraft && (approvalStatus !== 'none' || configuredApproversCount > 0) ? (
        <Alert
          variant={
            approvalStatus === 'changes_requested' || approvalContentStale ? 'destructive' : 'default'
          }
          data-testid="sign-approval-status-banner"
        >
          <AlertTitle>{t(`approval.banners.${approvalStatus}.title`)}</AlertTitle>
          <AlertDescription>
            {approvalContentStale && approvalStatus === 'approved'
              ? t('approval.staleAlertBody')
              : t(`approval.banners.${approvalStatus}.body`)}
          </AlertDescription>
        </Alert>
      ) : null}

      <EnvelopeApprovalCard
        envelopeId={envelope.id}
        envelopeTitle={envelope.title}
        envelopeStatus={envelope.status}
        sourceKind={envelope.sourceKind}
        createdBy={envelope.createdBy}
        currentUserId={currentUserId}
        currentUserRole={roleHere}
        inspectStatus={envelope.inspectStatus}
        documentCount={documents.length}
        signerCount={assignableSigners.length}
        fieldCount={draftFields.length}
        hasAllSignerSignatures={hasAllSignerSignatures}
        expiresAt={envelope.expiresAt}
        deposit={detailQuery.data?.deposit ?? null}
        readinessIssue={readinessIssue}
        members={orgQuery.data?.members ?? []}
        approvalState={approvalQuery.data}
        approvalLoading={approvalQuery.isLoading}
        onBeforeRequestApproval={saveUnsavedDraftChanges}
        onPendingConfigChange={setPendingApprovalConfig}
        onApprovalChanged={invalidateAll}
        onJumpToPage={(targetDocIndex, targetPage) => {
          const targetDoc = documents.find((d) => d.docIndex === targetDocIndex) ?? documents[0];
          const targetPages = Math.max(1, targetDoc?.pageCount ?? envelope.pageCount ?? effectivePageCount);
          setActiveDocKey(targetDoc?.id ?? doc1Id ?? 'doc-1');
          setPageNumber(Math.min(targetPages, Math.max(1, targetPage)));
        }}
        {...(isDraft && canChangeDraft && canManageLinks && approvalStatus === 'approved' && !approvalContentStale
          ? { onSendApprovedEnvelope: () => void sendMutation.mutate() }
          : {})}
        sendPending={sendMutation.isPending}
        sendDisabledReason={readinessIssue ? t(`sendConfirm.readyHints.${readinessIssue}`) : null}
      />

      {isDraft ? (
        <PreSendReadinessCard
          envelopeStatus={envelope.status}
          inspectStatus={envelope.inspectStatus}
          documents={documents}
          routingMode={envelope.routingMode}
          title={dirtyMetaFields.has('title') ? titleInput : envelope.title}
          subject={dirtyMetaFields.has('subject') ? subjectInput : envelope.subject}
          message={dirtyMetaFields.has('message') ? messageInput : envelope.message}
          expiresAt={dirtyMetaFields.has('expiresAt') ? fromDatetimeLocalValue(expiresAtInput) : envelope.expiresAt}
          sharedSummary={envelope.sharedSummary ?? null}
          fieldsDirty={fieldsDirty}
          metaDirty={metaDirty}
          signers={signers}
          fields={draftFields}
          onJumpToTarget={(target: PreSendJumpTarget) => {
            setDetailTab('documents');
            if (target.signerId) {
              pendingActiveSignerIdRef.current = null;
              setActiveSignerId(target.signerId);
            }
            if (target.docKey) {
              setActiveDocKey(target.docKey);
            }
            if (target.page !== undefined) {
              const matchedDoc = target.docKey ? documents.find((d) => d.id === target.docKey) : documents[0];
              const maxPages = Math.max(1, matchedDoc?.pageCount ?? envelope.pageCount ?? effectivePageCount);
              setPageNumber(Math.min(maxPages, Math.max(1, target.page)));
            }
            if (typeof document !== 'undefined') {
              const safeSignerId = target.signerId && /^[A-Za-z0-9_-]+$/.test(target.signerId) ? target.signerId : null;
              const focusAction = () => {
                const focusEl =
                  target.focusSection === 'meta'
                    ? document.getElementById('env-title-input') ??
                      document.querySelector<HTMLElement>('[data-testid="sign-detail-settings-section"]')
                    : target.focusSection === 'signers'
                      ? (safeSignerId
                          ? document.querySelector<HTMLElement>(`[data-testid="signer-select-${safeSignerId}"]`)
                          : null) ?? document.querySelector<HTMLElement>('[data-testid="signer-list"]')
                      : null;
                if (focusEl) {
                  focusEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  focusEl.focus();
                }
              };
              if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
                window.requestAnimationFrame(focusAction);
              } else {
                focusAction();
              }
            }
          }}
        />
      ) : null}

      {isDraft && signers.length > 0 ? (
        <SigningOrderPreview
          signers={signers}
          routingMode={envelope.routingMode}
          canEdit={canEditDraft && hasWriterRole}
          busy={updateMetaMutation.isPending || reorderPending}
          testIdPrefix="sign-draft-signing-order-preview"
          onChangeRoutingMode={(mode) => updateMetaMutation.mutate({ routingMode: mode })}
          onMoveSigner={handleMoveActiveSigner}
        />
      ) : null}

      <div role="status" aria-live="polite" className="sr-only" data-testid="sign-scheduled-send-live">
        {scheduleAnnouncement}
      </div>
      {scheduledSendAt && scheduledSendLabel ? (
        <Card data-testid="sign-scheduled-send-banner">
          <CardContent className="space-y-2 pt-4 text-sm">
            <div className="space-y-1">
              <p className="font-medium text-foreground">{t('sendLater.bannerTitle')}</p>
              <p data-testid="sign-scheduled-send-time">{t('sendLater.bannerBody', { time: scheduledSendLabel })}</p>
            </div>
            <p className="text-xs text-muted-foreground">{t('sendLater.bannerEditWarning')}</p>
            {canManageSchedule ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={cancelScheduleMutation.isPending}
                  onClick={() => setSendLaterOpen(true)}
                  data-testid="sign-scheduled-send-change-btn"
                >
                  {t('sendLater.changeButton')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  loading={cancelScheduleMutation.isPending}
                  disabled={cancelScheduleMutation.isPending}
                  onClick={() => cancelScheduleMutation.mutate()}
                  data-testid="sign-scheduled-send-cancel-btn"
                >
                  {cancelScheduleMutation.isPending ? t('sendLater.cancelPending') : t('sendLater.cancelButton')}
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {envelope && (canScheduleSend || canManageSchedule) && sendLaterOpen ? (
        <Suspense fallback={null}>
          <SendLaterDialog
            open={sendLaterOpen}
            onOpenChange={setSendLaterOpen}
            envelopeId={envelope.id}
            envelopeTitle={envelope.title}
            expiresAt={envelope.expiresAt}
            currentScheduledAt={scheduledSendAt}
            recipientCount={assignableSigners.length}
            hasLinkSigners={assignableSigners.some((signer) => signer.deliveryMode === 'link')}
            beforeSchedule={saveUnsavedDraftChanges}
            onScheduled={async (result) => {
              const label = formatIctDateTime(Date.parse(result.scheduledSendAt), locale === 'en' ? 'en' : 'vi');
              toast(result.rescheduled ? t('sendLater.changedToast', { time: label }) : t('sendLater.scheduledToast', { time: label }));
              await invalidateAll();
            }}
          />
        </Suspense>
      ) : null}

      {isDraft ? (
        <BusinessHoursSendPanel
          envelopeId={envelope.id}
          envelopeTitle={envelope.title}
          envelopeStatus={envelope.status}
          orgId={noticeOrg}
          userId={currentUserId}
          signerNames={assignableSigners.map((signer) => signer.name)}
          canSendNow={
            readinessIssue === null &&
            ((canEditDraft && configuredApproversCount === 0 && approvalStatus === 'none') ||
              (canChangeDraft &&
                canManageLinks &&
                approvalStatus === 'approved' &&
                !approvalContentStale &&
                !sendMutation.isPending))
          }
          sendPending={sendMutation.isPending}
          sendDisabledReason={readinessIssue ? t(`sendConfirm.readyHints.${readinessIssue}`) : null}
          onSendNow={
            canEditDraft && configuredApproversCount === 0 && approvalStatus === 'none'
              ? () => setSendDialogOpen(true)
              : canChangeDraft && canManageLinks && approvalStatus === 'approved' && !approvalContentStale
                ? () => void sendMutation.mutate()
                : undefined
          }
        />
      ) : null}

      {envelope.isDirectLink ? (
        <Card data-testid="sign-envelope-intake-check-card">
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <CardTitle className="text-base">{t('templates.envelopeIntakeCheckTitle')}</CardTitle>
                <CardDescription>{t('templates.envelopeIntakeCheckHint')}</CardDescription>
              </div>
              <AiActionButton
                aiModule="sign"
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-9"
                loading={envelopeIntakeCheckMutation.isPending}
                onClick={() =>
                  envelopeIntakeCheckMutation.mutate({
                    envelopeId: envelope.id,
                    language: locale === 'en' ? 'en' : 'vi',
                  })
                }
                data-testid="sign-envelope-intake-check-btn"
              >
                {t('templates.envelopeIntakeCheckButton')}
              </AiActionButton>
            </div>
          </CardHeader>
          {envelope.directIntakeValues && Object.keys(envelope.directIntakeValues).length > 0 ? (
            <CardContent className="pb-3 pt-0 text-xs">
              <div
                className="rounded-md border border-border bg-muted/20 p-3"
                data-testid="sign-envelope-direct-intake-values"
              >
                <p className="mb-2 font-medium text-foreground">{t('templates.directIntake.submittedValuesHeading')}</p>
                <dl className="grid gap-1.5 sm:grid-cols-2">
                  {Object.entries(envelope.directIntakeValues).map(([k, v]) => (
                    <div key={k} className="rounded border border-border/60 bg-card px-2.5 py-1.5">
                      <dt className="font-mono text-xs text-muted-foreground">{k}</dt>
                      <dd className="break-words text-xs font-medium text-foreground">{v}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </CardContent>
          ) : null}
          {envelopeIntakeCheckState.envelopeId === envelope.id &&
          (envelopeIntakeCheckState.error || envelopeIntakeCheckState.result) ? (
            <CardContent className="space-y-2 pt-0 text-xs">
              {envelopeIntakeCheckState.error ? <ErrorText>{envelopeIntakeCheckState.error}</ErrorText> : null}
              {envelopeIntakeCheckState.result ? (
                <div
                  className="space-y-2 rounded-md border border-border bg-muted/30 p-3"
                  data-testid="sign-envelope-intake-check-result"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-medium text-foreground">{envelopeIntakeCheckState.result.summary}</p>
                    {envelopeIntakeCheckState.result.proposedByAi ? (
                      <Badge variant="secondary">{t('templates.intakeCheckAiBadge')}</Badge>
                    ) : (
                      <Badge variant="outline">{t('templates.intakeCheckDeterministicBadge')}</Badge>
                    )}
                  </div>
                  {envelopeIntakeCheckState.result.findings.length > 0 ? (
                    <ul className="space-y-1.5">
                      {envelopeIntakeCheckState.result.findings.map((finding, idx) => (
                        <li
                          key={`${finding.code}-${finding.fieldKey ?? idx}`}
                          className="rounded border border-border/70 bg-card px-2.5 py-2"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge
                              variant={
                                finding.severity === 'critical'
                                  ? 'destructive'
                                  : finding.severity === 'warn'
                                    ? 'warning'
                                    : 'outline'
                              }
                            >
                              {finding.severity === 'critical'
                                ? t('templates.intakeSeverityCritical')
                                : finding.severity === 'warn'
                                  ? t('templates.intakeSeverityWarn')
                                  : t('templates.intakeSeverityInfo')}
                            </Badge>
                            <span className="font-medium text-foreground">{finding.title}</span>
                          </div>
                          <p className="mt-1 text-muted-foreground">{finding.detail}</p>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </CardContent>
          ) : null}
        </Card>
      ) : null}

      {!isDraft ? (
        <ExpiryCountdownBanner
          orgSlug={slug}
          envelopeId={envelope.id}
          sessionScopeKey={currentUserId}
          status={envelope.status}
          expiresAt={envelope.expiresAt}
          canExtendExpiry={canExtendExpiry}
          suppressExpired={isEnvelopeRecoverable({
            status: envelope.status,
            sourceKind: envelope.sourceKind,
            role: roleHere,
            userId: currentUserId,
            createdBy: envelope.createdBy,
            canDuplicate: canDuplicateEnvelope,
            hasSourceDocument: Boolean(documents.length > 0 || envelope.sourceFileId),
            sourceFileId: envelope.sourceFileId,
            documentCount: documents.length > 0 ? documents.length : envelope.sourceFileId ? 1 : 0,
            isEnvelopeExpired,
            expiresAt: envelope.expiresAt,
          })}
          onExtendDays={async (addDays) =>
            extendExpiryMutation.mutateAsync({
              addDays,
              autoRemindBeforeExpiry: envelope.autoRemindBeforeExpiry ?? true,
              expectedVersion: envelope.version,
            })
          }
          onOpenCustomExtend={() => {
            extendExpiryMutation.reset();
            setExtendExpiryOpen(true);
          }}
        />
      ) : null}

      {!isDraft ? (
        <SignSentProgressHero
          orgSlug={slug}
          envelopeId={envelope.id}
          envelopeTitle={envelope.title}
          status={envelope.status}
          routingMode={envelope.routingMode}
          sourceKind={envelope.sourceKind}
          expiresAt={envelope.expiresAt}
          signers={signers}
          canWriteSign={hasWriterRole}
          canRemindViaZalo={canRemindViaZalo}
          canCopyZaloReminder={canCopyZaloReminder}
          canCopyLink={Boolean(canManageLinks && !isEnvelopeExpired)}
          canExtendExpiry={canExtendExpiry}
          hasDownloadablePdf={Boolean(envelope.sealedFileId ?? primarySource?.sourceFileId ?? envelope.sourceFileId)}
          hasSealedPdf={Boolean(envelope.sealedFileId)}
          downloadingDossier={downloadingDossierZip}
          onRemindZalo={async (signerId) => {
            if (canRemindViaZalo) {
              setDetailTab('documents');
              focusZaloRemind(signerId);
            } else if (canCopyZaloReminder) {
              await handleCopyZaloReminder({ signerId });
            }
          }}
          onCopyLink={(signerId) => handleCopyZaloLink(signerId)}
          onExtendExpiry={() => {
            extendExpiryMutation.reset();
            setExtendExpiryOpen(true);
          }}
          onDownloadPdf={() =>
            handleDownload(
              envelope.sealedFileId ?? primarySource?.sourceFileId ?? envelope.sourceFileId,
              envelope.sealedFileId
                ? `${envelope.certificateCode ?? envelope.id}-sealed.pdf`
                : `${envelope.id}-source.pdf`,
            )
          }
          onDownloadDossier={() => handleDownloadDossierZip()}
        />
      ) : null}

      {!isDraft &&
      !isConfidentialSignSourceKind(envelope.sourceKind) &&
      (envelope.status === 'declined' || envelope.status === 'voided') ? (
        <DeclinedRecoveryCard
          orgSlug={slug}
          envelopeId={envelope.id}
          envelopeTitle={envelope.title}
          status={envelope.status}
          sourceKind={envelope.sourceKind}
          declinedAt={envelope.declinedAt}
          voidedAt={envelope.voidedAt}
          voidReason={envelope.voidReason}
          signers={signers}
          events={eventsQuery.data?.events}
          canDuplicate={canDuplicateEnvelope}
          isDuplicating={duplicateEnvelopeMutation.isPending}
          onReissueDraft={async () => {
            await duplicateEnvelopeMutation.mutateAsync();
          }}
        />
      ) : null}

      {!isDraft ? (
        <SignEnvelopeRecoveryBanner
          orgSlug={slug}
          envelopeId={envelope.id}
          envelopeTitle={envelope.title}
          status={envelope.status}
          sourceKind={envelope.sourceKind}
          role={roleHere}
          userId={currentUserId}
          createdBy={envelope.createdBy}
          canDuplicate={canDuplicateEnvelope}
          hasSourceDocument={Boolean(documents.length > 0 || envelope.sourceFileId)}
          sourceFileId={envelope.sourceFileId}
          documentCount={documents.length > 0 ? documents.length : envelope.sourceFileId ? 1 : 0}
          fieldCount={detailQuery.data?.fields.length ?? 0}
          signers={signers}
          declinedAt={envelope.declinedAt}
          expiredAt={envelope.expiredAt}
          expiresAt={envelope.expiresAt}
          voidedAt={envelope.voidedAt}
          voidReason={envelope.voidReason}
          isEnvelopeExpired={isEnvelopeExpired}
          onRecoverDraft={async (draftInput) => {
            await duplicateEnvelopeMutation.mutateAsync({
              envelopeId: draftInput.envelopeId,
              title: draftInput.title,
            });
          }}
          onCustomizeRecipients={() => setCloneDialogOpen(true)}
        />
      ) : null}

      {!isDraft ? (
        <SignerDeliveryHealthCard
          orgSlug={slug}
          envelopeId={envelope.id}
          envelopeTitle={envelope.title}
          status={envelope.status}
          routingMode={envelope.routingMode}
          sourceKind={envelope.sourceKind}
          expiresAt={envelope.expiresAt}
          signers={signers}
          canManageLinks={canManageLinks}
          currentUserId={currentUserId}
          activeInPersonSignerId={inPersonSession?.signerId ?? inPersonSignerId}
          onCopySignerLink={async (signerId) => {
            try {
              const minted = await signApi.createSignerLink(id, signerId);
              const url = buildSigningUrl(minted.token);
              setMintedLinks((prev) => [...prev.filter((item) => item.signerId !== signerId), { signerId, url }]);
              const copied = await copyTextToClipboard(url);
              if (copied) {
                toast(t('actions.linkCopiedToast'));
                return true;
              }
              toast(t('deliveryHealth.copyFailedMintedLink'), 'error');
              return 'minted_copy_failed';
            } catch (err) {
              toast(errorMessage(err), 'error');
              return false;
            }
          }}
        />
      ) : null}

      {!isDraft ? (
        <SignQuickFollowUpCard
          orgSlug={slug}
          envelopeId={envelope.id}
          envelopeTitle={envelope.title}
          status={envelope.status}
          routingMode={envelope.routingMode}
          sourceKind={envelope.sourceKind}
          expiresAt={envelope.expiresAt}
          signers={signers}
          canManageLinks={canManageLinks}
          currentUserId={currentUserId}
          isEnvelopeExpired={isEnvelopeExpired}
          onMintSignerLink={async (signerId) => {
            const minted = await signApi.createSignerLink(id, signerId);
            const url = buildSigningUrl(minted.token);
            setMintedLinks((prev) => [...prev.filter((item) => item.signerId !== signerId), { signerId, url }]);
            return url;
          }}
        />
      ) : null}

      <MintedZaloLinksCard
        mintedLinks={mintedLinks}
        signers={signers}
        onOpenQr={(target, trigger) => {
          qrModalTriggerRef.current = trigger;
          setQrModalTarget(target);
        }}
      />

      <TabsContent value="documents" keepMounted className="mt-0">
      <div
        className={cn(
          'grid gap-4',
          canEditDraft && selectedField
            ? 'lg:grid-cols-[280px_minmax(0,1fr)_300px]'
            : 'lg:grid-cols-[300px_minmax(0,1fr)]',
        )}
      >
        <div className="min-w-0 space-y-4">
          <SignPacketManager
            envelopeId={envelope.id}
            canEditDraft={canEditDraft}
            canRunConsistency={canRemind}
            documents={documents}
            activeDocumentKey={resolvedActiveDocKey}
            fields={draftFields}
            onSelectDocument={handleSelectDocument}
            onBeforeMutatePacket={async () => {
              if (fieldsDirty) {
                await saveFieldsMutation.mutateAsync(draftFields);
              }
            }}
            onPacketChanged={invalidateAll}
          />

          <SignerPanel
            envelopeStatus={envelope.status}
            canEditDraft={canEditDraft && hasWriterRole}
            routingMode={envelope.routingMode}
            autoRemindCadenceEnabled={envelope.autoRemindCadenceEnabled}
            reminderMaxCount={envelope.reminderMaxCount}
            signers={signers}
            activeSignerId={activeSignerId}
            busy={updateMetaMutation.isPending || reorderPending}
            onSelectSigner={(signerId) => {
              pendingActiveSignerIdRef.current = null;
              setActiveSignerId(signerId);
            }}
            onChangeRoutingMode={(mode) => updateMetaMutation.mutate({ routingMode: mode })}
            onAddSigner={handleAddSigner}
            onRemoveSigner={handleRemoveSigner}
            onMoveSigner={handleMoveSigner}
            {...(canManageLinks ? { onCopyZaloLink: handleCopyZaloLink } : {})}
            {...(canCopyZaloReminder
              ? {
                  onCopyZaloReminder: (signerId: string) => handleCopyZaloReminder({ signerId }),
                }
              : {})}
            {...(canRemind ? { onRemindSigner: handleRemindSigner } : {})}
            {...(canRemindViaZalo ? { onRemindViaZalo: focusZaloRemind } : {})}
            directoryOptions={directoryOptions}
            orgSlug={slug}
            allowDelegation={Boolean(envelope.allowDelegation)}
            {...(canCorrectRecipients ? { onCorrectSigner: openCorrectRecipientDialog } : {})}
            onStartInPerson={
              canRemind && !envelope.isDirectLink
                ? (signerId) => {
                    selectInPersonDialogSigner(signerId);
                  }
                : undefined
            }
            onOpenCounterQr={
              canRemind && !envelope.isDirectLink
                ? (signerId) => {
                    setCounterQrSignerId(signerId);
                  }
                : undefined
            }
            currentUserId={currentUserId}
            onStartSelfSign={
              canWriteSign
                ? (signerId) => {
                    startSelfSignMutation.mutate(signerId);
                  }
                : undefined
            }
            selfSignPendingId={startSelfSignMutation.isPending ? (startSelfSignMutation.variables ?? null) : null}
          />

          <SignZaloHandoffPanel
            key={envelope.id}
            envelope={{
              id: envelope.id,
              title: envelope.title,
              message: envelope.message,
              status: envelope.status,
              sealStatus: envelope.sealStatus,
              certificateCode: envelope.certificateCode,
              sourceKind: envelope.sourceKind,
              sourceId: envelope.sourceId,
              expiresAt: envelope.expiresAt,
              completedAt: envelope.completedAt,
              autoRemindCadenceEnabled: envelope.autoRemindCadenceEnabled,
              reminderMaxCount: envelope.reminderMaxCount,
            }}
            signers={signers}
            canManageLinks={canManageLinks}
            zaloRemindEnabled={zaloRemindEnabled}
            requestedMode={zaloFocusState.mode}
            requestedSignerId={zaloFocusState.signerId}
            focusRequestKey={zaloFocusState.key}
            mintedLinks={mintedLinks}
            onMintedLink={(signerId, url) => {
              setMintedLinks((prev) => [...prev.filter((item) => item.signerId !== signerId), { signerId, url }]);
            }}
          />

          {canEditDraft ? (
            <DetailSidebarSection
              key={`${envelope.id}-settings`}
              title={t('detailSections.settings')}
              defaultOpen
              testId="sign-detail-settings-section"
            >
              <div className="space-y-2.5 p-3">
                <div className="space-y-1">
                  <Label htmlFor="env-title-input" className="text-xs">
                    {t('titleLabel')}
                  </Label>
                  <Input
                    id="env-title-input"
                    value={titleInput}
                    onChange={(e) => {
                      setTitleInput(e.target.value);
                      markMetaFieldDirty('title');
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="env-subject-input" className="text-xs">
                    {t('subjectLabel')}
                  </Label>
                  <Input
                    id="env-subject-input"
                    value={subjectInput}
                    onChange={(e) => {
                      setSubjectInput(e.target.value);
                      markMetaFieldDirty('subject');
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="env-message-input" className="text-xs">
                    {t('messageLabel')}
                  </Label>
                  <Input
                    id="env-message-input"
                    value={messageInput}
                    onChange={(e) => {
                      setMessageInput(e.target.value);
                      markMetaFieldDirty('message');
                    }}
                  />
                </div>
                <InviteMessagePresets
                  docTitle={titleInput.trim() || envelope.title}
                  senderCompany={orgQuery.data?.name}
                  deadline={effectivePreflightExpiresAt}
                  recipientName={
                    (signers.find((s) => s.id === activeSignerId && s.signerRole !== 'cc') ??
                      signers.find((s) => s.signerRole !== 'cc'))?.name
                  }
                  signerRole={
                    (signers.find((s) => s.id === activeSignerId && s.signerRole !== 'cc') ??
                      signers.find((s) => s.signerRole !== 'cc'))?.signerRole
                  }
                  requireEmailOtp={
                    (signers.find((s) => s.id === activeSignerId && s.signerRole !== 'cc') ??
                      signers.find((s) => s.signerRole !== 'cc'))?.requireEmailOtp
                  }
                  subject={subjectInput}
                  message={messageInput}
                  disabled={updateMetaMutation.isPending || sendMutation.isPending}
                  testIdPrefix="sign-env-invite-presets"
                  onApply={({ subject, message }) => {
                    setSubjectInput(subject);
                    setMessageInput(message);
                    markMetaFieldDirty('subject');
                    markMetaFieldDirty('message');
                  }}
                />
                <VyInviteComposer
                  envelopeId={id}
                  docTitle={titleInput.trim() || envelope?.title}
                  recipientRoleLabel={
                    (signers.find((s) => s.id === activeSignerId && s.signerRole !== 'cc') ??
                      signers.find((s) => s.signerRole !== 'cc'))?.roleLabel
                  }
                  recipientName={
                    (signers.find((s) => s.id === activeSignerId && s.signerRole !== 'cc') ??
                      signers.find((s) => s.signerRole !== 'cc'))?.name
                  }
                  triggerTestId="sign-env-vy-invite-btn"
                  testIdPrefix="sign-env-vy-invite"
                  onApply={({ subject, message }) => {
                    setSubjectInput(subject);
                    setMessageInput(message);
                    markMetaFieldDirty('subject');
                    markMetaFieldDirty('message');
                  }}
                />
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="env-expires-at-input" className="text-xs">
                      {t('expiresAtLabel')}
                    </Label>
                    {expiresAtInput ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs max-md:min-h-11"
                        onClick={() => {
                          setExpiresAtInput('');
                          markMetaFieldDirty('expiresAt');
                        }}
                      >
                        {t('expiresAtClear')}
                      </Button>
                    ) : null}
                  </div>
                  <Input
                    id="env-expires-at-input"
                    type="datetime-local"
                    className="max-md:min-h-11"
                    value={expiresAtInput}
                    onChange={(e) => {
                      setExpiresAtInput(e.target.value);
                      markMetaFieldDirty('expiresAt');
                    }}
                  />
                </div>
                <label
                  htmlFor="env-auto-remind-checkbox"
                  className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-md py-1.5 text-xs text-foreground"
                >
                  <Checkbox
                    id="env-auto-remind-checkbox"
                    data-testid="env-auto-remind-checkbox"
                    className="mt-0.5"
                    checked={autoRemindInput}
                    onCheckedChange={(checked) => {
                      setAutoRemindInput(Boolean(checked));
                      markMetaFieldDirty('autoRemindBeforeExpiry');
                    }}
                  />
                  <span className="space-y-0.5">
                    <span className="block font-medium">{t('autoRemindLabel')}</span>
                    <span className="block text-xs text-muted-foreground">{t('autoRemindHint')}</span>
                  </span>
                </label>
                <div className="space-y-1 pt-1">
                  <label
                    htmlFor="env-allow-delegation-checkbox"
                    className="flex min-h-11 cursor-pointer items-start gap-2.5 text-xs text-foreground"
                  >
                    <Checkbox
                      id="env-allow-delegation-checkbox"
                      checked={Boolean(envelope.allowDelegation)}
                      disabled={updateMetaMutation.isPending}
                      onCheckedChange={(checked) => updateMetaMutation.mutate({ allowDelegation: Boolean(checked) })}
                      className="mt-0.5"
                      data-testid="env-allow-delegation-checkbox"
                    />
                    <span>{t('allowDelegationLabel')}</span>
                  </label>
                  <p className="text-xs text-muted-foreground">{t('allowDelegationHint')}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full"
                  loading={updateMetaMutation.isPending}
                  onClick={() => updateMetaMutation.mutate(buildMetadataPayload(envelope.title))}
                  data-testid="env-save-metadata-btn"
                >
                  {t('saveMetadata')}
                </Button>
              </div>
            </DetailSidebarSection>
          ) : null}
        </div>

        <div className="min-w-0 space-y-3">
          {canEditDraft && tagPlan.totalTags > 0 ? (
            <Card data-testid="sign-detected-tags-banner">
              <CardContent className="flex flex-col gap-2.5 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-1 text-xs">
                  <p className="font-semibold text-foreground">
                    {t('tags.bannerTitle', { count: String(tagPlan.totalTags) })}
                  </p>
                  <p className="text-muted-foreground">{t('tags.bannerHint')}</p>
                  {tagPlan.unmatchedRoleOrders.length > 0 ? (
                    <p className="text-warning" data-testid="sign-detected-tags-unmatched">
                      {t('tags.unmatchedOrdersHint', {
                        orders: tagPlan.unmatchedRoleOrders.map((n) => `#${n}`).join(', '),
                      })}
                    </p>
                  ) : tagPlan.applicable.length === 0 ? (
                    <p className="text-muted-foreground">{t('tags.allAppliedHint', { count: String(tagPlan.totalTags) })}</p>
                  ) : null}
                </div>
                {tagPlan.applicable.length > 0 || tagPlan.alreadyAppliedCount < tagPlan.totalTags ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={tagPlan.applicable.length === 0}
                    onClick={handleApplyDetectedTags}
                    data-testid="sign-apply-detected-tags-btn"
                  >
                    {t('tags.applyButton', {
                      count: String(tagPlan.applicable.length > 0 ? tagPlan.applicable.length : tagPlan.totalTags),
                    })}
                  </Button>
                ) : null}
              </CardContent>
            </Card>
          ) : null}

          {canEditDraft && !studioOpen ? (
            <Card>
              <CardContent className="space-y-3 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                  <span className="text-xs font-semibold text-foreground">{t('fields.paletteTitle')}</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 text-xs"
                      aria-disabled={!canUndoFields || undefined}
                      onClick={() => {
                        if (canUndoFields) handleUndoFields();
                      }}
                      data-testid="inline-undo-btn"
                    >
                      {t('prepareStudio.undoButton')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 text-xs"
                      aria-disabled={!canRedoFields || undefined}
                      onClick={() => {
                        if (canRedoFields) handleRedoFields();
                      }}
                      data-testid="inline-redo-btn"
                    >
                      {t('prepareStudio.redoButton')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={snappingEnabled ? 'secondary' : 'outline'}
                      className="min-h-11 text-xs"
                      aria-pressed={snappingEnabled}
                      onClick={() => setSnappingEnabled((prev) => !prev)}
                      data-testid="inline-snapping-toggle"
                    >
                      {t('prepareStudio.snappingToggle')}
                    </Button>
                  </div>
                </div>
                <SignFieldPalettePanel
                  compactInline
                  signers={signers}
                  activeSignerId={activeSignerId}
                  onSelectSigner={(signerId) => {
                    pendingActiveSignerIdRef.current = null;
                    setActiveSignerId(signerId);
                  }}
                  onAddSelfSigner={() => void handleAddSelfSigner()}
                  addingSelfSigner={addingSelfSigner}
                  canAddSelfSigner={canAddSelfSigner}
                  fields={draftFields}
                  editable={canEditDraft}
                  onAddField={(fieldType, labelOverride) => handleAddField(fieldType, undefined, labelOverride)}
                  onAddContactPreset={(presetId) => handleAddContactPreset(presetId)}
                  onAddAttachmentPack={handleAddAttachmentPack}
                  effectivePageCount={effectivePageCount}
                  initialAllPosition={initialAllPosition}
                  onChangeInitialAllPosition={setInitialAllPosition}
                  initialAllScope={initialAllScope}
                  onChangeInitialAllScope={setInitialAllScope}
                  onInitialAllPrecedingPages={handleInitialAllPrecedingPages}
                  signingSignersCount={signingSigners.length}
                  onInitialAllSigners={handleInitialAllSigners}
                  initialCoverage={initialCoverage}
                  docInitialsCount={docInitialsCount}
                  onClearPlacedInitials={handleClearPlacedInitials}
                  onVySuggestFields={() => analyzeMutation.mutate()}
                  vySuggestingFields={analyzeMutation.isPending}
                  vyConfidentialBlocked={vyConfidentialBlocked}
                  extraFooter={
                    <div className="space-y-2 border-t border-border pt-2" data-testid="vy-logic-suggest-section">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <AiActionButton
                          aiModule="sign"
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 text-xs"
                          disabled={draftFields.length === 0 || suggestLogicMutation.isPending}
                          loading={suggestLogicMutation.isPending}
                          onClick={() => suggestLogicMutation.mutate()}
                          data-testid="vy-suggest-logic-btn"
                        >
                          {suggestLogicMutation.isPending ? t('vy.suggestingLogic') : t('vy.suggestLogicButton')}
                        </AiActionButton>
                      </div>

                      {vyLogicResult ? (
                        vyLogicResult.ai === 'off' ? (
                          <p className="text-xs text-muted-foreground">{t('vy.aiOffNotice')}</p>
                        ) : vyLogicResult.suggestions.length === 0 ? (
                          <p className="text-xs text-muted-foreground">{t('vy.noLogicSuggestions')}</p>
                        ) : (
                          <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs font-medium text-foreground">
                                {t('vy.logicSuggestionsHeading')}
                              </span>
                              <span className="text-xs text-muted-foreground">{t('vy.humanGateNote')}</span>
                            </div>
                            <div className="space-y-2">
                              {vyLogicResult.suggestions.map((suggestion) => (
                                <div
                                  key={`${suggestion.fieldId}-${suggestion.fieldKey}`}
                                  className="flex flex-wrap items-start justify-between gap-2 rounded border border-border bg-background p-2 text-xs"
                                >
                                  <div className="space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <Badge variant="outline" className="font-mono text-xs">
                                        {suggestion.fieldKey}
                                      </Badge>
                                      <Badge variant="secondary" className="text-xs">
                                        {t('fields.proposedBadge')}
                                      </Badge>
                                    </div>
                                    <p className="text-muted-foreground">{suggestion.reason}</p>
                                    {suggestion.formula ? (
                                      <p className="font-mono text-foreground">{suggestion.formula.expression}</p>
                                    ) : null}
                                  </div>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    className="min-h-11 text-xs"
                                    onClick={() => {
                                      const patchesById = new Map(
                                        (vyLogicResult.fieldKeyPatches ?? []).map((p) => [p.fieldId, p.fieldKey]),
                                      );
                                      updateDraftFields((prev) =>
                                        prev.map((item) => {
                                          const patchedUpstreamKey = patchesById.get(item.localId);
                                          if (item.localId === suggestion.fieldId || item.fieldKey === suggestion.fieldKey) {
                                            return {
                                              ...item,
                                              fieldKey: suggestion.fieldKey,
                                              condition: suggestion.condition ?? item.condition ?? null,
                                              formula:
                                                item.fieldType === 'formula'
                                                  ? (suggestion.formula ?? item.formula ?? null)
                                                  : item.formula ?? null,
                                              proposedByAi: true,
                                            };
                                          }
                                          if (patchedUpstreamKey && !item.fieldKey?.trim()) {
                                            return {
                                              ...item,
                                              fieldKey: patchedUpstreamKey,
                                            };
                                          }
                                          return item;
                                        }),
                                      );
                                      toast(t('vy.appliedLogicToast', { fieldKey: suggestion.fieldKey }));
                                    }}
                                  >
                                    {t('vy.applyLogicSuggestion')}
                                  </Button>
                                </div>
                              ))}
                            </div>
                          </div>
                        )
                      ) : null}
                    </div>
                  }
                />
              </CardContent>
            </Card>
          ) : null}

          {(!studioOpen || !canEditDraft) && !isViewingSealedUnified && documents.length > 1 ? (
            <SignPacketTabs
              idPrefix={packetPanelId}
              panelId={packetPanelId}
              items={documents.map((doc) => ({
                key: doc.id ?? 'doc-1',
                documentId: doc.id,
                docIndex: doc.docIndex,
                title: doc.title,
                pageCount: doc.pageCount,
                inspectStatus: doc.inspectStatus,
                badgeCount: draftFields.filter((f) => (f.documentId ?? doc1Id ?? null) === (doc.id ?? null)).length,
              }))}
              activeKey={resolvedActiveDocKey}
              onSelect={(key) => {
                const match = documents.find((d) => (d.id ?? 'doc-1') === key);
                if (match) handleSelectDocument(match.id, match.docIndex, 1);
              }}
            />
          ) : null}

          {!studioOpen || !canEditDraft ? (
            <PdfCanvasViewer
              panelId={!isViewingSealedUnified && documents.length > 1 ? packetPanelId : undefined}
              panelRole={!isViewingSealedUnified && documents.length > 1 ? 'tabpanel' : undefined}
              panelAriaLabelledBy={
                !isViewingSealedUnified && documents.length > 1
                  ? `${packetPanelId}-tab-${resolvedActiveDocKey}`
                  : undefined
              }
              pdfBytes={pdfQuery.data ?? null}
              pageNumber={pageNumber}
              pageCount={effectivePageCount}
              scale={scale}
              onPageChange={setPageNumber}
              onScaleChange={setScale}
              onPageCountDetected={setDetectedPages}
              onPaletteDrop={
                canEditDraft && !isViewingSealedUnified
                  ? (fieldType, targetPage, xNorm, yNorm) => {
                      handleAddField(fieldType, { pageNumber: targetPage, xCenterNorm: xNorm, yCenterNorm: yNorm });
                    }
                  : undefined
              }
              onContactPresetDrop={
                canEditDraft && !isViewingSealedUnified
                  ? (presetId, targetPage, xNorm, yNorm) => {
                      handleAddContactPreset(presetId, { pageNumber: targetPage, xCenterNorm: xNorm, yCenterNorm: yNorm });
                    }
                  : undefined
              }
              renderOverlay={(page) => (
                <FieldOverlayLayer
                  pageNumber={page}
                  fields={viewerFields}
                  proposals={canEditDraft && !isViewingSealedUnified && (activeDoc?.docIndex ?? 1) === 1 ? pendingProposals : []}
                  signers={signers}
                  selectedFieldId={selectedFieldId}
                  editable={canEditDraft && !isViewingSealedUnified}
                  snappingEnabled={snappingEnabled}
                  onSelectField={setSelectedFieldId}
                  onUpdateFieldBox={handleUpdateFieldBox}
                  onCommitFieldBox={handleCommitFieldBox}
                  onDeleteField={handleDeleteField}
                  onApplyProposal={handleApplyProposal}
                  onDismissProposal={(pid) => setDismissedProposalIds((prev) => [...prev, pid])}
                />
              )}
            />
          ) : null}
        </div>

        {canEditDraft && !studioOpen && fieldInspectorNode ? (
          <div className="min-w-0 space-y-3">{fieldInspectorNode}</div>
        ) : null}
      </div>
      </TabsContent>

      <TabsContent value="actions" keepMounted className="mt-0 min-w-0">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 [&>*]:min-w-0">
          {envelope.sourceKind !== 'hr_contract' &&
          envelope.sourceKind !== 'meeting_minutes' &&
          (canEditDraft || Boolean(detailQuery.data?.deposit)) ? (
            <DetailSidebarSection
              key={`${envelope.id}-deposit`}
              title={t('detailSections.deposit')}
              defaultOpen
              autoOpen={Boolean(detailQuery.data?.deposit)}
              testId="sign-detail-deposit-section"
            >
              <SignDepositConfigCard
                slug={slug}
                envelopeId={envelope.id}
                envelopeStatus={envelope.status}
                sourceKind={envelope.sourceKind}
                canEditDraft={canEditDraft}
                deposit={detailQuery.data?.deposit ?? null}
                fields={draftFields}
                onDownloadFile={(fileId, filename) => handleDownload(fileId, filename)}
              />
            </DetailSidebarSection>
          ) : null}

          {envelope.sourceKind !== 'hr_contract' && envelope.sourceKind !== 'meeting_minutes' ? (
            <DetailSidebarSection
              key={`${envelope.id}-installments`}
              title={t('installments.sectionTitle')}
              defaultOpen
              testId="sign-detail-installments-section"
            >
              <InstallmentScheduleCard
                slug={slug}
                envelopeId={envelope.id}
                envelopeTitle={envelope.title}
                envelopeStatus={envelope.status}
                sourceKind={envelope.sourceKind}
                sourceId={envelope.sourceId}
                canEdit={hasWriterRole}
                initialTotalAmount={installmentHandoff.totalAmount ?? installmentFallbackTotal}
                initialPreset={installmentHandoff.preset}
                buyerName={primaryInstallmentBuyer?.name ?? null}
                buyerEmail={primaryInstallmentBuyer?.email ?? null}
              />
            </DetailSidebarSection>
          ) : null}

          {envelope.status === 'draft' ||
          envelope.status === 'sent' ||
          envelope.status === 'in_progress' ||
          Boolean(envelope.autoRemindCadenceEnabled) ? (
            <DetailSidebarSection
              key={`${envelope.id}-reminders`}
              title={t('detailSections.reminders')}
              defaultOpen
              autoOpen={Boolean(envelope.autoRemindCadenceEnabled) || hasStalledSigner}
              testId="sign-detail-reminders-section"
            >
              <SignEnvelopeCadenceCard
                envelopeId={envelope.id}
                envelopeStatus={envelope.status}
                autoRemindCadenceEnabled={envelope.autoRemindCadenceEnabled}
                reminderFirstDays={envelope.reminderFirstDays}
                reminderRepeatDays={envelope.reminderRepeatDays}
                reminderMaxCount={envelope.reminderMaxCount}
                reminderCustomNote={envelope.reminderCustomNote}
                canEdit={canEditCadence}
                expiresAt={envelope.expiresAt}
                canExtendExpiry={canExtendExpiry}
                onOpenExtendExpiry={() => {
                  extendExpiryMutation.reset();
                  setExtendExpiryOpen(true);
                }}
                hasStalledSigner={hasStalledSigner}
                canManualRemind={canRemind && eligibleEmailSigners.length > 0}
                onOpenSmartRemind={() => openSmartRemindDialog(null)}
                saving={saveCadenceMutation.isPending}
                saveError={saveCadenceMutation.error}
                onSave={async (input) => {
                  await saveCadenceMutation.mutateAsync(input);
                }}
              />
            </DetailSidebarSection>
          ) : null}

          {canShowHrContractPostSealCard({
            status: envelope.status,
            sealStatus: envelope.sealStatus,
            sourceKind: envelope.sourceKind,
            role: roleHere,
            modules: activeModules,
          }) ? (
            <DetailSidebarSection
              key={`${envelope.id}-hr-post-seal`}
              title={t('hrPostSeal.sectionTitle')}
              defaultOpen
              testId="sign-detail-hr-post-seal-section"
            >
              <HrContractPostSealCard
                slug={slug}
                envelope={envelope}
                role={roleHere}
              />
            </DetailSidebarSection>
          ) : null}

          {envelope.status === 'completed' &&
          envelope.sealStatus === 'sealed' &&
          envelope.sourceKind !== 'hr_contract' &&
          envelope.sourceKind !== 'meeting_minutes' &&
          (hasFinance || (hasCrm && (envelope.sourceKind === 'crm_quote' || envelope.sourceKind === 'crm_order'))) ? (
            <DetailSidebarSection
              key={`${envelope.id}-post-seal`}
              title={t('detailSections.postSeal')}
              defaultOpen
              testId="sign-detail-post-seal-section"
            >
              <PostSealBridgeCard
                slug={slug}
                envelope={envelope}
                deposit={detailQuery.data?.deposit ?? null}
                fields={detailQuery.data?.fields ?? []}
                canEdit={Boolean(roleHere && roleHere !== 'viewer')}
              />
            </DetailSidebarSection>
          ) : null}

          {envelope.status === 'completed' &&
          envelope.sealStatus === 'sealed' &&
          envelope.sourceKind !== 'hr_contract' &&
          envelope.sourceKind !== 'meeting_minutes' &&
          Boolean(envelope.sealedFileId) ? (
            <DetailSidebarSection
              key={`${envelope.id}-handover-package`}
              title={t('handover.sectionTitle')}
              defaultOpen
              testId="sign-detail-handover-section"
            >
              <SignHandoverPackageCard envelope={envelope} />
            </DetailSidebarSection>
          ) : null}

          {isCompletionHandoffEligible(envelope) ? (
            <DetailSidebarSection
              key={`${envelope.id}-completion-kit`}
              title={t('completionKit.sectionTitle')}
              testId="sign-detail-completion-kit-section"
            >
              <SignCompletionHandoffKit
                // Remount once the member loads, so the kit reads that member's remembered draft instead of keeping
                // the defaults it started with while the scope was unknown.
                key={currentUserId ?? 'member-loading'}
                envelope={envelope}
                signers={signers}
                orgName={orgQuery.data?.name}
                draftScope={currentUserId ? `${slug}:${currentUserId}` : null}
                canUseAi={Boolean(roleHere && roleHere !== 'viewer')}
              />
            </DetailSidebarSection>
          ) : null}

          {envelope.status !== 'draft' ? (
            <DetailSidebarSection
              key={`${envelope.id}-change-requests`}
              title={t('changeRequests.cardTitle')}
              defaultOpen
              testId="sign-detail-change-requests-section"
            >
              <EnvelopeChangeRequestsCard
                envelopeId={envelope.id}
                envelopeStatus={envelope.status}
                sourceKind={envelope.sourceKind}
                canWrite={Boolean(roleHere && roleHere !== 'viewer')}
                onOpenRevision={canCreateRevision ? () => setRevisionOpen(true) : undefined}
                onJumpToPage={(targetPage) => {
                  if (isViewingSealedUnified || documents.length <= 1) {
                    const clamped = Math.min(Math.max(1, effectivePageCount), Math.max(1, targetPage));
                    setPageNumber(clamped);
                    setDetailTab('documents');
                    return;
                  }
                  let remaining = Math.max(1, targetPage);
                  for (const doc of documents) {
                    const docPages = Math.max(1, doc.pageCount ?? 1);
                    if (remaining <= docPages) {
                      setActiveDocKey(doc.id ?? doc1Id ?? 'doc-1');
                      setPageNumber(remaining);
                      setDetailTab('documents');
                      return;
                    }
                    remaining -= docPages;
                  }
                  const lastDoc = documents[documents.length - 1];
                  setActiveDocKey(lastDoc?.id ?? doc1Id ?? 'doc-1');
                  setPageNumber(Math.max(1, lastDoc?.pageCount ?? 1));
                  setDetailTab('documents');
                }}
              />
            </DetailSidebarSection>
          ) : null}

          {canUseClauseComments ? (
            <DetailSidebarSection
              key={`${envelope.id}-comments`}
              title={t('detailSections.comments')}
              defaultOpen
              testId="sign-detail-comments-section"
            >
              <EnvelopeCommentsCard
                envelopeId={envelope.id}
                canWrite={canWriteClauseComments}
                envelopeStatus={envelope.status}
                signerStatusesById={Object.fromEntries(signers.map((s) => [s.id, s.status]))}
                signerOtpRequiredById={Object.fromEntries(signers.map((s) => [s.id, s.requireEmailOtp]))}
                pdfBytes={primarySource?.reusableDoc1Bytes ?? null}
                activeDocIndex={activeDoc?.docIndex ?? 1}
                loadDocumentPdfBytes={async (documentId, docIndex) => {
                  const matched =
                    (documentId ? documents.find((d) => d.id === documentId) : null) ??
                    documents.find((d) => d.docIndex === docIndex) ??
                    documents[0];
                  const targetFileId = matched?.fileId ?? (docIndex === 1 ? envelope.sourceFileId : null);
                  if (!targetFileId) return null;
                  if (!isViewingSealedUnified && activeDoc?.docIndex === docIndex && pdfQuery.data) {
                    return pdfQuery.data;
                  }
                  return downloadSignPdfBytes(targetFileId);
                }}
                onJumpToPage={(targetDocIndex, targetPage) => {
                  if (isViewingSealedUnified) {
                    let offset = 0;
                    for (const doc of documents) {
                      if (doc.docIndex < targetDocIndex) {
                        offset += Math.max(0, doc.pageCount ?? 0);
                      }
                    }
                    const targetDoc = documents.find((d) => d.docIndex === targetDocIndex);
                    const maxDocPage = Math.max(1, targetDoc?.pageCount ?? envelope.pageCount ?? effectivePageCount);
                    const clampedDocPage = Math.min(maxDocPage, Math.max(1, targetPage));
                    setPageNumber(Math.min(effectivePageCount, Math.max(1, offset + clampedDocPage)));
                    setDetailTab('documents');
                    return;
                  }
                  const targetDoc = documents.find((d) => d.docIndex === targetDocIndex) ?? documents[0];
                  const targetPages = Math.max(1, targetDoc?.pageCount ?? envelope.pageCount ?? effectivePageCount);
                  setActiveDocKey(targetDoc?.id ?? doc1Id ?? 'doc-1');
                  setPageNumber(Math.min(targetPages, Math.max(1, targetPage)));
                  setDetailTab('documents');
                }}
              />
            </DetailSidebarSection>
          ) : null}

          {detailQuery.data?.fields.some((fItem) => fItem.fieldType === 'attachment') ? (
            <DetailSidebarSection
              key={`${envelope.id}-attachment-checklist`}
              title={t('detailSections.attachmentChecklist')}
              defaultOpen
              testId="sign-detail-attachment-checklist-section"
            >
              <EnvelopeAttachmentChecklistCard
                envelopeId={envelope.id}
                fields={detailQuery.data.fields}
                signers={detailQuery.data.signers}
                onDownloadAttachment={(fileId, filename) => handleDownload(fileId, filename)}
              />
            </DetailSidebarSection>
          ) : null}

          {canEditSharedSummary || Boolean(envelope.sharedSummary) || Boolean(envelope.shareSummaryWithSigners) ? (
            <DetailSidebarSection
              key={`${envelope.id}-shared-summary`}
              title={t('detailSections.sharedSummary')}
              defaultOpen={Boolean(envelope.sharedSummary) || Boolean(envelope.shareSummaryWithSigners)}
              autoOpen={Boolean(envelope.sharedSummary) || Boolean(envelope.shareSummaryWithSigners)}
              testId="sign-detail-shared-summary-section"
            >
              <SenderSharedSummaryEditor
                recordKey={`env-${envelope.id}`}
                initialShare={Boolean(envelope.shareSummaryWithSigners)}
                initialSummary={envelope.sharedSummary ?? null}
                pageCount={documents[0]?.pageCount ?? envelope.pageCount ?? detectedPages}
                aiAnalysis={effectiveAi}
                editable={canEditSharedSummary}
                saving={sharedSummaryMutation.isPending}
                onSave={(payload) => sharedSummaryMutation.mutateAsync(payload)}
              />
            </DetailSidebarSection>
          ) : null}
        </div>
      </TabsContent>

      <TabsContent value="obligations" keepMounted className="mt-0 min-w-0">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 [&>*]:min-w-0">
          {envelope.status === 'completed' ? (
            <DetailSidebarSection
              key={`${envelope.id}-obligations`}
              title={t('detailSections.obligations')}
              defaultOpen
              testId="sign-detail-obligations-section"
            >
              <EnvelopeObligationsCard
                slug={slug}
                envelopeId={envelope.id}
                sourceFileId={primarySource?.sourceFileId ?? envelope.sourceFileId}
                pdfBytes={primarySource?.reusableDoc1Bytes ?? null}
                onJumpToPage={(targetPage) => {
                  const doc1Pages = Math.max(1, documents[0]?.pageCount ?? envelope.pageCount ?? effectivePageCount);
                  setActiveDocKey(doc1Id ?? 'doc-1');
                  setPageNumber(Math.min(doc1Pages, Math.max(1, targetPage)));
                  setDetailTab('documents');
                }}
                onOpenFollowup={canCreateFollowup ? () => setFollowupOpen(true) : undefined}
              />
            </DetailSidebarSection>
          ) : !envelope.parentEnvelopeId ? (
            <Empty title={t('detailSections.obligations')} compact />
          ) : null}

          <EnvelopeLineageCard
            slug={slug}
            envelopeId={envelope.id}
            parentEnvelopeId={envelope.parentEnvelopeId ?? null}
            onCompareWithPrevious={(parentId) => setDiffParentId(parentId)}
          />
          <RenewalTermsCompareCard
            orgSlug={slug}
            envelope={envelope}
            currentDeposit={detailQuery.data?.deposit ?? null}
            onOpenPdfDiff={(parentId) => setDiffParentId(parentId)}
          />
        </div>
      </TabsContent>

      <TabsContent value="audit" keepMounted className="mt-0 min-w-0">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 [&>*]:min-w-0">
          {showKycSection ? (
            <div ref={kycSectionRef} tabIndex={-1}>
              <DetailSidebarSection
                key={`${envelope.id}-kyc`}
                title={t('detailSections.kyc')}
                defaultOpen
                testId="sign-detail-kyc-section"
              >
                <EnvelopeKycCard
                  envelopeId={envelope.id}
                  hasUploadedAttachments={hasUploadedAttachments}
                  sourceKind={envelope.sourceKind}
                  onDownloadAttachment={(fileId, filename) => handleDownload(fileId, filename)}
                  onDownloadWatermarkedKycPdf={handleDownloadWatermarkedKycPdf}
                />
              </DetailSidebarSection>
            </div>
          ) : null}

          <DetailSidebarSection
            key={`${envelope.id}-playbook`}
            title={t('detailSections.playbook')}
            defaultOpen
            testId="sign-detail-playbook-section"
          >
            <EnvelopePlaybookCard
              envelopeId={envelope.id}
              sourceFileId={primarySource?.sourceFileId ?? envelope.sourceFileId}
              inspectStatus={envelope.inspectStatus}
              pdfBytes={primarySource?.reusableDoc1Bytes ?? null}
              onJumpToPage={(targetPage) => {
                const doc1Pages = Math.max(1, documents[0]?.pageCount ?? envelope.pageCount ?? effectivePageCount);
                setActiveDocKey(doc1Id ?? 'doc-1');
                setPageNumber(Math.min(doc1Pages, Math.max(1, targetPage)));
                setDetailTab('documents');
              }}
            />
          </DetailSidebarSection>

          {!isDraft ? (
            <DetailSidebarSection
              key={`${envelope.id}-engagement`}
              title={t('engagement.heading')}
              defaultOpen
            >
              <Suspense fallback={null}>
                <EnvelopeEngagementCard
                  envelopeId={envelope.id}
                  docTitle={envelope.title}
                  envelopeStatus={envelope.status}
                  canDraft={hasWriterRole}
                  confidentialBlocked={vyConfidentialBlocked}
                />
              </Suspense>
            </DetailSidebarSection>
          ) : null}

          {!isDraft ? (
            <DetailSidebarSection
              key={`${envelope.id}-evidence`}
              title={t('evidence.title')}
              defaultOpen={envelope.status !== 'draft'}
              autoOpen={envelope.status !== 'draft'}
              badge={
                verifyQuery.data ? (
                  <Badge variant={verifyQuery.data.valid ? 'success' : 'destructive'} className="text-xs">
                    {verifyQuery.data.eventChain.count}
                  </Badge>
                ) : null
              }
              testId="sign-detail-evidence-section"
            >
              <Card data-testid="sign-evidence-card">
                <CardContent className="space-y-3 pt-3 text-xs">
                {verifyQuery.data ? (
                  <Badge variant={verifyQuery.data.valid ? 'success' : 'destructive'}>
                    {verifyQuery.data.valid
                      ? t('evidence.chainValid', { count: String(verifyQuery.data.eventChain.count) })
                      : t('evidence.chainInvalid')}
                  </Badge>
                ) : null}

                {envelope.certificateCode ? (
                  <div className="space-y-1">
                    <span className="block text-muted-foreground">{t('evidence.certificateCode')}</span>
                    <div className="flex items-center justify-between gap-2 rounded bg-muted/50 px-2 py-1 font-mono">
                      <span>{envelope.certificateCode}</span>
                      <Button type="button" size="sm" variant="ghost" onClick={() => void copyDigest(envelope.certificateCode!)}>
                        {t('evidence.copyDigest')}
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div className="space-y-1">
                  <span className="block text-muted-foreground">{t('evidence.sourceSha256')}</span>
                  <div className="flex items-center justify-between gap-2 rounded bg-muted/50 px-2 py-1 font-mono">
                    <span className="truncate">{primarySource?.sourceSha256 ?? envelope.sourceSha256}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void copyDigest(primarySource?.sourceSha256 ?? envelope.sourceSha256)}
                    >
                      {t('evidence.copyDigest')}
                    </Button>
                  </div>
                </div>

                {envelope.sealedSha256 ? (
                  <div className="space-y-1">
                    <span className="block text-muted-foreground">{t('evidence.sealedSha256')}</span>
                    <div className="flex items-center justify-between gap-2 rounded bg-muted/50 px-2 py-1 font-mono">
                      <span className="truncate">{envelope.sealedSha256}</span>
                      <Button type="button" size="sm" variant="ghost" onClick={() => void copyDigest(envelope.sealedSha256!)}>
                        {t('evidence.copyDigest')}
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col gap-1.5 pt-1">
                  {primarySource?.sourceFileId ?? envelope.sourceFileId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void handleDownload(primarySource?.sourceFileId ?? envelope.sourceFileId, `${envelope.id}-source.pdf`)
                      }
                    >
                      {t('actions.downloadOriginal')}
                    </Button>
                  ) : null}
                  {envelope.sealedFileId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void handleDownload(envelope.sealedFileId, `${envelope.certificateCode ?? envelope.id}-sealed.pdf`)}
                    >
                      {t('actions.downloadSealed')}
                    </Button>
                  ) : null}
                  {envelope.certificateFileId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void handleDownload(envelope.certificateFileId, `${envelope.certificateCode ?? envelope.id}-certificate.json`)
                      }
                    >
                      {t('actions.downloadCertificate')}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    loading={downloadingDossierZip}
                    onClick={() => void handleDownloadDossierZip()}
                    data-testid="sign-download-dossier-zip-btn"
                  >
                    {t('actions.downloadDossierZip')}
                  </Button>
                </div>

                {isCompletedAndSealed &&
                (activeCaConnection || activeMemberCaConnection || latestOrgCaRequest || latestMemberCaRequest) ? (
                  <div className="space-y-2 border-t pt-2.5" data-testid="sign-ca-pades-section">
                    <DualCaChallengePanel
                      latestOrgCaRequest={latestOrgCaRequest}
                      latestMemberCaRequest={latestMemberCaRequest}
                      activeCaConnection={activeCaConnection}
                      activeMemberCaConnection={activeMemberCaConnection}
                    />

                    {signedCaRequests.map((signedReq) => (
                      <div key={signedReq.id} className="space-y-1.5">
                        {signedReq.padesSha256 ? (
                          <div className="space-y-1">
                            <span className="block text-muted-foreground">
                              {t('ca.padesSha256Label')} ({t(`ca.providers.${signedReq.provider}`)})
                            </span>
                            <div className="flex items-center justify-between gap-2 rounded bg-muted/50 px-2 py-1 font-mono">
                              <span className="truncate">{signedReq.padesSha256}</span>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => void copyDigest(signedReq.padesSha256!)}
                              >
                                {t('evidence.copyDigest')}
                              </Button>
                            </div>
                          </div>
                        ) : null}

                        {signedReq.padesFileId ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 w-full"
                            onClick={() =>
                              void handleDownload(
                                signedReq.padesFileId,
                                `${envelope.certificateCode ?? envelope.id}-${signedReq.caScope}-pades.pdf`,
                              )
                            }
                            data-testid={
                              signedReq.caScope === 'member'
                                ? 'sign-download-personal-pades-btn'
                                : 'sign-download-pades-btn'
                            }
                          >
                            {t('ca.downloadPadesButton')} ({t(`ca.providers.${signedReq.provider}`)})
                          </Button>
                        ) : null}
                      </div>
                    ))}

                    {canInitiateMemberCa &&
                    activeMemberCaConnection &&
                    latestActiveMemberCaRequest?.status !== 'pending' &&
                    latestActiveMemberCaRequest?.status !== 'signed' ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 w-full"
                        loading={initiateCaMutation.isPending}
                        onClick={() =>
                          initiateCaMutation.mutate({
                            caScope: 'member',
                            memberCaConnectionId: activeMemberCaConnection.id,
                          })
                        }
                        data-testid="sign-apply-personal-pades-btn"
                      >
                        {t('ca.applyPersonalPadesButton', {
                          provider: t(`ca.providers.${activeMemberCaConnection.provider}`),
                        })}
                      </Button>
                    ) : null}

                    {canInitiateCa &&
                    activeCaConnection &&
                    latestActiveOrgCaRequest?.status !== 'pending' &&
                    latestActiveOrgCaRequest?.status !== 'signed' ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 w-full"
                        loading={initiateCaMutation.isPending}
                        onClick={() =>
                          initiateCaMutation.mutate({
                            caScope: 'org',
                            caConnectionId: activeCaConnection.id,
                          })
                        }
                        data-testid="sign-apply-pades-btn"
                      >
                        {t('ca.applyPadesButton', {
                          provider: t(`ca.providers.${activeCaConnection.provider}`),
                        })}
                      </Button>
                    ) : null}
                  </div>
                ) : null}

                {detailQuery.data?.fields.some((fItem) => Boolean(fItem.attachmentFileId)) ? (
                  <div className="space-y-1.5 border-t pt-2" data-testid="sign-uploaded-attachments-list">
                    <p className="font-medium text-foreground">{t('evidence.attachmentsHeading')}</p>
                    <ul className="space-y-1.5">
                      {detailQuery.data.fields
                        .filter((fItem) => Boolean(fItem.attachmentFileId))
                        .map((attField) => {
                          const signerName = signers.find((s) => s.id === attField.signerId)?.name ?? '';
                          const fname = attField.attachmentFilename ?? 'attachment.pdf';
                          return (
                            <li key={attField.id} className="space-y-1 rounded border bg-card px-2 py-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-medium text-foreground">
                                  {attField.label || t('fields.types.attachment')}
                                  {signerName ? ` (${signerName})` : ''}
                                </span>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-7 shrink-0 px-2 text-xs max-md:min-h-11"
                                  onClick={() => void handleDownload(attField.attachmentFileId!, fname)}
                                  data-testid={`sign-download-attachment-${attField.id}`}
                                >
                                  {t('evidence.downloadAttachment')}
                                </Button>
                              </div>
                              <div className="truncate text-xs text-muted-foreground">{fname}</div>
                              {attField.attachmentSha256 ? (
                                <div className="flex items-center justify-between gap-2 rounded bg-muted/50 px-1.5 py-0.5 font-mono text-xs">
                                  <span className="truncate">{attField.attachmentSha256}</span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 shrink-0 px-1.5 text-xs max-md:min-h-11"
                                    onClick={() => void copyDigest(attField.attachmentSha256!)}
                                  >
                                    {t('evidence.copyDigest')}
                                  </Button>
                                </div>
                              ) : null}
                            </li>
                          );
                        })}
                    </ul>
                  </div>
                ) : null}

                {eventsQuery.data?.events.length ? (
                  <AuditTimelineExport
                    envelopeTitle={envelope.title}
                    envelopeStatus={envelope.status}
                    certificateCode={envelope.certificateCode}
                    sourceSha256={primarySource?.sourceSha256 ?? envelope.sourceSha256}
                    sealedSha256={envelope.sealedSha256}
                    events={eventsQuery.data.events}
                    formatTimestamp={(iso) => f.dateTime(iso)}
                  />
                ) : null}
              </CardContent>
            </Card>
            </DetailSidebarSection>
          ) : null}
        </div>
      </TabsContent>

      {smartRemindOpen ? (
        <Suspense fallback={null}>
          <SignSmartRemindDialog
            open={smartRemindOpen}
            onOpenChange={(open) => {
              setSmartRemindOpen(open);
              if (!open) {
                smartRemindMutation.reset();
                setSmartRemindSignerId(null);
              }
            }}
            envelopeId={envelope.id}
            docTitle={envelope.title}
            signers={signers}
            initialSignerId={smartRemindSignerId}
            sending={smartRemindMutation.isPending}
            sendError={smartRemindMutation.error}
            onSend={async (input) => smartRemindMutation.mutateAsync(input)}
            {...(canRemindViaZalo ? { onRemindViaZalo: focusZaloRemind } : {})}
            {...(canCopyZaloReminder ? { onCopyZaloReminder: handleCopyZaloReminder } : {})}
          />
        </Suspense>
      ) : null}

      {extendExpiryOpen && envelope ? (
        <Suspense fallback={null}>
          <SignExtendExpiryDialog
            open={extendExpiryOpen}
            onOpenChange={(open) => {
              setExtendExpiryOpen(open);
              if (!open) {
                extendExpiryMutation.reset();
              }
            }}
            currentExpiresAt={envelope.expiresAt ?? null}
            autoRemindBeforeExpiry={envelope.autoRemindBeforeExpiry ?? true}
            expectedVersion={envelope.version}
            saving={extendExpiryMutation.isPending}
            saveError={extendExpiryMutation.error}
            onSubmit={async (input) => extendExpiryMutation.mutateAsync(input)}
          />
        </Suspense>
      ) : null}

      {cloneDialogOpen && envelope ? (
        <Suspense fallback={null}>
          <CloneEnvelopeDialog
            open={cloneDialogOpen}
            onOpenChange={setCloneDialogOpen}
            envelopeId={envelope.id}
            envelopeTitle={envelope.title}
            canDuplicate={canDuplicateEnvelope}
            documentCount={documents.length}
            signers={signers}
            fields={detailQuery.data?.fields ?? []}
            directoryOptions={directoryOptions}
            onCompleted={(result) => {
              void queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
              void queryClient.invalidateQueries({ queryKey: ['sign', 'signer-directory'] });
              if (result.partialWarning) {
                toast(t('cloneDialog.partialSwapWarningToast'), 'error');
              } else if (result.swappedCount > 0) {
                toast(t('cloneDialog.successSwappedToast', { count: String(result.swappedCount) }));
              } else {
                toast(t('cloneDialog.successToast'));
              }
              if (slug) {
                void navigate({
                  to: '/$slug/sign/envelopes/$id',
                  params: { slug, id: result.envelopeId },
                });
              }
            }}
          />
        </Suspense>
      ) : null}

      {saveTemplateOpen && envelope ? (
        <SaveAsTemplateDialog
          open={saveTemplateOpen}
          onOpenChange={setSaveTemplateOpen}
          envelopeId={envelope.id}
          envelopeTitle={envelope.title}
          routingMode={envelope.routingMode}
          signerCount={signers.filter((signer) => signer.signerRole !== 'cc').length}
          fieldCount={detailQuery.data?.fields.length ?? 0}
          envelopeSubject={envelope.subject}
          envelopeMessage={envelope.message}
          canUseAi={Boolean(roleHere && roleHere !== 'viewer')}
          onSaved={({ templateId }) => {
            void queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
            toast(t('saveAsTemplate.savedToast'), 'success', {
              action: {
                label: t('saveAsTemplate.openTemplateAction'),
                run: () => {
                  if (slug) void navigate({ to: '/$slug/sign/templates', params: { slug }, search: { template: templateId } });
                },
              },
            });
          }}
          onOpenTemplate={(templateId) => {
            if (slug) void navigate({ to: '/$slug/sign/templates', params: { slug }, search: { template: templateId } });
          }}
        />
      ) : null}

      <Dialog open={sendDialogOpen} onOpenChange={setSendDialogOpen}>
        <DialogContent className="sm:max-w-lg" closeLabel={common('close')} data-testid="sign-send-confirm-dialog">
          <DialogHeader>
            <DialogTitle>{t('sendConfirm.title')}</DialogTitle>
            <DialogDescription>
              {t('sendConfirm.description', {
                title: titleInput.trim() || envelope.title,
                signers: String(signers.length),
                routing: t(`routing.${envelope.routingMode}`),
              })}
            </DialogDescription>
          </DialogHeader>
          <SigningOrderPreview
            signers={signers}
            routingMode={envelope.routingMode}
            canEdit={canEditDraft && hasWriterRole}
            busy={updateMetaMutation.isPending || reorderPending || sendMutation.isPending}
            compact
            testIdPrefix="sign-send-confirm-order-preview"
            onChangeRoutingMode={(mode) => updateMetaMutation.mutate({ routingMode: mode })}
            onMoveSigner={handleMoveActiveSigner}
          />
          <SignSendPreflightChecklist
            report={sendPreflightReport}
            onJumpToFix={handleJumpToSendPreflightFix}
          />
          <InviteMobilePreviewCard
            subject={subjectInput}
            message={messageInput}
            docTitle={titleInput.trim() || envelope.title}
            senderCompany={orgQuery.data?.name}
            recipientName={
              (signers.find((s) => s.id === activeSignerId && s.signerRole !== 'cc') ??
                signers.find((s) => s.signerRole !== 'cc'))?.name
            }
            signerRole={
              (signers.find((s) => s.id === activeSignerId && s.signerRole !== 'cc') ??
                signers.find((s) => s.signerRole !== 'cc'))?.signerRole
            }
            requireEmailOtp={
              (signers.find((s) => s.id === activeSignerId && s.signerRole !== 'cc') ??
                signers.find((s) => s.signerRole !== 'cc'))?.requireEmailOtp
            }
            deadline={effectivePreflightExpiresAt}
            testIdPrefix="sign-send-confirm-preview"
          />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setSendDialogOpen(false)}
              data-testid="sign-send-confirm-cancel-btn"
            >
              {common('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              loading={sendMutation.isPending}
              disabled={
                sendMutation.isPending ||
                updateMetaMutation.isPending ||
                reorderPending ||
                sendPreflightReport.hasBlockers
              }
              onClick={() => {
                if (updateMetaMutation.isPending || reorderPending) {
                  return;
                }
                const freshNowMs = Date.now();
                const latestReport = buildSendPreflightChecks({
                  ...sendPreflightInput,
                  nowMs: freshNowMs,
                });
                if (latestReport.hasBlockers) {
                  setSendPreflightNowMs(freshNowMs);
                  return;
                }
                if (!sendMutation.isPending) {
                  void sendMutation.mutate();
                }
              }}
              data-testid="sign-send-confirm-submit-btn"
            >
              {t('sendConfirm.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={voidDialogOpen} onOpenChange={setVoidDialogOpen}>
        <DialogContent className="sm:max-w-md" variant="destructive" closeLabel={common('close')}>
          <DialogHeader>
            <DialogTitle>{t('voidDialog.title')}</DialogTitle>
            <DialogDescription>{t('voidDialog.description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="void-reason-input">{t('voidDialog.reasonLabel')}</Label>
            <Input id="void-reason-input" value={voidReason} onChange={(e) => setVoidReason(e.target.value)} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setVoidDialogOpen(false)}>
              {common('cancel')}
            </Button>
            <Button type="button" variant="destructive" loading={voidMutation.isPending} onClick={() => voidMutation.mutate(voidReason)}>
              {t('voidDialog.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={correctTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCorrectTarget(null);
            setCorrectFormError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md" closeLabel={common('close')} data-testid="sign-correct-recipient-dialog">
          <DialogHeader>
            <DialogTitle>{t('correctDialog.title')}</DialogTitle>
            <DialogDescription>{t('correctDialog.description')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCorrectRecipientSubmit} className="space-y-3">
            {correctFormError ? <ErrorText>{correctFormError}</ErrorText> : null}
            <div className="space-y-1.5">
              <Label htmlFor="correct-signer-name">{t('signer.nameLabel')}</Label>
              <Input
                id="correct-signer-name"
                className="min-h-11"
                value={correctName}
                onChange={(e) => setCorrectName(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="correct-signer-email">{t('signer.emailLabel')}</Label>
              <Input
                id="correct-signer-email"
                type="email"
                className="min-h-11"
                value={correctEmail}
                onChange={(e) => setCorrectEmail(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="correct-signer-phone">{t('signer.phoneLabel')}</Label>
                <Input
                  id="correct-signer-phone"
                  className="min-h-11"
                  value={correctPhone}
                  onChange={(e) => setCorrectPhone(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="correct-signer-delivery">{t('signer.deliveryLabel')}</Label>
                <NativeSelect
                  id="correct-signer-delivery"
                  value={correctDeliveryMode}
                  className="min-h-11 w-full"
                  onChange={(e) => setCorrectDeliveryMode(e.target.value as SignDeliveryMode)}
                >
                  {SIGN_DELIVERY_MODES.map((mode) => (
                    <NativeSelectOption key={mode} value={mode}>
                      {t(`signer.deliveries.${mode}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>
            {correctTarget?.signerRole !== 'cc' ? (
              <label
                htmlFor="correct-signer-otp"
                className="flex min-h-11 cursor-pointer items-center gap-2.5 text-xs text-foreground"
              >
                <Checkbox
                  id="correct-signer-otp"
                  checked={correctRequireOtp}
                  onCheckedChange={(checked) => setCorrectRequireOtp(Boolean(checked))}
                />
                <span>{t('signer.otpLabel')}</span>
              </label>
            ) : null}
            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => {
                  setCorrectTarget(null);
                  setCorrectFormError(null);
                }}
              >
                {common('cancel')}
              </Button>
              <Button type="submit" className="min-h-11" loading={correctRecipientMutation.isPending}>
                {t('correctDialog.confirm')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={inPersonSignerId !== null}
        onOpenChange={(open) => {
          if (!open) {
            selectInPersonDialogSigner(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-lg" closeLabel={common('close')} data-testid="in-person-handoff-dialog">
          <DialogHeader>
            <DialogTitle>{t('inPersonDialog.title')}</DialogTitle>
            <DialogDescription>
              {t('inPersonDialog.description', {
                signer:
                  inPersonSession?.signerName ||
                  signers.find((s) => s.id === inPersonSignerId)?.name ||
                  '',
              })}
            </DialogDescription>
          </DialogHeader>

          <Alert>
            <AlertDescription>{t('inPersonDialog.securityNotice')}</AlertDescription>
          </Alert>

          {inPersonSession ? (
            <InPersonSessionBody
              session={inPersonSession}
              qrOpen={inPersonQrOpen}
              onQrOpenChange={setInPersonQrOpen}
              qrTriggerRef={inPersonQrTriggerRef}
            />
          ) : (
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => selectInPersonDialogSigner(null)}
              >
                {common('cancel')}
              </Button>
              <Button
                type="button"
                className="min-h-11"
                loading={startInPersonMutation.isPending}
                onClick={() => {
                  if (inPersonSignerId) {
                    startInPersonMutation.mutate({
                      signerId: inPersonSignerId,
                      dialogGen: inPersonDialogGenRef.current,
                    });
                  }
                }}
                data-testid="in-person-mint-btn"
              >
                {t('inPersonDialog.mintButton')}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>

      {counterQrSignerId !== null ? (
        <Suspense fallback={null}>
          <SignCounterQrDialog
            open
            onOpenChange={(open) => {
              if (!open) setCounterQrSignerId(null);
            }}
            envelopeId={envelope.id}
            envelopeTitle={envelope.title}
            initialSignerId={counterQrSignerId}
            initialSignerName={signers.find((s) => s.id === counterQrSignerId)?.name}
            onSignedOrChanged={invalidateAll}
            onJumpToKyc={() => {
              setDetailTab('audit');
              requestAnimationFrame(() => {
                const target = kycSectionRef.current;
                if (!target) return;
                target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                target.focus();
              });
            }}
          />
        </Suspense>
      ) : null}

      <SignQrModal
        open={qrModalTarget !== null}
        onOpenChange={(open) => {
          if (!open) setQrModalTarget(null);
        }}
        title={t('qrHandoff.signerModalTitle')}
        description={t('qrHandoff.signerModalDescription')}
        url={qrModalTarget?.url ?? ''}
        signerName={qrModalTarget?.signerName}
        triggerRef={qrModalTriggerRef}
        testId="zalo-link-qr-modal"
      />

      {followupOpen ? (
        <Suspense fallback={null}>
          <FollowupEnvelopeDialog
            parentEnvelopeId={envelope.id}
            parentTitle={envelope.title}
            onClose={() => setFollowupOpen(false)}
            onCreated={(newEnvelopeId) => {
              setFollowupOpen(false);
              void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: newEnvelopeId } });
            }}
          />
        </Suspense>
      ) : null}
      {mountAddendumDialog ? (
        <Suspense fallback={null}>
          <AddendumComposer
            open={addendumOpen}
            onOpenChange={setAddendumOpen}
            triggerRef={addendumTriggerRef}
            orgSlug={slug}
            parentEnvelopeId={envelope.id}
            parentTitle={envelope.title}
            completedAt={envelope.completedAt}
            certificateCode={envelope.certificateCode}
            sealedSha256={envelope.sealedSha256}
            sourceSha256={primarySource?.sourceSha256 ?? envelope.sourceSha256}
            parentSigners={signers}
            onCreated={(newEnvelopeId) => {
              setAddendumOpen(false);
              void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: newEnvelopeId } });
            }}
          />
        </Suspense>
      ) : null}
      {mountCloneCounterpartyDialog && envelope ? (
        <Suspense fallback={null}>
          <CloneForCounterpartyModal
            open={cloneCounterpartyOpen}
            onOpenChange={setCloneCounterpartyOpen}
            triggerRef={cloneCounterpartyTriggerRef}
            orgSlug={slug}
            envelopeId={envelope.id}
            envelopeTitle={envelope.title}
            envelopeStatus={envelope.status}
            canDuplicate={canDuplicateEnvelope}
            documentCount={documents.length}
            signers={signers}
            fields={detailQuery.data?.fields ?? []}
            onCompleted={(result) => {
              void queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
              void queryClient.invalidateQueries({ queryKey: ['sign', 'signer-directory'] });
              if (result.partialWarning) {
                toast(t('cloneCounterparty.partialWarningToast'), 'error');
              } else if (result.swapped) {
                toast(t('cloneCounterparty.successToast'));
              } else {
                toast(t('cloneCounterparty.draftCreatedUnchangedToast'));
              }
              setCloneCounterpartyOpen(false);
              if (slug) {
                void navigate({
                  to: '/$slug/sign/envelopes/$id',
                  params: { slug, id: result.envelopeId },
                });
              }
            }}
          />
        </Suspense>
      ) : null}
      {revisionOpen ? (
        <Suspense fallback={null}>
          <RevisionEnvelopeDialog
            parentEnvelopeId={envelope.id}
            parentTitle={envelope.title}
            parentCanVoid={parentCanVoidForRevision}
            onClose={() => setRevisionOpen(false)}
            onCreated={(newEnvelopeId, docxWarnings) => {
              if (docxWarnings && docxWarnings.length > 0 && noticeOrg && currentUserId) {
                saveCreatedDocxWarnings(newEnvelopeId, docxWarnings, {
                  org: noticeOrg,
                  userId: currentUserId,
                });
              }
              setRevisionOpen(false);
              void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: newEnvelopeId } });
            }}
          />
        </Suspense>
      ) : null}
      {canEditDraft ? (
        <SignPrepareStudio
          open={studioOpen}
          onClose={() => setStudioOpen(false)}
          triggerRef={studioTriggerRef}
          nestedDialogOpen={dryRunOpen || coverSheetOpen || filingCoverOpen || postSignHandoverOpen || sendDialogOpen || sendLaterOpen || vyOpen}
          orgKey={noticeOrg ?? slug ?? 'default'}
          envelopeTitle={dirtyMetaFields.has('title') ? titleInput.trim() || envelope.title : envelope.title}
          pdfBytes={pdfQuery.data ?? null}
          pageNumber={pageNumber}
          pageCount={effectivePageCount}
          scale={scale}
          onPageChange={setPageNumber}
          onScaleChange={setScale}
          onPageCountDetected={setDetectedPages}
          documents={documents}
          activeDocKey={resolvedActiveDocKey}
          onSelectDocument={(docId, docIndex) => handleSelectDocument(docId, docIndex, 1)}
          signers={signers}
          activeSignerId={activeSignerId}
          onSelectSigner={(signerId) => {
            pendingActiveSignerIdRef.current = null;
            setActiveSignerId(signerId);
          }}
          onAddSelfSigner={() => void handleAddSelfSigner()}
          addingSelfSigner={addingSelfSigner}
          canAddSelfSigner={canAddSelfSigner}
          fields={draftFields}
          fieldsOnDoc={viewerFields}
          proposals={!isViewingSealedUnified && (activeDoc?.docIndex ?? 1) === 1 ? pendingProposals : []}
          selectedFieldId={selectedFieldId}
          onSelectField={setSelectedFieldId}
          onAddField={handleAddField}
          onAddContactPreset={handleAddContactPreset}
          onUpdateFieldPrefill={handleUpdateFieldPrefill}
          onUpdateFieldBox={handleUpdateFieldBox}
          onCommitFieldBox={handleCommitFieldBox}
          onDuplicateField={handleDuplicateField}
          onCopyFieldToNextPage={handleCopyFieldToNextPage}
          onBatchUpdateFieldBoxes={handleBatchUpdateFieldBoxes}
          onBatchDeleteFields={handleBatchDeleteFields}
          onDeleteField={handleDeleteField}
          onApplyProposal={handleApplyProposal}
          onDismissProposal={(pid) => setDismissedProposalIds((prev) => [...prev, pid])}
          onAddAttachmentPack={handleAddAttachmentPack}
          initialAllPosition={initialAllPosition}
          onChangeInitialAllPosition={setInitialAllPosition}
          initialAllScope={initialAllScope}
          onChangeInitialAllScope={setInitialAllScope}
          onInitialAllPrecedingPages={handleInitialAllPrecedingPages}
          signingSignersCount={signingSigners.length}
          onInitialAllSigners={handleInitialAllSigners}
          initialCoverage={initialCoverage}
          docInitialsCount={docInitialsCount}
          onClearPlacedInitials={handleClearPlacedInitials}
          canUndo={canUndoFields}
          canRedo={canRedoFields}
          onUndo={handleUndoFields}
          onRedo={handleRedoFields}
          snappingEnabled={snappingEnabled}
          onToggleSnapping={() => setSnappingEnabled((prev) => !prev)}
          onOpenPreview={() => setDryRunOpen(true)}
          canPreview={envelope.sourceKind !== 'external_archived' && signers.length > 0}
          fieldsDirty={fieldsDirty}
          savingFields={saveFieldsMutation.isPending}
          onSaveDraft={() => saveFieldsMutation.mutate(draftFields)}
          canSend={configuredApproversCount === 0 && approvalStatus === 'none' && readinessIssue === null}
          sendDisabledReason={(() => {
            const reasonKey = resolveEnvelopeStudioSendDisabledReasonKey({
              readinessIssue,
              configuredApproversCount,
              approvalStatus,
              approvalContentStale,
            });
            return reasonKey ? t(reasonKey) : null;
          })()}
          onOpenSend={() => setSendDialogOpen(true)}
          canScheduleSend={Boolean(canScheduleSend && !scheduledSendAt)}
          onOpenSendLater={() => setSendLaterOpen(true)}
          onVySuggestFields={() => analyzeMutation.mutate()}
          vySuggestingFields={analyzeMutation.isPending}
          vyConfidentialBlocked={vyConfidentialBlocked}
          inspectorContent={fieldInspectorNode}
          canPrepPages={canEditDraft && !isViewingSealedUnified && envelope.inspectStatus === 'passed'}
          preppingPages={prepPagesMutation.isPending}
          onApplyPagePrep={async (pages, confirmDropAffectedFields) => {
            if (fieldsDirty) {
              await saveFieldsMutation.mutateAsync(draftFields);
            }
            await prepPagesMutation.mutateAsync({ pages, confirmDropAffectedFields });
          }}
        />
      ) : null}
      {mountDryRunDialog ? (
        <Suspense fallback={null}>
          <SignSignerDryRunDialog
            open={dryRunOpen}
            onOpenChange={setDryRunOpen}
            triggerRef={dryRunTriggerRef}
            mode="envelope"
            envelopeId={envelope.id}
            envelopeStatus={envelope.status}
            title={dirtyMetaFields.has('title') ? titleInput.trim() || envelope.title : envelope.title}
            routingMode={envelope.routingMode}
            sourceKind={envelope.sourceKind}
            roles={dryRunRoles}
            fields={dryRunFields}
            documents={dryRunDocuments}
            deposit={dryRunDeposit}
            canWrite={Boolean(roleHere && roleHere !== 'viewer')}
            hasUnsavedChanges={isDraft && fieldsDirty}
          />
        </Suspense>
      ) : null}
      {mountCoverSheetDialog && coverSheetEnvelope ? (
        <Suspense fallback={null}>
          <SignEnvelopeCoverSheetDialog
            open={coverSheetOpen}
            onOpenChange={setCoverSheetOpen}
            triggerRef={coverSheetTriggerRef}
            envelope={coverSheetEnvelope}
            signers={signers}
            documents={documents}
            fields={detailQuery.data?.fields ?? []}
            deposit={detailQuery.data?.deposit ?? null}
            orgName={orgQuery.data?.name ?? null}
          />
        </Suspense>
      ) : null}
      {mountFilingCoverModal && coverSheetEnvelope && envelope.status === 'completed' ? (
        <Suspense fallback={null}>
          <FilingCoverSheetModal
            open={filingCoverOpen}
            onOpenChange={setFilingCoverOpen}
            triggerRef={filingCoverTriggerRef}
            envelope={coverSheetEnvelope}
            parties={signers}
            fields={detailQuery.data?.fields ?? []}
            orgName={orgQuery.data?.name ?? null}
          />
        </Suspense>
      ) : null}
      {mountPostSignHandoverModal && coverSheetEnvelope && envelope.status === 'completed' ? (
        <Suspense fallback={null}>
          <PostSignHandoverModal
            open={postSignHandoverOpen}
            onOpenChange={setPostSignHandoverOpen}
            triggerRef={postSignHandoverTriggerRef}
            envelope={coverSheetEnvelope}
            signers={signers}
            orgName={orgQuery.data?.name ?? null}
          />
        </Suspense>
      ) : null}
      {mountCounterpartyHistoryDrawer && counterpartyHistoryEnvelope ? (
        <Suspense fallback={null}>
          <CounterpartyHistoryDrawer
            open={counterpartyHistoryOpen}
            onOpenChange={setCounterpartyHistoryOpen}
            triggerRef={counterpartyHistoryTriggerRef}
            slug={slug}
            currentEnvelope={counterpartyHistoryEnvelope}
            orgMemberEmails={currentOrgMemberEmails}
            orgTaxCode={orgQuery.data?.taxCode ?? null}
            orgScopePending={hasOrgQuery && orgQuery.isPending && orgQuery.data === undefined}
            orgScopeError={hasOrgQuery && orgQuery.isError && orgQuery.data === undefined}
            onRetryOrgScope={() => void orgQuery.refetch()}
          />
        </Suspense>
      ) : null}
      {diffParentId !== null ? (
        <Suspense fallback={null}>
          <VersionDiffDialog
            open
            onOpenChange={(next) => {
              if (!next) setDiffParentId(null);
            }}
            existingEnvelopes={diffEnvelopes}
            initialV1EnvelopeId={diffParentId}
            initialV2EnvelopeId={envelope.id}
            onEnvelopeCreated={(newEnvelopeId) => {
              setDiffParentId(null);
              void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: newEnvelopeId } });
            }}
          />
        </Suspense>
      ) : null}
    </Tabs>
  );
}
